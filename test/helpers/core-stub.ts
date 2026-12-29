import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, type Server } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'

// Core จำลองตามสัญญา RBAC-10 ข้อ 3 (เฉพาะที่ Service เรียก) ใช้ TLS จริงกับ client certificate

type Tenant = {
  tenantId: string, tenantCode: string, companyName: string, status: 'active' | 'suspended',
  entitlements: { hr: boolean, payroll: boolean, transportation: boolean }, rbacMode: 'rbac', rbacRevision: number, activeSuperUserCount: number,
}
type Approval = { status: 'pending' | 'approved' | 'rejected' | 'revoked' | 'consumed' | 'voided', requester?: string }
export type SeenRequest = { method: string, path: string, headers: Record<string, string | string[] | undefined>, body: unknown, peer: string }

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const keys = {
  create: ['companyName', 'taxId', 'vatRate', 'initialSuperUserId', 'confirmationRef', 'reason', 'approvalId'],
  superUser: ['action', 'userId', 'expectedRbacRevision', 'confirmationRef', 'reason', 'approvalId'],
  // SVC-OPS-1229 แพ็ก 1 ออกลิงก์เชิญ Super User คนแรกใหม่
  reissue: ['confirmationRef', 'reason', 'approvalId'],
}
const createOptional = ['taxId', 'initialSuperUserId', 'firstSuperUser']

