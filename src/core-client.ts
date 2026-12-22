import { readFileSync, statSync } from 'node:fs'
import { Agent, request, type RequestOptions } from 'node:https'

// ไคลเอนต์ HTTP ภายในไป Core ตาม RBAC-10 ข้อ 3: mTLS บน loopback ปลายทางคงที่ ปิด redirect
// ห้าม log ใบรับรอง private key token หรือ body ทุกกรณี log ได้เพียงชื่อ operation สถานะ รหัส error และ requestId

export const coreEnvNames = {
  url: 'DOOLDOO_CORE_INTERNAL_URL',
  cert: 'DOOLDOO_CORE_CLIENT_CERT',
  key: 'DOOLDOO_CORE_CLIENT_KEY',
  ca: 'DOOLDOO_CORE_CA',
} as const

export const notConnectedMessage = 'ยังไม่ได้เชื่อมต่อ Core'
const basePath = '/internal/v1'
const maxResponse = 1024 * 1024
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const loopback = new Set(['127.0.0.1', '[::1]', 'localhost'])
const requestIdPattern = /^[\w.:-]{1,80}$/
const codePattern = /^[A-Z0-9_]{1,60}$/

// ค่าจาก Core ที่จะเข้า log/DB/หน้าจอ ต้องเป็นรูปแบบคงที่ กัน log injection (ขึ้นบรรทัดใหม่/อักขระควบคุม)
export function safeRequestId(value: unknown) {
  return typeof value === 'string' && requestIdPattern.test(value) ? value : undefined
}
export function safeCode(value: unknown) {
  return typeof value === 'string' && codePattern.test(value) ? value : undefined
}

export type CoreLog = (entry: { operation: string, status?: number, code?: string, requestId?: string, ms: number }) => void
export type CoreResult = {
  status: number
  body: Record<string, unknown>
  replay: boolean
  requestId?: string
}
export type TransportCode = 'TIMEOUT' | 'NETWORK' | 'CONFIG' | 'BAD_RESPONSE'

export class CoreTransportError extends Error {
  readonly code: TransportCode

  constructor(code: TransportCode, message: string) {
    super(message)
    this.code = code
  }
}

export type CoreCall = { sessionToken: string, timeoutMs?: number }
export type ListQuery = { q?: string, cursor?: string, limit?: number }

export type CoreSetup = { client: CoreClient, missing: [] } | { client?: undefined, missing: string[], reason: string }

const defaultLog: CoreLog = ({ operation, status, code, requestId, ms }) => {
  console.info(`core operation=${operation} status=${status ?? '-'} code=${code ?? '-'} requestId=${requestId ?? '-'} ms=${ms}`)
}

function validUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const plainPath = url.pathname === '/' || url.pathname === ''
  if (url.protocol !== 'https:' || !loopback.has(url.hostname) || url.username || url.password || url.search || url.hash || !plainPath) return undefined
  return url
}

function loadAgent(paths: { cert: string, key: string, ca: string }, servername: string | undefined) {
  return new Agent({
    cert: readFileSync(paths.cert),
    key: readFileSync(paths.key),
    ca: readFileSync(paths.ca),
    rejectUnauthorized: true,
    keepAlive: false, // ไม่เก็บ connection ค้าง เพื่อให้การหมุน/เพิกถอนใบรับรองมีผลทุกคำขอ
    ...(servername ? { servername } : {}),
  })
}

// อ่านค่าตั้งต้นจาก env ถ้าขาดหรือไม่ถูกต้อง ฟีเจอร์ปิดและหน้าจอแสดง "ยังไม่ได้เชื่อมต่อ Core"
export function coreFromEnv(env: NodeJS.ProcessEnv = process.env, log: CoreLog = defaultLog): CoreSetup {
  const missing = (Object.values(coreEnvNames)).filter((name) => !env[name]?.trim())
  if (missing.length) return { missing, reason: 'ยังไม่ได้ตั้งค่า env ของ Core' }
  const url = validUrl(env[coreEnvNames.url]!.trim())
  if (!url) return { missing: [coreEnvNames.url], reason: 'DOOLDOO_CORE_INTERNAL_URL ต้องเป็น https บน loopback เท่านั้น' }
  try {
    const client = new CoreClient({
      url, cert: env[coreEnvNames.cert]!.trim(), key: env[coreEnvNames.key]!.trim(), ca: env[coreEnvNames.ca]!.trim(),
      servername: env.DOOLDOO_CORE_SERVERNAME?.trim() || undefined, log,
    })
    client.checkMaterial()
    return { client, missing: [] }
  } catch {
    return { missing: [coreEnvNames.cert, coreEnvNames.key, coreEnvNames.ca], reason: 'อ่านไฟล์ใบรับรองของ Core ไม่ได้' }
  }
}

type Options = { url: URL, cert: string, key: string, ca: string, servername?: string, log?: CoreLog }

export class CoreClient {
  readonly #options: Options
  #agent: Agent | undefined
  #stamp = ''

  constructor(options: Options) {
    this.#options = options
  }

  // โหลดใหม่เมื่อไฟล์ใบรับรองเปลี่ยน (หมุนก่อนหมดอายุ 30 วัน) โดยไม่ต้องรีสตาร์ต
  checkMaterial() {
    const { cert, key, ca, servername } = this.#options
    const stamp = [cert, key, ca].map((path) => { const s = statSync(path); return `${s.mtimeMs}:${s.size}` }).join('|')
    if (!this.#agent || stamp !== this.#stamp) {
      this.#agent?.destroy()
      this.#agent = loadAgent({ cert, key, ca }, servername)
      this.#stamp = stamp
    }
    return this.#agent
  }

