import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import test from 'node:test'
import { coreEnvNames, coreFromEnv, CoreTransportError } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { clearOpsCache, evaluate, transportMessage, type OpsInput } from '../src/ops.ts'
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-OPS-1229 แพ็ก 3 สถานะระบบ เตือนก่อนล่ม และหน้าค้นข้อผิดพลาดของระบบ (Core จำลองแบบ mTLS)
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-ops-1229.ts (สัญญาเดียวกัน: /internal/v1/admin/system และ /admin/errors)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
const DAY = 86_400_000
const HOUR = 3_600_000
const leak = { taxId: '0105512345678', sessionToken: 'tok_' + 'b'.repeat(40), body: '{"password":"x"}' }

const level = (checks: Json[], key: string) => checks.find((check) => check.key === key)?.level
const healthy = (now = Date.now()): Json => ({
  core: { reachable: true, version: '0.1.0', commit: 'abcdef123456', startedAt: new Date(now).toISOString(), environment: 'test' },
  database: { reachable: true, latencyMs: 2, schemaStep: 211, tenantUpgradeStep: 211, tenants: 1 },
  schema: { ok: true, requiredStep: 211, missing: [], missingCount: 0 },
  tls: { serverCertExpiresAt: new Date(now + 200 * DAY).toISOString(), clientCaExpiresAt: new Date(now + 900 * DAY).toISOString() },
  searchKey: { configured: true },
  jobs: {
    retention: { lastRunAt: new Date(now - 2 * HOUR).toISOString(), lastOk: true, lastOkAt: new Date(now - 2 * HOUR).toISOString(), lastDetail: null },
    backup: { lastRunAt: new Date(now - DAY).toISOString(), lastOk: true, lastOkAt: new Date(now - DAY).toISOString(), lastDetail: 'pg_dump' },
  },
  errors: { last24h: 0, lastAt: null },
})