export async function startCoreStub(tls: { key: string, cert: string, ca: string }, validSession: (token: string) => boolean) {
  const tenants = new Map<string, Tenant>()
  const approvals = new Map<string, Approval>()
  const ledger = new Map<string, { digest: string, status: number, body: Record<string, unknown> }>()
  // RBAC-204 รายชื่อผู้ใช้ต่อบริษัท (เทสต์ใส่ฟิลด์เกินสัญญาได้ เพื่อพิสูจน์ allowlist ฝั่ง Service)
  const members = new Map<string, { rbacMode: string, items: Record<string, unknown>[] }>()
  const seen: SeenRequest[] = []
  // SVC-OPS-1229 แพ็ก 1 คำขอที่ส่งให้ผู้อนุมัติ (approvalId → คีย์/ร่าง) และรหัสเชิญที่ออก (เทสต์ตรวจว่า Service ไม่เก็บ/ไม่ log)
  const approvalRequests = new Map<string, { key: string, body: Record<string, unknown> }>()
  const issuedInvites: string[] = []
  const control = { dropNextResponse: false, failNext: 0, delayMs: 0, approvalEndpoint: true }

  // RBAC-19 ไม่มีโหมด legacy แล้ว ทุกบริษัทเป็น RBAC
  function addTenant(name: string, mode: 'rbac' = 'rbac', superUsers = 0) {
    const tenantId = randomUUID()
    const tenant: Tenant = {
      tenantId, tenantCode: `S${String(900000 + tenants.size)}`, companyName: name, status: 'active',
      entitlements: { hr: false, payroll: false, transportation: false }, rbacMode: mode, rbacRevision: 0, activeSuperUserCount: superUsers,
    }
    tenants.set(tenantId, tenant)
    return tenant
  }

  const server: Server = createServer({ key: tls.key, cert: tls.cert, ca: tls.ca, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (chunk: Buffer) => { size += chunk.length; if (size <= 8192) chunks.push(chunk) })
    req.on('end', () => void handle(req, res, size > 8192, Buffer.concat(chunks).toString()))
  })

  function reply(res: import('node:http').ServerResponse, status: number, body: Record<string, unknown>, extra: Record<string, string> = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...extra })
    res.end(JSON.stringify(body))
  }
  const fail = (res: import('node:http').ServerResponse, status: number, code: string, error: string) =>
    reply(res, status, { error, code, requestId: randomUUID() })

  async function handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, tooLarge: boolean, raw: string) {
    const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
    const peer = Array.isArray(cn) ? cn[0] : cn ?? ''
    const url = new URL(req.url ?? '/', 'https://core.invalid')
    let parsed: unknown
    try { parsed = raw ? JSON.parse(raw) : undefined } catch { parsed = undefined }
    seen.push({ method: req.method ?? '', path: url.pathname + url.search, headers: { ...req.headers }, body: parsed, peer })

    if (peer !== 'dooldoo-service') return fail(res, 403, 'FORBIDDEN', 'ไม่อนุญาตตัวตนนี้')
    if (!url.pathname.startsWith('/internal/v1/')) return fail(res, 404, 'NOT_FOUND', 'ไม่พบเส้นทาง')
    if (req.headers.cookie || req.headers.authorization) return fail(res, 400, 'INVALID_REQUEST', 'ห้ามส่ง cookie หรือ Authorization')
    const session = req.headers['x-service-session']
    if (typeof session !== 'string' || !validSession(session)) return fail(res, 401, 'STAFF_SESSION_INVALID', 'session ใช้ไม่ได้')
    if (control.failNext > 0) {
      control.failNext--
      return fail(res, 503, 'RETRY_LATER', 'Core ยังไม่พร้อม')
    }
    const path = url.pathname.slice('/internal/v1'.length)

    if (req.method === 'GET') {
      if (path === '/tenants') {
        const q = (url.searchParams.get('q') ?? '').toLowerCase()
        const items = [...tenants.values()].filter((t) => `${t.tenantCode} ${t.companyName}`.toLowerCase().includes(q))
          .sort((a, b) => a.tenantCode.localeCompare(b.tenantCode))
          .map(({ tenantId, tenantCode, companyName, status, entitlements }) => ({ tenantId, tenantCode, companyName, status, entitlements }))
        return reply(res, 200, { items, nextCursor: null, requestId: randomUUID() })
      }
      const memberList = /^\/tenants\/([0-9a-f-]{36})\/members$/.exec(path)
      if (memberList) {
        const found = members.get(memberList[1])
        if (!found) return fail(res, 404, 'NOT_FOUND', 'ไม่พบบริษัท')
        const offset = Number(url.searchParams.get('cursor') ?? 0) || 0
        const limit = Number(url.searchParams.get('limit') ?? 50)
        const page = found.items.slice(offset, offset + limit)
        const next = offset + limit < found.items.length ? String(offset + limit) : null
        // โหมดตามบริษัทจริงของ stub ถ้ามี
        return reply(res, 200, { rbacMode: tenants.get(memberList[1])?.rbacMode ?? found.rbacMode, items: page, nextCursor: next, requestId: randomUUID() })
      }
      const tenant = /^\/tenants\/([0-9a-f-]{36})$/.exec(path)
      if (tenant) {
        const found = tenants.get(tenant[1])
        if (!found) return fail(res, 404, 'NOT_FOUND', 'ไม่พบบริษัท')
        const { tenantId, tenantCode, companyName, status, entitlements, rbacMode, rbacRevision, activeSuperUserCount } = found
        return reply(res, 200, { tenant: { tenantId, tenantCode, companyName, status, entitlements }, rbacMode, rbacRevision, activeSuperUserCount, requestId: randomUUID() })
      }
      const approval = /^\/approvals\/([0-9a-f-]{36})$/.exec(path)
      if (approval && control.approvalEndpoint) {
        const found = approvals.get(approval[1])
        return found ? reply(res, 200, { approvalId: approval[1], status: found.status, requestId: randomUUID() }) : fail(res, 404, 'NOT_FOUND', 'ไม่พบการอนุมัติ')
      }
      return fail(res, 404, 'NOT_FOUND', 'ไม่พบเส้นทาง')
    }

    if (req.method !== 'POST') return fail(res, 404, 'NOT_FOUND', 'ไม่พบเส้นทาง')
    if (req.headers['content-type']?.split(';')[0] !== 'application/json') return fail(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'ต้องเป็น JSON')
    if (tooLarge) return fail(res, 413, 'BODY_TOO_LARGE', 'ข้อมูลใหญ่เกินไป')
    const key = req.headers['idempotency-key']
    if (typeof key !== 'string' || !uuidV4.test(key)) return fail(res, 400, 'INVALID_REQUEST', 'Idempotency-Key ไม่ถูกต้อง')
    // SVC-OPS-1229 แพ็ก 1 ส่งร่างให้ผู้อนุมัติ: ลงทะเบียนเป็น pending (ผู้อนุมัติจริงอยู่ในหน้าอนุมัติของ Core) ส่งซ้ำร่างเดิม = 200 ผลเดิม
    if (path === '/approval-requests') {
      const wrapper = parsed as Record<string, unknown> | undefined
      const request = wrapper?.request as Record<string, unknown> | undefined
      if (!wrapper || !['create', 'super-user', 'invite-reissue'].includes(String(wrapper.target)) || !request || typeof request.approvalId !== 'string') {
        return fail(res, 400, 'INVALID_REQUEST', 'ข้อมูลไม่ครบ')
      }
      const earlier = approvalRequests.get(request.approvalId)
      if (earlier) {
        return earlier.key === key && JSON.stringify(earlier.body) === JSON.stringify(wrapper)
          ? reply(res, 200, { approvalId: request.approvalId, status: 'pending', replay: true, requestId: randomUUID() })
          : fail(res, 409, 'IDEMPOTENCY_CONFLICT', 'คีย์ขัดกับข้อมูลเดิม')
      }
      approvalRequests.set(request.approvalId, { key, body: wrapper })
      if (!approvals.has(request.approvalId)) approvals.set(request.approvalId, { status: 'pending' })
      return reply(res, 201, { approvalId: request.approvalId, status: 'pending', expiresAt: new Date(Date.now() + 86_400_000).toISOString(), requestId: randomUUID() })
    }
    const create = path === '/tenant-provisions'
    const change = /^\/tenants\/([0-9a-f-]{36})\/super-users$/.exec(path)
    const reissue = /^\/tenants\/([0-9a-f-]{36})\/first-super-user-invitations$/.exec(path)
    if (!create && !change && !reissue) return fail(res, 404, 'NOT_FOUND', 'ไม่พบเส้นทาง')
    const body = parsed as Record<string, unknown> | undefined
    const allowed = create ? [...keys.create, 'firstSuperUser'] : reissue ? keys.reissue : keys.superUser
    if (!body || typeof body !== 'object' || Object.keys(body).some((k) => !allowed.includes(k))) return fail(res, 400, 'INVALID_REQUEST', 'ฟิลด์ไม่ถูกต้อง')
    const required = allowed.filter((k) => !createOptional.includes(k))
    if (required.some((k) => body[k] === undefined)) return fail(res, 400, 'INVALID_REQUEST', 'ข้อมูลไม่ครบ')
    if (create && (body.initialSuperUserId === undefined) === (body.firstSuperUser === undefined)) return fail(res, 400, 'INVALID_REQUEST', 'ระบุผู้รับอย่างใดอย่างหนึ่ง')

    const digest = createHash('sha256').update(path + JSON.stringify(Object.keys(body).sort().map((k) => [k, body[k]]))).digest('hex')
    const earlier = ledger.get(`${peer}:${key}`)
    if (earlier) {
      return earlier.digest === digest
        ? reply(res, earlier.status, earlier.body, { 'Idempotent-Replay': 'true' })
        : fail(res, 409, 'IDEMPOTENCY_CONFLICT', 'คีย์ขัดกับข้อมูลเดิม')
    }
    const approval = approvals.get(String(body.approvalId))
    if (approval?.status !== 'approved') return fail(res, 403, 'APPROVAL_REQUIRED', 'ยังไม่ได้รับอนุมัติ')

    let status = 200
    let result: Record<string, unknown>
    let once: Record<string, unknown> | undefined
    const invitation = (username: unknown) => {
      const token = randomBytes(32).toString('hex')
      issuedInvites.push(token)
      once = { invitationToken: token }
      return { username, invitationExpiresAt: new Date(Date.now() + 7 * 86_400_000).toISOString() }
    }
    if (create && body.firstSuperUser) {
      const first = body.firstSuperUser as Record<string, unknown>
      const tenant = addTenant(String(body.companyName), 'rbac', 0)
      tenant.rbacRevision = 1
      status = 201
      result = { tenantId: tenant.tenantId, tenantCode: tenant.tenantCode, databaseName: `tenant${tenant.tenantCode.slice(1)}`, companyId: randomUUID(), initialSuperUserId: null, rbacRevision: 1, firstSuperUser: invitation(first.username) }
    } else if (create) {
      const tenant = addTenant(String(body.companyName), 'rbac', 1)
      tenant.rbacRevision = 1
      status = 201
      result = { tenantId: tenant.tenantId, tenantCode: tenant.tenantCode, databaseName: `tenant${tenant.tenantCode.slice(1)}`, companyId: randomUUID(), initialSuperUserId: body.initialSuperUserId, rbacRevision: 1 }
    } else if (reissue) {
      const tenant = tenants.get(reissue[1])
      if (!tenant) return fail(res, 404, 'NOT_FOUND', 'ไม่พบบริษัท')
      if (tenant.activeSuperUserCount > 0) return fail(res, 409, 'STATE_CONFLICT', 'บริษัทนี้มี Super User แล้ว')
      result = { tenantId: tenant.tenantId, firstSuperUser: invitation('customer') }
    } else {
      const tenant = tenants.get(change![1])
      if (!tenant) return fail(res, 404, 'NOT_FOUND', 'ไม่พบบริษัท')
      if (body.expectedRbacRevision !== tenant.rbacRevision) return fail(res, 409, 'STALE_RBAC_REVISION', 'revision เปลี่ยนแล้ว')
      if (body.action === 'revoke' && tenant.activeSuperUserCount <= 1) return fail(res, 409, 'LAST_SUPER_USER', 'ต้องเหลือ Super User อย่างน้อยหนึ่งคน')
      tenant.activeSuperUserCount += body.action === 'assign' ? 1 : -1
      tenant.rbacMode = 'rbac'
      tenant.rbacRevision += 1
      result = { tenantId: tenant.tenantId, userId: body.userId, action: body.action, rbacMode: tenant.rbacMode, rbacRevision: tenant.rbacRevision }
    }
    approval.status = 'consumed'
    result.requestId = randomUUID()
    ledger.set(`${peer}:${key}`, { digest, status, body: result })
    if (control.dropNextResponse) {
      control.dropNextResponse = false
      req.socket.destroy() // commit แล้วแต่ผลตอบหาย
      return
    }
    if (control.delayMs) await new Promise((resolve) => setTimeout(resolve, control.delayMs))
    // รหัสเชิญไปกับคำตอบนี้ครั้งเดียว ไม่อยู่ใน ledger (ส่งซ้ำไม่ได้รหัส) แบบเดียวกับ Core
    reply(res, status, once ? { ...result, ...once } : result)
  }

  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = (server.address() as AddressInfo).port
  return {
    url: `https://127.0.0.1:${port}`, port, tenants, approvals, ledger, seen, control, addTenant, members, approvalRequests, issuedInvites,
    // จำลองเครื่องมืออนุมัติของ Core (ไม่ใช่ส่วนของ Service): ผู้อนุมัติต้องไม่ใช่ผู้ขอ
    approve(approvalId: string, approver: string, requester: string) {
      if (approver === requester) throw new Error('ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
      approvals.set(approvalId, { status: 'approved', requester })
    },
    registerPending(approvalId: string) { approvals.set(approvalId, { status: 'pending' }) },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
export type CoreStub = Awaited<ReturnType<typeof startCoreStub>>