  async listTenants(call: CoreCall, query: ListQuery = {}) {
    const params = new URLSearchParams()
    if (query.q) params.set('q', query.q)
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.limit) params.set('limit', String(query.limit))
    return this.#send('tenants.list', 'GET', '/tenants' + (params.size ? `?${params}` : ''), call)
  }

  async getTenant(call: CoreCall, tenantId: string) {
    return this.#send('tenants.get', 'GET', `/tenants/${this.#uuid(tenantId)}`, call)
  }

  // RBAC-204 รายชื่อผู้ใช้ในบริษัท อ่านอย่างเดียว (owner และ staff)
  async listMembers(call: CoreCall, tenantId: string, query: { cursor?: string, limit?: number } = {}) {
    const params = new URLSearchParams()
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.limit) params.set('limit', String(query.limit))
    return this.#send('tenants.members', 'GET', `/tenants/${this.#uuid(tenantId)}/members` + (params.size ? `?${params}` : ''), call)
  }

  // ส่วนเสริมนอก RBAC-10: อ่านสถานะอนุมัติ (อ่านอย่างเดียว) ถ้า Core ไม่รองรับจะได้ 404 และหน้าจอแสดงว่าไม่ทราบสถานะ
  async getApproval(call: CoreCall, approvalId: string) {
    return this.#send('approvals.get', 'GET', `/approvals/${this.#uuid(approvalId)}`, call)
  }

  async createTenant(call: CoreCall, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('tenant-provisions.create', 'POST', '/tenant-provisions', { timeoutMs: 130_000, ...call }, idempotencyKey, body)
  }

  async changeSuperUser(call: CoreCall, tenantId: string, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('tenants.super-users', 'POST', `/tenants/${this.#uuid(tenantId)}/super-users`, { timeoutMs: 20_000, ...call }, idempotencyKey, body)
  }

  #uuid(value: string) {
    if (!uuidPattern.test(value)) throw new CoreTransportError('CONFIG', 'รหัสไม่ถูกต้อง')
    return value.toLowerCase()
  }

  async #send(operation: string, method: 'GET' | 'POST', path: string, call: CoreCall, idempotencyKey?: string, body?: Record<string, unknown>): Promise<CoreResult> {
    const started = Date.now()
    const log = this.#options.log ?? defaultLog
    let result: CoreResult | undefined
    let failure: TransportCode | undefined
    try {
      if (!call.sessionToken) throw new CoreTransportError('CONFIG', 'ไม่มี session')
      if (idempotencyKey !== undefined && !uuidPattern.test(idempotencyKey)) throw new CoreTransportError('CONFIG', 'Idempotency-Key ไม่ถูกต้อง')
      let agent: Agent
      try {
        agent = this.checkMaterial()
      } catch {
        throw new CoreTransportError('CONFIG', 'อ่านใบรับรองของ Core ไม่ได้')
      }
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const headers: Record<string, string | number> = {
        Accept: 'application/json',
        'User-Agent': 'dooldoo-service',
        'X-Service-Session': call.sessionToken,
      }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = payload.length
      }
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
      const { url, servername } = this.#options
      const limit = call.timeoutMs ?? 20_000
      const options: RequestOptions = {
        agent, method, headers, hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 443,
        path: basePath + path, timeout: limit, ...(servername ? { servername } : {}),
      }
      result = await new Promise<CoreResult>((settle, fail) => {
        // timeout ของ socket เป็นแบบ idle จึงตั้งเส้นตายรวมแยก (130/20 วินาที) กัน Core ส่งข้อมูลทีละน้อยจนค้างเกินกำหนด
        const deadline = setTimeout(() => {
          req.destroy()
          reject(new CoreTransportError('TIMEOUT', 'Core ตอบช้าเกินกำหนด'))
        }, limit)
        const resolve = (value: CoreResult) => { clearTimeout(deadline); settle(value) }
        const reject = (err: CoreTransportError) => { clearTimeout(deadline); fail(err) }
        const req = request(options, (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxResponse) {
              req.destroy()
              reject(new CoreTransportError('BAD_RESPONSE', 'คำตอบจาก Core ใหญ่เกินไป'))
              return
            }
            chunks.push(chunk)
          })
          res.on('error', () => reject(new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')))
          res.on('end', () => {
            try {
              const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
              const record = parsed as Record<string, unknown>
              resolve({
                status: res.statusCode ?? 0, body: record, replay: res.headers['idempotent-replay'] === 'true',
                requestId: safeRequestId(record.requestId),
              })
            } catch {
              reject(new CoreTransportError('BAD_RESPONSE', 'คำตอบจาก Core ไม่ถูกต้อง'))
            }
          })
        })
        req.on('timeout', () => {
          req.destroy()
          reject(new CoreTransportError('TIMEOUT', 'Core ตอบช้าเกินกำหนด'))
        })
        req.on('error', (err) => reject(err instanceof CoreTransportError ? err : new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')))
        req.end(payload)
      })
      return result
    } catch (err) {
      failure = err instanceof CoreTransportError ? err.code : 'NETWORK'
      throw err instanceof CoreTransportError ? err : new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')
    } finally {
      const code = failure ?? safeCode(result?.body.code)
      log({ operation, status: result?.status, code, requestId: result?.requestId, ms: Date.now() - started })
    }
  }
}