test('SVC-OPS-1229 ประเมินรายการตรวจ (ฟังก์ชันบริสุทธิ์)', () => {
  const now = Date.now()
  const base = (body: Json, clientDays = 200): OpsInput => ({ now, configured: true, clientCertExpiresAt: new Date(now + clientDays * DAY).toISOString(), core: { body } })
  const ok = evaluate(base(healthy(now)))
  assert.deepEqual(ok.map((c) => c.key), ['connection', 'search_key', 'schema', 'cert_client', 'cert_server', 'cert_ca', 'retention', 'backup'])
  assert.ok(ok.every((c) => c.level === 'ok'), JSON.stringify(ok))
  // ใบรับรอง: < 14 วัน = เตือน · < 3 วัน = แดง · หมดแล้ว = แดง
  assert.equal(level(evaluate(base(healthy(now), 13)), 'cert_client'), 'warn')
  assert.equal(level(evaluate(base(healthy(now), 2)), 'cert_client'), 'error')
  assert.equal(level(evaluate(base(healthy(now), -1)), 'cert_client'), 'error')
  assert.equal(level(evaluate(base(healthy(now), 15)), 'cert_client'), 'ok')
  const server = healthy(now)
  server.tls.serverCertExpiresAt = new Date(now + 10 * DAY).toISOString()
  assert.equal(level(evaluate(base(server)), 'cert_server'), 'warn')
  server.tls.serverCertExpiresAt = new Date(now + 2 * DAY).toISOString()
  assert.equal(level(evaluate(base(server)), 'cert_server'), 'error')
  // schema ต่ำกว่าโค้ด = แดง พร้อมรายการที่ขาด
  const behind = healthy(now)
  behind.schema = { ok: false, requiredStep: 212, missing: ['ขั้น 212', 'ตาราง app_error'], missingCount: 7 }
  const schema = evaluate(base(behind)).find((c) => c.key === 'schema')!
  assert.equal(schema.level, 'error')
  assert.match(schema.detail, /ขั้น 212, ตาราง app_error และอีก 5 รายการ/)
  assert.match(schema.runbook!, /คู่มือ deploy หัวข้อ 5\.1/)
  // งานประจำ: retention > 26 ชม. / สำรอง > 7 วัน = เตือน · ไม่มีตาราง = ยังไม่ทราบ · ไม่เคยรัน = เตือน
  const stale = healthy(now)
  stale.jobs.retention.lastOkAt = stale.jobs.retention.lastRunAt = new Date(now - 27 * HOUR).toISOString()
  stale.jobs.backup.lastOkAt = stale.jobs.backup.lastRunAt = new Date(now - 8 * DAY).toISOString()
  const staleChecks = evaluate(base(stale))
  assert.equal(level(staleChecks, 'retention'), 'warn')
  assert.equal(level(staleChecks, 'backup'), 'warn')
  const fresh = healthy(now)
  fresh.jobs.retention.lastOkAt = fresh.jobs.retention.lastRunAt = new Date(now - 25 * HOUR).toISOString()
  assert.equal(level(evaluate(base(fresh)), 'retention'), 'ok')
  const failed = healthy(now)
  failed.jobs.retention = { lastRunAt: new Date(now - HOUR).toISOString(), lastOk: false, lastOkAt: new Date(now - 3 * HOUR).toISOString(), lastDetail: 'failed 57014' }
  assert.equal(level(evaluate(base(failed)), 'retention'), 'warn')
  const never = healthy(now)
  never.jobs.backup = { lastRunAt: null, lastOk: null, lastOkAt: null, lastDetail: null } // Core: มีตารางแต่ยังไม่เคยบันทึก
  assert.equal(level(evaluate(base(never)), 'backup'), 'warn')
  const noTable = healthy(now)
  noTable.jobs = null
  assert.equal(level(evaluate(base(noTable)), 'retention'), 'unknown')
  // ยังไม่ได้ตั้งกุญแจค้นหา: แยกจากเชื่อมต่อไม่ได้
  const keyless = evaluate({ now, configured: true, clientCertExpiresAt: null, core: { status: 503, code: 'SEARCH_KEY_MISSING', message: 'x' } })
  assert.equal(level(keyless, 'connection'), 'ok')
  const key = keyless.find((c) => c.key === 'search_key')!
  assert.equal(key.level, 'error')
  assert.equal(key.title, 'ยังไม่ได้ตั้งกุญแจค้นหา')
  const down = evaluate({ now, configured: true, clientCertExpiresAt: null, core: { transport: 'Core ไม่ได้เปิดรับ', reason: 'REFUSED' } })
  assert.equal(level(down, 'connection'), 'error')
  assert.equal(level(down, 'search_key'), 'unknown')
  const expired = evaluate({ now, configured: true, clientCertExpiresAt: null, core: { transport: 'x', reason: 'SERVER_CERT_EXPIRED' } })
  assert.equal(level(expired, 'cert_server'), 'error')
  // ทุกข้อความเป็นภาษาไทย ไม่มีคำภายใน
  for (const check of [...ok, ...staleChecks, ...keyless, ...down]) {
    assert.match(check.title, /[ก-๙]/)
    assert.doesNotMatch(check.title + check.detail + (check.runbook ?? ''), /RBAC|SVC-|OPS-1229/)
  }
})

test('SVC-OPS-1229 แยกเหตุที่เชื่อมต่อ Core ไม่ได้ (ปฏิเสธการเชื่อมต่อ / ใบรับรอง Core ไม่น่าเชื่อถือ)', async () => {
  const pki = testPki()
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const env = (url: string) => ({ [coreEnvNames.url]: url, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca })
  const untrusted: HttpsServer = createHttpsServer({ key: pki.stranger.key, cert: pki.stranger.cert }, (_req, res) => res.end('{}'))
  untrusted.listen(0, '127.0.0.1')
  await once(untrusted, 'listening')
  try {
    const refused = coreFromEnv(env(`https://127.0.0.1:${port}`), () => {})
    const err1 = await refused.client!.adminSystem({ sessionToken: 'x'.repeat(64) }).then(() => null, (err: unknown) => err)
    assert.ok(err1 instanceof CoreTransportError)
    assert.equal(err1.reason, 'REFUSED')
    assert.match(transportMessage(err1), /ไม่ได้เปิดรับการเชื่อมต่อภายใน/)
    const other = coreFromEnv(env(`https://127.0.0.1:${(untrusted.address() as AddressInfo).port}`), () => {})
    const err2 = await other.client!.adminSystem({ sessionToken: 'x'.repeat(64) }).then(() => null, (err: unknown) => err)
    assert.ok(err2 instanceof CoreTransportError)
    assert.equal(err2.reason, 'SERVER_CERT_UNTRUSTED')
    assert.match(transportMessage(err2), /ไม่ตรงกับ CA/)
  } finally {
    await new Promise<void>((resolve) => untrusted.close(() => resolve()))
    pki.cleanup()
  }
})

test('SVC-OPS-1229 ไม่มีปุ่ม migrate/deploy/หมุนใบรับรอง/กู้คืน และไม่มีเส้นทางเขียน', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const opsUi = read('../ui/src/ops.tsx')
  const consoleUi = read('../ui/src/console.tsx')
  const systemPage = consoleUi.slice(consoleUi.indexOf('function SystemPage'), consoleUi.indexOf('\nfunction ', consoleUi.indexOf('function SystemPage') + 10))
  assert.ok(systemPage.length > 100, 'หา SystemPage ไม่พบ')
  const forbidden = /migrat|deploy|rotate|restore|rollback|ย้ายฐาน|อัปเกรดฐาน|ปล่อยรุ่น|หมุนใบ|ต่ออายุใบ|กู้คืน|สำรองตอนนี้|รันงาน/i
  for (const [name, source] of [['ops.tsx', opsUi], ['SystemPage', systemPage]] as const) {
    const buttons = [...source.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => m[0])
    for (const button of buttons) assert.doesNotMatch(button, forbidden, `${name}: ${button}`)
    assert.doesNotMatch(source, /method:\s*'(POST|PUT|PATCH|DELETE)'|\bpost\(/, `${name} ต้องไม่ส่งคำสั่งเขียน`)
  }
  // หน้าข้อผิดพลาดมีแค่ปุ่มค้นหาและโหลดเพิ่ม
  assert.deepEqual([...opsUi.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => /ค้นหา/.test(m[0]) ? 'search' : /โหลดเพิ่ม/.test(m[0]) ? 'more' : m[0]), ['search', 'more'])
  // ฝั่ง Service: ops.ts มีแต่ GET (ไม่เรียก client ที่เขียน) และ server.ts ส่ง /api/ops/ เฉพาะ GET
  const opsServer = read('../src/ops.ts')
  assert.doesNotMatch(opsServer, /POST|DELETE|PUT|PATCH/)
  const routes = [...opsServer.matchAll(/client\(ctx\)\.(\w+)|core\.(\w+)\(/g)].map((m) => m[1] ?? m[2])
  assert.deepEqual([...new Set(routes)].sort(), ['adminErrors', 'adminSystem'])
  const server = read('../src/server.ts')
  const at = server.indexOf("startsWith('/api/ops/')")
  assert.ok(at > 0)
  const methods = [...server.slice(0, at).matchAll(/req\.method === '([A-Z]+)'/g)].map((m) => m[1])
  assert.equal(methods.at(-1), 'GET', 'บล็อก /api/ops/ ต้องอยู่ใต้ GET')
  assert.equal(server.split("startsWith('/api/ops/')").length, 2, 'มีบล็อก /api/ops/ ที่เดียว')
})

async function startOpsStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const control: { mode: 'ok' | 'search_key' | 'down', system: Json, errors: Json[] } = { mode: 'ok', system: healthy(), errors: [] }
  const seen: { method: string, path: string, staff: string | undefined }[] = []
  const reply = (res: import('node:http').ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    req.resume()
    req.on('end', () => {
      if (control.mode === 'down') return req.socket.destroy()
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      // Core จริงในโหมดจำกัด: ผ่านใบรับรองแล้วตอบ 503 ทุกคำขอ ไม่แตะ session/ฐาน
      if (control.mode === 'search_key') return reply(res, 503, { error: 'Core ยังไม่ได้ตั้งกุญแจค้นหา จึงปิดการเชื่อมต่อภายในไว้', code: 'SEARCH_KEY_MISSING' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const url = new URL(req.url ?? '/', 'https://core.test')
      const path = url.pathname.replace('/internal/v1', '')
      seen.push({ method: req.method ?? '', path: path + url.search, staff })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      if (req.method === 'GET' && path === '/admin/system') return reply(res, 200, { ...control.system, ...leak })
      if (req.method === 'GET' && path === '/admin/errors') {
        const requestId = url.searchParams.get('requestId')
        const items = control.errors.filter((e) => !requestId || e.requestId === requestId)
        return reply(res, 200, { items: items.map((e) => ({ ...e, ...leak })), nextCursor: items.length > 1 ? 'MjAyNi0xMi0yOXwx' : 'bad cursor!',
          range: { from: new Date(Date.now() - DAY).toISOString(), to: new Date().toISOString() } })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, control, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('SVC-OPS-1229 หน้าระบบ สิ่งที่ต้องทำ และค้นข้อผิดพลาด บน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startOpsStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
  let app: Server | undefined
  t.after(async () => {
    try {
      if (app?.listening) await new Promise<void>((resolve) => app!.close(() => resolve()))
      await client.query('ROLLBACK')
    } finally {
      clearOpsCache()
      client.release()
      await pool.end()
      await stub.close()
      pki.cleanup()
    }
  })
  await client.query('BEGIN')
  const db: Database = {
    query: client.query.bind(client),
    async transaction(work) {
      await client.query('SAVEPOINT service_request')
      try {
        const result = await work(client)
        await client.query('RELEASE SAVEPOINT service_request')
        return result
      } catch (err) {
        await client.query('ROLLBACK TO SAVEPOINT service_request')
        await client.query('RELEASE SAVEPOINT service_request')
        throw err
      }
    },
  }
  assert.equal((await db.query('SELECT 1 FROM dooldoo_service.staff LIMIT 1')).rowCount, 0, 'ต้องใช้ฐานที่ยังไม่มีบัญชีคอนโซล')

  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const origin = `http://127.0.0.1:${port}`
  const logLines: string[] = []
  // ใบ client ของ Service เหลือ 10 วัน (< 14 วัน) ต้องขึ้นเตือน
  const shortClient = pki.clientFor(10)
  const core = coreFromEnv({ [coreEnvNames.url]: stub.url, [coreEnvNames.cert]: shortClient.cert, [coreEnvNames.key]: shortClient.key, [coreEnvNames.ca]: shortClient.ca },
    (entry) => logLines.push(JSON.stringify(entry)))
  assert.ok(core.client)
  const setupToken = randomBytes(32).toString('hex')
  app = createService(db, { origin, setupToken, core }).listen(port, '127.0.0.1')
  await once(app, 'listening')

  const responses: Json[] = []
  async function call(path: string, status: number, body?: Json, session?: Session, method?: string) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: method ?? (body === undefined ? 'GET' : 'POST'), headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const payload = await res.json() as Json
    responses.push(payload)
    assert.equal(res.status, status, `${path}: ${JSON.stringify(payload)}`)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const sessionOf = (res: Response, csrf: string): Session => {
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    return { cookie, csrf, token: cookie.split('=')[1] }
  }
  const password = () => randomBytes(18).toString('hex')
  const setup = await call('/setup', 200, { username: 'ops-owner', displayName: 'เจ้าของ ทดสอบระบบ', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  tokens.set(owner.token, (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'ops-owner'`)).rows[0].id)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const support = await addStaff('ops-support', ['support'])
  const admin = await addStaff('ops-admin', ['customer_admin'])
  const approver = await addStaff('ops-approver', ['customer_approver'])
  const plain = await addStaff('ops-plain', [])

  await t.test('ปกติ: รายการตรวจครบ ใบ client เหลือ 10 วัน = เตือน และขึ้นในสิ่งที่ต้องทำ', async () => {
    clearOpsCache()
    const { payload } = await call('/ops/status', 200, undefined, owner)
    assert.equal(level(payload.checks, 'connection'), 'ok')
    assert.equal(level(payload.checks, 'search_key'), 'ok')
    assert.equal(level(payload.checks, 'schema'), 'ok')
    assert.equal(level(payload.checks, 'cert_client'), 'warn')
    assert.match(payload.checks.find((c: Json) => c.key === 'cert_client').title, /ใกล้หมดอายุ \(เหลือ (9|10) วัน\)/)
    assert.equal(level(payload.checks, 'cert_server'), 'ok')
    assert.equal(level(payload.checks, 'retention'), 'ok')
    assert.equal(payload.canReadErrors, true)
    assert.deepEqual(payload.thresholds, { certWarnDays: 14, certErrorDays: 3, retentionHours: 26, backupDays: 7 })
    const overview = await call('/console/overview', 200, undefined, plain)
    const ops = overview.payload.todo.filter((item: Json) => item.key.startsWith('ops_'))
    assert.deepEqual(ops.map((item: Json) => [item.key, item.level, item.href]), [['ops_cert_client', 'warn', '#/system']])
    const system = await call('/console/system', 200, undefined, plain)
    assert.equal(system.payload.canReadErrors, false)
    assert.equal(level(system.payload.checks, 'cert_client'), 'warn')
    assert.equal(system.payload.core.reachable, true)
  })

  await t.test('schema ต่ำกว่าโค้ด ใบ server < 14 วัน งานค้าง = แดง/เตือน ทั้งหน้าระบบและสิ่งที่ต้องทำ', async () => {
    const now = Date.now()
    stub.control.system = healthy(now)
    stub.control.system.schema = { ok: false, requiredStep: 212, missing: ['ขั้น 212', 'ตาราง app_error'], missingCount: 2 }
    stub.control.system.tls.serverCertExpiresAt = new Date(now + 10 * DAY).toISOString()
    stub.control.system.jobs.retention.lastOkAt = stub.control.system.jobs.retention.lastRunAt = new Date(now - 30 * HOUR).toISOString()
    stub.control.system.jobs.backup.lastOkAt = stub.control.system.jobs.backup.lastRunAt = new Date(now - 9 * DAY).toISOString()
    stub.control.system.errors = { last24h: 3, lastAt: new Date(now - HOUR).toISOString() }
    clearOpsCache()
    const system = await call('/console/system', 200, undefined, owner)
    assert.equal(level(system.payload.checks, 'schema'), 'error')
    assert.equal(level(system.payload.checks, 'cert_server'), 'warn')
    assert.equal(level(system.payload.checks, 'retention'), 'warn')
    assert.equal(level(system.payload.checks, 'backup'), 'warn')
    assert.equal(system.payload.errors.last24h, 3)
    const overview = await call('/console/overview', 200, undefined, owner)
    const ops = overview.payload.todo.filter((item: Json) => item.key.startsWith('ops_'))
    assert.equal(ops[0].key, 'ops_schema', 'รายการแดงต้องมาก่อน')
    assert.equal(ops[0].level, 'error')
    assert.match(ops[0].label, /ขั้นฐานข้อมูลต่ำกว่าโค้ด/)
    assert.deepEqual(ops.map((item: Json) => item.key).sort(), ['ops_backup', 'ops_cert_client', 'ops_cert_server', 'ops_retention', 'ops_schema'])
    // ข้อมูลเกินสัญญาจาก Core ไม่หลุดถึงหน้าจอ
    const text = JSON.stringify([system.payload, overview.payload])
    for (const value of Object.values(leak)) assert.equal(text.includes(value), false)
    stub.control.system = healthy()
  })

  await t.test('ยังไม่ได้ตั้งกุญแจค้นหา ≠ เชื่อมต่อไม่ได้', async () => {
    stub.control.mode = 'search_key'
    clearOpsCache()
    const system = await call('/console/system', 200, undefined, owner)
    assert.equal(level(system.payload.checks, 'connection'), 'ok')
    const key = system.payload.checks.find((c: Json) => c.key === 'search_key')
    assert.equal(key.level, 'error')
    assert.equal(key.title, 'ยังไม่ได้ตั้งกุญแจค้นหา')
    assert.match(system.payload.core.error, /^ยังไม่ได้ตั้งกุญแจค้นหา/)
    assert.doesNotMatch(system.payload.core.error, /เชื่อมต่อไม่ได้/)
    const overview = await call('/console/overview', 200, undefined, owner)
    assert.ok(overview.payload.todo.some((item: Json) => item.key === 'ops_search_key' && item.label === 'ยังไม่ได้ตั้งกุญแจค้นหา'))
    stub.control.mode = 'down'
    clearOpsCache()
    const down = await call('/console/system', 200, undefined, owner)
    assert.equal(level(down.payload.checks, 'connection'), 'error')
    assert.equal(level(down.payload.checks, 'search_key'), 'unknown')
    assert.equal(down.payload.core.reachable, false)
    stub.control.mode = 'ok'
    clearOpsCache()
  })

  await t.test('ค้นข้อผิดพลาด: สิทธิ์ ตรวจพารามิเตอร์ กรองข้อมูล และ audit', async () => {
    const requestId = randomUUID()
    stub.control.errors = [
      { requestId, occurredAt: new Date().toISOString(), source: 'public', method: 'POST', route: '/api/sales/invoices/:id', status: 503, tenantCode: 'C123456',
        companyName: 'บริษัททดลอง จำกัด', errorKind: 'Error', errorCode: 'ECONNRESET', message: 'connection reset' },
      { requestId: 'bad id with space', occurredAt: 'not-a-date', source: 'evil', method: 'get', route: 'x\u0001y', status: 200, tenantCode: 'nope', errorCode: 'x'.repeat(80), message: 'ok' },
    ]
    const found = await call(`/ops/errors?requestId=${requestId}`, 200, undefined, support)
    assert.equal(found.payload.items.length, 1)
    assert.deepEqual(Object.keys(found.payload.items[0]).sort(), ['companyName', 'errorCode', 'errorKind', 'message', 'method', 'occurredAt', 'requestId', 'route', 'source', 'status', 'tenantCode'])
    assert.equal(found.payload.items[0].route, '/api/sales/invoices/:id')
    assert.equal(found.payload.nextCursor, null, 'cursor ผิดรูปแบบต้องถูกตัด')
    const last = stub.seen.at(-1)!
    assert.equal(last.path, `/admin/errors?requestId=${requestId}&limit=50`)
    assert.equal(last.staff, tokens.get(support.token))
    const all = await call('/ops/errors', 200, undefined, admin)
    const odd = all.payload.items[1]
    assert.deepEqual([odd.requestId, odd.occurredAt, odd.source, odd.method, odd.status, odd.tenantCode, odd.errorCode], [null, null, 'public', null, null, null, null])
    assert.equal(all.payload.nextCursor, 'MjAyNi0xMi0yOXwx')
    await call('/ops/errors', 200, undefined, owner)
    await call('/ops/errors', 403, undefined, plain)
    await call('/ops/errors', 403, undefined, approver)
    await call('/ops/errors', 401)
    for (const bad of ['requestId=a%20b', 'tenant=X1', 'from=yesterday', 'cursor=%2B%2B', 'evil=1', `requestId=${'a'.repeat(81)}`, 'requestId=a&requestId=b']) {
      await call(`/ops/errors?${bad}`, 400, undefined, owner)
    }
    await call('/ops/status?x=1', 400, undefined, owner)
    // เส้นทาง ops ไม่รับคำสั่งเขียน
    const post = await fetch(origin + '/api/ops/status', { method: 'POST', headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf, 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' }, body: '{}' })
    assert.ok(post.status === 404 || post.status === 405, `POST /api/ops/status = ${post.status}`)
    const audits = (await client.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = 'ops.error_search' ORDER BY id`)).rows
    assert.equal(audits.length, 3, 'บันทึกเฉพาะการค้นที่สำเร็จ')
    assert.equal(audits[0].staff_id, support.id)
    assert.deepEqual({ ...audits[0].detail, coreRequestId: undefined }, { requestId, tenant: null, from: null, to: null, page: 'first', found: 1, coreRequestId: undefined })
    assert.match(audits[0].detail.coreRequestId, /^[0-9a-f-]{36}$/)
    stub.control.errors = []
  })

  await t.test('ไม่มี token รหัสผ่าน หรือข้อมูลเกินสัญญาใน log/คำตอบ', () => {
    const everything = JSON.stringify(responses) + logLines.join('\n')
    for (const token of tokens.keys()) assert.equal(everything.includes(token), false, 'พบ session token')
    for (const value of Object.values(leak)) assert.equal(everything.includes(value), false, `พบ ${value}`)
  })
})
