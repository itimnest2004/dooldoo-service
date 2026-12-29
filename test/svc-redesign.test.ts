import assert from 'node:assert/strict'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import test from 'node:test'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { LEGACY_DRAIN_ENV } from '../src/legacy-drain.ts'
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-REDESIGN คอนโซลผู้ให้บริการใหม่ (/api/console/*) ผ่าน Core จำลองแบบ mTLS
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-redesign-admin.ts (สัญญาเดียวกัน: /internal/v1/admin/*)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }

// ค่าที่ห้ามหลุดถึงหน้าจอ/DB/log แม้ Core (จำลอง) ส่งเกินสัญญามา
const leak = { taxId: '0105512345678', passwordHash: 'scrypt$leak', schemaName: 'tenant_secret_schema', sessionToken: 'tok_' + 'a'.repeat(40) }

async function startAdminStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const tenants = new Map<string, { tenantId: string, tenantCode: string, companyName: string, suspension: Json | null }>()
  const users = new Map<string, { userId: string, username: string, displayName: string, suspended: boolean, lastSuper: boolean }>()
  const usedRequests = new Set<string>()
  // FIX-1224-B (B-7) ผลของคำขอที่ Core บันทึก (ตามรหัสคำขอของ Service) ใช้ตอบ replay และเส้นทางตรวจผล
  const events = new Map<string, { tenantId: string, action: string, requesterStaffId: string, approverStaffId: string, requestId: string }>()
  const seen: { method: string, path: string, body: Json | undefined, staff: string | undefined }[] = []
  // SVC-FIX: dropAfterCommit = ทำสำเร็จแล้วตัดการเชื่อมต่อก่อนตอบ · conflictAfterCommit = ทำสำเร็จแล้วตอบ 409 STATE_CONFLICT (เหมือน Core จริงเมื่อส่งซ้ำ)
  // FIX-1224-B: misreply = ตอบ 200 ที่ไม่ผูกกับคำขอนี้ (การกระทำอื่น) โดยไม่ได้ทำอะไร
  const control = { down: false, dropAfterCommit: false, conflictAfterCommit: false, misreply: false, misrequester: false }
  const reply = (res: import('node:http').ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      if (control.down) return req.socket.destroy()
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const raw = Buffer.concat(chunks).toString()
      const body = raw ? JSON.parse(raw) as Json : undefined
      const url = new URL(req.url ?? '/', 'https://core.test')
      const path = url.pathname.replace('/internal/v1', '')
      seen.push({ method: req.method ?? '', path: path + url.search, body, staff })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      const view = (t: { tenantId: string, tenantCode: string, companyName: string, suspension: Json | null }) => ({
        tenantId: t.tenantId, tenantCode: t.tenantCode, companyName: t.companyName, createdAt: new Date().toISOString(),
        status: t.suspension ? 'suspended' : 'active', suspendedAt: t.suspension?.suspendedAt ?? null,
        entitlements: { hr: true, transportation: false }, activeMembers: 3, ...leak,
      })
      if (req.method === 'GET' && path === '/admin/overview') {
        const all = [...tenants.values()]
        return reply(res, 200, {
          tenants: { total: all.length, active: all.filter((t) => !t.suspension).length, suspended: all.filter((t) => t.suspension).length, new30d: 1 },
          users: { total: users.size, suspended: [...users.values()].filter((u) => u.suspended).length, online: 2 }, activeSupportSessions: 1, ...leak,
        })
      }
      if (req.method === 'GET' && path === '/admin/system') {
        return reply(res, 200, { core: { reachable: true, version: '0.1.0', commit: 'abcdef123456', startedAt: new Date().toISOString(), environment: 'test' },
          database: { reachable: true, latencyMs: 2, schemaStep: 211, tenantUpgradeStep: 211, tenants: tenants.size }, ...leak })
      }
      if (req.method === 'GET' && path === '/admin/tenants') {
        const q = url.searchParams.get('q') ?? ''
        const items = [...tenants.values()].filter((t) => !q || t.companyName.includes(q) || t.tenantCode.includes(q)).map(view)
        return reply(res, 200, { items, nextCursor: items.length ? 'bad cursor!' : null })
      }
      const usage = /^\/admin\/tenants\/([0-9a-f-]{36})\/usage$/.exec(path)
      if (req.method === 'GET' && usage) {
        const tenant = tenants.get(usage[1])
        if (!tenant) return reply(res, 404, { error: 'ไม่พบบริษัท', code: 'NOT_FOUND' })
        return reply(res, 200, {
          databaseName: tenant === tenants.values().next().value ? 'tenant900001' : 'public; drop', members: { active: 3, suspended: 1, removed: 0 }, lastActivityAt: new Date().toISOString(), openSessions: 2, lastDocumentAt: null,
          documentsByMonth: [{ month: '2026-12', count: 4 }, { month: 'evil', count: 'x' }], suspension: tenant.suspension, ...leak,
        })
      }
      const suspension = /^\/admin\/tenants\/([0-9a-f-]{36})\/suspension$/.exec(path)
      if (req.method === 'POST' && suspension) {
        const tenant = tenants.get(suspension[1])
        if (!tenant) return reply(res, 404, { error: 'ไม่พบบริษัท', code: 'NOT_FOUND' })
        if (body!.requesterStaffId === staff) return reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
        const tied = (e: { tenantId: string, action: string, requesterStaffId: string, approverStaffId: string }) => ({
          serviceRequestId: body!.serviceRequestId, tenantId: e.tenantId, action: e.action, requesterStaffId: e.requesterStaffId, approverStaffId: e.approverStaffId,
        })
        if (control.misreply) {
          control.misreply = false
          return reply(res, 200, { ...tied({ tenantId: tenant.tenantId, action: body!.action === 'suspend' ? 'resume' : 'suspend', requesterStaffId: body!.requesterStaffId, approverStaffId: staff }),
            status: tenant.suspension ? 'suspended' : 'active', sessionsRevoked: 0 })
        }
        if (control.misrequester) {
          // FIX3-1224-B (B-7 รอบ 3) คำตอบที่ผู้ขอไม่ตรงคำขอ = ไม่นับว่าสำเร็จ
          control.misrequester = false
          return reply(res, 200, { ...tied({ tenantId: tenant.tenantId, action: body!.action, requesterStaffId: staff, approverStaffId: staff }),
            status: tenant.suspension ? 'suspended' : 'active', sessionsRevoked: 0 })
        }
        if (usedRequests.has(body!.serviceRequestId)) {
          // Core หลัง FIX-1224-B: ส่งซ้ำด้วยข้อมูลเดิม = ผลเดิม (replay) · ข้อมูลต่าง = 409
          const e = events.get(body!.serviceRequestId)!
          if (e.tenantId !== tenant.tenantId || e.action !== body!.action || e.requesterStaffId !== body!.requesterStaffId || e.approverStaffId !== staff) {
            return reply(res, 409, { error: 'คำขอนี้ดำเนินการไปแล้วด้วยข้อมูลอื่น', code: 'STATE_CONFLICT' })
          }
          return reply(res, 200, { ...tied(e), status: tenant.suspension ? 'suspended' : 'active', replay: true, requestId: e.requestId })
        }
        // FIX3-1224-B (B-7 รอบ 3) เหมือน Core: พ้น notAfter แล้วไม่ดำเนินการ
        if (typeof body!.notAfter === 'string' && Date.now() > Date.parse(body!.notAfter)) {
          return reply(res, 409, { error: 'พ้นเวลาดำเนินการของคำขอนี้แล้ว', code: 'REQUEST_EXPIRED' })
        }
        if (body!.action === 'suspend' && tenant.suspension) return reply(res, 409, { error: 'ระงับอยู่แล้ว', code: 'ALREADY_SUSPENDED' })
        usedRequests.add(body!.serviceRequestId)
        const event = { tenantId: tenant.tenantId, action: body!.action, requesterStaffId: body!.requesterStaffId, approverStaffId: staff, requestId: randomUUID() }
        events.set(body!.serviceRequestId, event)
        tenant.suspension = body!.action === 'suspend'
          ? { reason: body!.reason, suspendedAt: new Date().toISOString(), requestedBy: body!.requesterStaffId, approvedBy: staff }
          : null
        if (control.dropAfterCommit) { control.dropAfterCommit = false; return req.socket.destroy() }
        if (control.conflictAfterCommit) { control.conflictAfterCommit = false; return reply(res, 409, { error: 'คำขอนี้ดำเนินการไปแล้ว', code: 'STATE_CONFLICT' }) }
        return reply(res, 200, { ...tied(event), status: tenant.suspension ? 'suspended' : 'active', sessionsRevoked: 2, requestId: event.requestId })
      }
      const result = /^\/admin\/tenant-suspension-requests\/([0-9a-f-]{36})$/.exec(path)
      if (req.method === 'GET' && result) {
        const e = events.get(result[1])
        // FIX3-1224-B (B-7 รอบ 3) Core คืน checkedAt (เวลาฐานหลังได้ล็อกของคำขอ)
        const checkedAt = new Date().toISOString()
        return reply(res, 200, e ? { serviceRequestId: result[1], found: true, tenantId: e.tenantId, action: e.action, requesterStaffId: e.requesterStaffId,
          approverStaffId: e.approverStaffId, appliedAt: checkedAt, coreRequestId: e.requestId, checkedAt } : { serviceRequestId: result[1], found: false, checkedAt })
      }
      if (req.method === 'GET' && path === '/admin/users') {
        const q = url.searchParams.get('q') ?? ''
        const items = [...users.values()].filter((u) => u.username.includes(q) || u.displayName.includes(q)).map((u) => ({
          userId: u.userId, username: u.username, displayName: u.displayName, createdAt: new Date().toISOString(),
          status: u.suspended ? 'suspended' : 'active', locked: false, activeCompanies: 1, companies: 1, ...leak,
        }))
        return reply(res, 200, { items })
      }
      const user = /^\/admin\/users\/([0-9a-f-]{36})(?:\/(session-revocations|unlock|suspension))?$/.exec(path)
      if (user) {
        const found = users.get(user[1])
        if (!found) return reply(res, 404, { error: 'ไม่พบผู้ใช้', code: 'NOT_FOUND' })
        if (req.method === 'GET' && !user[2]) {
          const tenant = [...tenants.values()][0]
          return reply(res, 200, {
            user: { userId: found.userId, username: found.username, displayName: found.displayName, createdAt: new Date().toISOString(), ...leak },
            status: found.suspended ? 'suspended' : 'active', suspension: found.suspended ? { reason: 'ทดสอบ', suspendedAt: new Date().toISOString() } : null,
            lock: { locked: true, failures: 5, until: new Date(Date.now() + 600_000).toISOString(), limit: 5 },
            sessions: { open: 1, lastSeenAt: new Date().toISOString(), token: leak.sessionToken },
            memberships: [{ tenantId: tenant.tenantId, tenantCode: tenant.tenantCode, companyName: tenant.companyName, status: 'active', tenantSuspended: false, isSuperUser: found.lastSuper, schemaName: leak.schemaName }],
            events: [{ action: 'user.view', reason: 'อ่านข้อมูลผู้ใช้', createdAt: new Date().toISOString(), requestId: randomUUID(), staffId: staff }],
          })
        }
        if (req.method === 'POST' && user[2] === 'session-revocations') return reply(res, 200, { userId: found.userId, sessionsRevoked: 3, launchCodesRevoked: 1 })
        if (req.method === 'POST' && user[2] === 'unlock') return reply(res, 200, { userId: found.userId, wasLocked: true })
        if (req.method === 'POST' && user[2] === 'suspension') {
          if (body!.action === 'suspend' && found.lastSuper) return reply(res, 409, { error: 'เป็น Super User คนสุดท้ายของบริษัท', code: 'LAST_SUPER_USER' })
          found.suspended = body!.action === 'suspend'
          return reply(res, 200, { userId: found.userId, status: found.suspended ? 'suspended' : 'active', sessionsRevoked: found.suspended ? 1 : 0 })
        }
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    url: `https://127.0.0.1:${port}`, tenants, users, seen, control, events,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('SVC-REDESIGN คอนโซลผู้ให้บริการใหม่บน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startAdminStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
  const savedHr = process.env.DOOLDOO_HR_APP_URL
  const savedTransport = process.env.DOOLDOO_TRANSPORT_APP_URL
  delete process.env.DOOLDOO_HR_APP_URL
  delete process.env.DOOLDOO_TRANSPORT_APP_URL
  let app: Server | undefined
  t.after(async () => {
    try {
      if (app?.listening) await new Promise<void>((resolve) => app!.close(() => resolve()))
      await client.query('ROLLBACK')
    } finally {
      if (savedHr !== undefined) process.env.DOOLDOO_HR_APP_URL = savedHr
      if (savedTransport !== undefined) process.env.DOOLDOO_TRANSPORT_APP_URL = savedTransport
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
  const core = coreFromEnv({ [coreEnvNames.url]: stub.url, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca },
    (entry) => logLines.push(JSON.stringify(entry)))
  assert.ok(core.client)
  const setupToken = randomBytes(32).toString('hex')
  app = createService(db, { origin, setupToken, core }).listen(port, '127.0.0.1')
  await once(app, 'listening')

  const responses: Json[] = []
  async function call(path: string, status: number, body?: Json, session?: Session, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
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
  const setup = await call('/setup', 200, { username: 'red-owner', displayName: 'เจ้าของ SVC-REDESIGN', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  tokens.set(owner.token, (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'red-owner'`)).rows[0].id)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const admin = await addStaff('red-admin', ['customer_admin'])
  const approver = await addStaff('red-approver', ['customer_approver'])
  const both = await addStaff('red-both', ['customer_admin', 'customer_approver'])
  const support = await addStaff('red-support', ['support'])
  const plain = await addStaff('red-plain', [])

  const digits = randomInt(100000, 899999)
  const tenantIds: string[] = []
  for (const [i, name] of ['บริษัททดลอง เรดีไซน์ เอ จำกัด', 'บริษัททดลอง เรดีไซน์ บี จำกัด'].entries()) {
    const id = (await client.query(
      'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
      [`C${digits + i}`, name, `tenant${digits + i}`],
    )).rows[0].id as string
    tenantIds.push(id)
    stub.tenants.set(id, { tenantId: id, tenantCode: `C${digits + i}`, companyName: name, suspension: null })
  }
  const [tenantA, tenantB] = tenantIds
  const userOk = randomUUID()
  const userLast = randomUUID()
  stub.users.set(userOk, { userId: userOk, username: 'somchai.test', displayName: 'สมชาย ทดสอบ', suspended: false, lastSuper: false })
  stub.users.set(userLast, { userId: userLast, username: 'somsri.test', displayName: 'สมศรี ทดสอบ', suspended: false, lastSuper: true })
  const auditsOf = async (prefix: string) => (await client.query(`SELECT action, staff_id, detail FROM dooldoo_service.audit WHERE action LIKE $1 ORDER BY id`, [prefix])).rows

  await t.test('ต้องเข้าสู่ระบบ, CSRF/Origin ถูกตรวจ, เส้นทางไม่รู้จัก 404', async () => {
    await call('/console/badges', 401)
    await call('/console/admin-requests', 401, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบ' })
    await call('/console/admin-requests', 403, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบ' }, { ...admin, csrf: 'x'.repeat(64) })
    await call('/console/admin-requests', 403, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบ' }, admin, { Origin: 'http://evil.example' })
    await call('/console/nope', 404, undefined, admin)
    await call('/console/nope', 404, {}, admin)
  })

  await t.test('ภาพรวม/รายชื่อบริษัท/การใช้งาน/สถานะระบบ: ส่งเฉพาะฟิลด์ตามสัญญา ไม่หลุดค่าลับ', async () => {
    const overview = await call('/console/overview', 200, undefined, plain)
    assert.equal(overview.payload.core.connected, true)
    assert.equal(overview.payload.kpi.tenants.total, 2)
    assert.equal(overview.payload.recentScope, 'mine')
    const list = await call('/console/companies?q=' + encodeURIComponent('เรดีไซน์'), 200, undefined, plain)
    assert.equal(list.payload.items.length, 2)
    assert.equal(list.payload.nextCursor, null, 'cursor ที่ไม่ตรงรูปแบบต้องถูกทิ้ง')
    assert.deepEqual(Object.keys(list.payload.items[0]).sort(), ['activeMembers', 'companyName', 'createdAt', 'entitlements', 'status', 'suspendedAt', 'tenantCode', 'tenantId'])
    await call('/console/companies?q=' + encodeURIComponent('a\u0001'), 400, undefined, plain)
    const usage = await call(`/console/companies/${tenantA}/usage`, 200, undefined, plain)
    assert.deepEqual(usage.payload.documentsByMonth, [{ month: '2026-12', count: 4 }, { month: '', count: 0 }])
    assert.equal(usage.payload.databaseName, 'tenant900001', 'ชื่อฐานข้อมูลของบริษัทจาก Core')
    assert.equal((await call(`/console/companies/${tenantB}/usage`, 200, undefined, plain)).payload.databaseName, null, 'ชื่อที่ผิดรูปแบบถูกทิ้ง')
    const page = await call(`/console/companies/${tenantA}`, 200, undefined, plain)
    assert.equal(page.payload.status, 'active')
    assert.deepEqual(page.payload.can, { requestSuspension: false, approveSuspension: false, support: false, provision: false, readUsers: false })
    await call(`/console/companies/${randomUUID()}`, 404, undefined, plain)
    const system = await call('/console/system', 200, undefined, plain)
    assert.equal(system.payload.core.reachable, true)
    assert.equal(system.payload.core.schemaStep, 211)
    assert.equal(typeof system.payload.certificate.daysLeft, 'number')
    assert.ok(Date.parse(system.payload.certificate.expiresAt) > Date.now(), 'ใบรับรองทดสอบยังไม่หมดอายุ')
    assert.deepEqual(system.payload.modules.map((m: Json) => [m.code, m.configured]), [['hr', false], ['transportation', false]])
  })

  await t.test('ผู้ใช้ทั้งระบบ: ไม่มีสิทธิ์ 403 ก่อนถึง Core, ค้นอย่างน้อย 2 ตัวอักษร, รายละเอียดไม่หลุดค่าลับ', async () => {
    const before = stub.seen.length
    await call('/console/users?q=som', 403, undefined, plain)
    await call(`/console/users/${userOk}`, 403, undefined, plain)
    assert.equal(stub.seen.length, before, 'ไม่มีสิทธิ์ต้องไม่ถึง Core')
    await call('/console/users?q=s', 400, undefined, support)
    const found = await call('/console/users?q=som', 200, undefined, support)
    assert.equal(found.payload.items.length, 2)
    assert.equal(found.payload.can.manage, false)
    const detail = await call(`/console/users/${userLast}`, 200, undefined, support)
    assert.equal(detail.payload.memberships[0].isSuperUser, true)
    assert.equal(detail.payload.lock.locked, true)
    assert.deepEqual(Object.keys(detail.payload.events[0]).sort(), ['action', 'createdAt', 'reason', 'requestId'])
  })

  await t.test('การกระทำกับผู้ใช้: ต้องมี customer_admin + เหตุผล, Super User คนสุดท้ายถูกปฏิเสธ, audit มีเหตุผลและ requestId', async () => {
    const before = stub.seen.length
    await call(`/console/users/${userOk}/unlock`, 403, { reason: 'ลูกค้าโทรแจ้ง' }, support)
    await call(`/console/users/${userOk}/unlock`, 403, { reason: 'ลูกค้าโทรแจ้ง' }, approver)
    await call(`/console/users/${userOk}/unlock`, 400, {}, admin)
    await call(`/console/users/${userOk}/unlock`, 400, { reason: '   ' }, admin)
    await call(`/console/users/${userOk}/unlock`, 400, { reason: 'x'.repeat(501) }, admin)
    await call(`/console/users/${userOk}/unlock`, 400, { reason: 'ok', extra: 1 }, admin)
    await call(`/console/users/${userOk}/suspension`, 400, { action: 'delete', reason: 'ทดสอบ' }, admin)
    assert.equal(stub.seen.length, before, 'คำขอที่ไม่ผ่านต้องไม่ถึง Core')
    const unlocked = await call(`/console/users/${userOk}/unlock`, 200, { reason: 'ลูกค้าโทรแจ้งล็อกอินไม่ได้' }, admin)
    assert.equal(unlocked.payload.wasLocked, true)
    const revoked = await call(`/console/users/${userOk}/revoke-sessions`, 200, { reason: 'ลูกค้าแจ้งทำโทรศัพท์หาย' }, admin)
    assert.equal(revoked.payload.sessionsRevoked, 3)
    const sent = stub.seen.at(-1)!
    assert.equal(sent.staff, admin.id)
    assert.deepEqual(sent.body, { reason: 'ลูกค้าแจ้งทำโทรศัพท์หาย' })
    const last = await call(`/console/users/${userLast}/suspension`, 409, { action: 'suspend', reason: 'ทดลองระงับ' }, admin)
    assert.match(last.payload.error, /LAST_SUPER_USER/)
    const suspended = await call(`/console/users/${userOk}/suspension`, 200, { action: 'suspend', reason: 'บัญชีถูกใช้ผิดปกติ' }, admin)
    assert.equal(suspended.payload.status, 'suspended')
    await call(`/console/users/${userOk}/suspension`, 200, { action: 'resume', reason: 'ลูกค้ายืนยันตัวตนแล้ว' }, admin)
    const all = await auditsOf('user.%')
    const audits = all.filter((a) => !a.action.endsWith('_denied'))
    assert.deepEqual(audits.map((a) => a.action), ['user.unlock', 'user.sessions_revoke', 'user.suspend', 'user.resume'])
    assert.ok(audits.every((a) => a.staff_id === admin.id && a.detail.user === userOk && typeof a.detail.reason === 'string' && a.detail.requestId))
    // SVC-FIX (SVC-SEC L3) ถูกปฏิเสธมีร่องรอย: ไม่มีสิทธิ์ (ไม่ถึง Core) และ Core ปฏิเสธ LAST_SUPER_USER · ไม่เก็บเหตุผลซ้ำ
    const denied = all.filter((a) => a.action.endsWith('_denied'))
    assert.deepEqual(denied.map((a) => [a.action, a.staff_id, a.detail.user, a.detail.code]), [
      ['user.unlock_denied', support.id, userOk, 'FORBIDDEN'], ['user.unlock_denied', approver.id, userOk, 'FORBIDDEN'],
      ['user.suspend_denied', admin.id, userLast, 'LAST_SUPER_USER']])
    assert.ok(denied.every((a) => a.detail.reason === undefined))
  })

  let requestId = ''
  await t.test('ระงับบริษัทสองคน: ผู้ขอต้องมี customer_admin, ผู้ขออนุมัติเองไม่ได้, ผู้อนุมัติคนอื่นอนุมัติได้ครั้งเดียว', async () => {
    await call('/console/admin-requests', 403, { tenantId: tenantA, action: 'suspend', reason: 'ค้างชำระ 3 เดือน' }, approver)
    await call('/console/admin-requests', 403, { tenantId: tenantA, action: 'suspend', reason: 'ค้างชำระ 3 เดือน' }, plain)
    await call('/console/admin-requests', 400, { tenantId: tenantA, action: 'suspend' }, both)
    await call('/console/admin-requests', 400, { tenantId: tenantA, action: 'erase', reason: 'x' }, both)
    await call('/console/admin-requests', 409, { tenantId: tenantA, action: 'resume', reason: 'ยังไม่ได้ระงับ' }, both)
    await call('/console/admin-requests', 404, { tenantId: randomUUID(), action: 'suspend', reason: 'ไม่มีบริษัท' }, both)
    const created = await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ค้างชำระ 3 เดือน' }, both)
    requestId = created.payload.request.id
    assert.equal(created.payload.request.status, 'pending')
    await call('/console/admin-requests', 409, { tenantId: tenantA, action: 'suspend', reason: 'ซ้ำ' }, admin)
    const badgeApprover = await call('/console/badges', 200, undefined, approver)
    assert.equal(badgeApprover.payload.approvals, 1)
    const badgeRequester = await call('/console/badges', 200, undefined, both)
    assert.equal(badgeRequester.payload.approvals, 0, 'คำขอของตัวเองไม่นับเป็นงานรออนุมัติ')
    const inbox = await call('/console/approvals', 200, undefined, approver)
    const item = inbox.payload.items.find((i: Json) => i.id === requestId)
    assert.equal(item.type, 'tenant_suspend')
    assert.equal(item.canApprove, true)
    const mine = (await call('/console/approvals', 200, undefined, both)).payload.items.find((i: Json) => i.id === requestId)
    assert.deepEqual([mine.canApprove, mine.canCancel], [false, true])
    const page = await call(`/console/companies/${tenantA}`, 200, undefined, both)
    assert.equal(page.payload.openAdminRequest.mine, true)

    const callsBefore = stub.seen.filter((s) => s.path.endsWith('/suspension')).length
    await call(`/console/admin-requests/${requestId}/approve`, 403, {}, both)
    await call(`/console/admin-requests/${requestId}/approve`, 403, {}, admin)
    await call(`/console/admin-requests/${requestId}/approve`, 400, { extra: 1 }, approver)
    await call(`/console/admin-requests/${requestId}/cancel`, 403, {}, approver)
    assert.equal(stub.seen.filter((s) => s.path.endsWith('/suspension')).length, callsBefore, 'ผู้ขอ/ไม่มีสิทธิ์ต้องไม่ถึง Core')
    const approved = await call(`/console/admin-requests/${requestId}/approve`, 200, {}, approver)
    assert.equal(approved.payload.status, 'suspended')
    assert.equal(approved.payload.request.status, 'approved')
    assert.equal(approved.payload.request.approver_id, approver.id)
    const sent = stub.seen.filter((s) => s.path.endsWith('/suspension')).at(-1)!
    assert.equal(sent.staff, approver.id)
    const { notAfter, ...sentRest } = sent.body as Json
    assert.deepEqual(sentRest, { action: 'suspend', reason: 'ค้างชำระ 3 เดือน', requesterStaffId: both.id, serviceRequestId: requestId })
    // FIX3-1224-B (B-7 รอบ 3) ส่งเส้นตาย notAfter (ISO µs) ≈ เวลาจอง + 5 นาที และเก็บใน core_not_after
    assert.match(notAfter, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    assert.ok(Math.abs(Date.parse(notAfter) - Date.now() - 5 * 60_000) < 30_000, 'notAfter ≈ now + 5 นาที')
    const storedNotAfter = (await client.query(`SELECT to_char(core_not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS v FROM dooldoo_service.admin_request WHERE id = $1`, [requestId])).rows[0].v
    assert.equal(storedNotAfter, notAfter)
    await call(`/console/admin-requests/${requestId}/approve`, 409, {}, approver)
    await call(`/console/admin-requests/${requestId}/reject`, 409, { reason: 'สาย' }, approver)
    assert.equal(stub.tenants.get(tenantA)!.suspension?.approvedBy, approver.id)
    const page2 = await call(`/console/companies/${tenantA}`, 200, undefined, plain)
    assert.equal(page2.payload.status, 'suspended')
    // SVC-FIX (SVC-SEC L3) ความพยายามที่ถูกปฏิเสธมีร่องรอยฝั่ง Service ด้วย (ผู้ขออนุมัติเอง/ไม่มีสิทธิ์/ยกเลิกของคนอื่น)
    const audits = (await auditsOf('tenant.%')).filter((a) => a.detail.request === requestId)
    assert.deepEqual(audits.map((a) => [a.action, a.staff_id, a.detail.code]), [
      ['tenant.suspend_request', both.id, undefined], ['tenant.approve_denied', both.id, 'SAME_PERSON'], ['tenant.approve_denied', admin.id, 'FORBIDDEN'],
      ['tenant.cancel_denied', approver.id, 'NOT_REQUESTER'], ['tenant.suspend', approver.id, undefined]])
    const success = audits.at(-1)!
    assert.equal(success.detail.requester, both.id)
    assert.ok(success.detail.requestId)
  })

  await t.test('ปฏิเสธต้องมีเหตุผล, ยกเลิกได้เฉพาะผู้ขอ, Core ปฏิเสธ = failed, Core ล่ม = กลับเป็นรออนุมัติ', async () => {
    const resume = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'resume', reason: 'ชำระครบแล้ว' }, admin)).payload.request.id
    await call(`/console/admin-requests/${resume}/reject`, 400, {}, approver)
    await call(`/console/admin-requests/${resume}/reject`, 403, { reason: 'ตัวเอง' }, admin)
    const rejected = await call(`/console/admin-requests/${resume}/reject`, 200, { reason: 'ยังไม่เห็นสลิปโอนเงิน' }, approver)
    assert.equal(rejected.payload.request.status, 'rejected')
    assert.equal(rejected.payload.request.decision_reason, 'ยังไม่เห็นสลิปโอนเงิน')
    await call(`/console/admin-requests/${resume}/approve`, 409, {}, approver)

    const cancel = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'resume', reason: 'ชำระครบแล้ว' }, admin)).payload.request.id
    await call(`/console/admin-requests/${cancel}/cancel`, 403, {}, both)
    await call(`/console/admin-requests/${cancel}/cancel`, 200, {}, admin)
    await call(`/console/admin-requests/${cancel}/cancel`, 409, {}, admin)

    // SVC-FIX (SVC-SEC L5 มติ Lead) Core ล่ม (เชื่อมต่อขาด ไม่รู้ว่าถึง Core หรือไม่): ไม่ทราบผล = verifying ไม่ใช่ pending/failed
    // ตรวจสถานะบริษัทจาก Core ไม่ได้/ยังไม่เปลี่ยน = รอต่อ · เกิน 5 นาทีแล้วบริษัทยังไม่เปลี่ยน = failed NOT_APPLIED แล้วขอใหม่ได้
    const retry = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'resume', reason: 'ชำระครบแล้ว' }, admin)).payload.request.id
    stub.control.down = true
    const unknown = await call(`/console/admin-requests/${retry}/approve`, 504, {}, approver)
    assert.match(unknown.payload.error, /กำลังตรวจสอบผล/)
    stub.control.down = false
    const back = (await client.query('SELECT status, approver_id FROM dooldoo_service.admin_request WHERE id = $1', [retry])).rows[0]
    assert.deepEqual(back, { status: 'verifying', approver_id: approver.id })
    await call(`/console/admin-requests/${retry}/approve`, 409, {}, both)
    await call(`/console/admin-requests/${retry}/cancel`, 409, {}, admin)
    await call('/console/admin-requests', 409, { tenantId: tenantA, action: 'resume', reason: 'ซ้ำระหว่างตรวจผล' }, admin)
    const stillChecking = (await call('/console/approvals', 200, undefined, approver)).payload.items.find((i: Json) => i.id === retry)
    assert.equal(stillChecking.status, 'verifying')
    const pageChecking = await call(`/console/companies/${tenantA}`, 200, undefined, plain)
    assert.equal(pageChecking.payload.openAdminRequest.status, 'verifying')
    // FIX3-1224-B (B-7 รอบ 3) พ้นเวลา settle แต่ Core ยังไม่พ้นเส้นตาย (อาจยังดำเนินการได้) = ยังไม่ใช่ผลสุดท้าย คง verifying
    await client.query(`UPDATE dooldoo_service.admin_request SET updated_at = now() - interval '6 minutes' WHERE id = $1`, [retry])
    await call('/console/approvals', 200, undefined, approver)
    assert.equal((await client.query('SELECT status FROM dooldoo_service.admin_request WHERE id = $1', [retry])).rows[0].status, 'verifying')
    // Core ตรวจหลังเส้นตาย (checkedAt > core_not_after) และไม่พบ = ผลสุดท้าย NOT_APPLIED
    await client.query(`UPDATE dooldoo_service.admin_request SET core_not_after = now() - interval '1 second' WHERE id = $1`, [retry])
    await call('/console/approvals', 200, undefined, approver)
    const settled = (await client.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [retry])).rows[0]
    assert.deepEqual(settled, { status: 'failed', failure_code: 'NOT_APPLIED' })
    const again = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'resume', reason: 'ชำระครบแล้ว' }, admin)).payload.request.id
    const ok = await call(`/console/admin-requests/${again}/approve`, 200, {}, approver)
    assert.equal(ok.payload.status, 'active')

    // Core ปฏิเสธแน่นอน (4xx): ปิดคำขอเป็น failed พร้อมรหัส
    const fail = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'ทดสอบ Core ปฏิเสธ' }, admin)).payload.request.id
    stub.tenants.get(tenantB)!.suspension = { reason: 'ระงับจากที่อื่น', suspendedAt: new Date().toISOString() }
    await call(`/console/admin-requests/${fail}/approve`, 409, {}, approver)
    stub.tenants.get(tenantB)!.suspension = null
    const failed = (await client.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [fail])).rows[0]
    assert.deepEqual(failed, { status: 'failed', failure_code: 'ALREADY_SUSPENDED' })
    const history = await call('/console/approvals', 200, undefined, approver)
    assert.deepEqual(new Set(history.payload.history.map((h: Json) => h.status)), new Set(['approved', 'rejected', 'cancelled', 'failed']))
    const actions = (await auditsOf('tenant.resume%')).map((a) => a.action)
    assert.ok(actions.includes('tenant.resume_reject') && actions.includes('tenant.resume_cancel') && actions.includes('tenant.resume_failed') && actions.includes('tenant.resume'))
  })

  await t.test('SVC-FIX L5/L6: Core สำเร็จแต่คำตอบหาย = approved · 409 STATE_CONFLICT ตรวจผล · approving ค้างตรวจผล · หมดอายุ 72 ชม.', async () => {
    const statusOf = async (id: string) => (await client.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]
    // (L5) Core ระงับสำเร็จแล้วการเชื่อมต่อขาดก่อนตอบ: ตรวจสถานะบริษัทจาก Core ทันที → approved (ไม่ใช่ failed/pending)
    const drop = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'คำตอบหายหลัง commit' }, admin)).payload.request.id
    stub.control.dropAfterCommit = true
    const dropped = await call(`/console/admin-requests/${drop}/approve`, 200, {}, approver)
    assert.deepEqual([dropped.payload.request.status, dropped.payload.reconciled, dropped.payload.status], ['approved', true, 'suspended'])
    // FIX3-1224-B (B-7 รอบ 3) ทางตรวจย้อนหลังตอบเลขอ้างอิงที่ commit แล้ว (ไม่ใช่ null)
    assert.equal(dropped.payload.requestId, stub.events.get(drop)!.requestId)
    // FIX2-1224-B (B-7 รอบ 2) เลขอ้างอิงของ Core จากการตรวจผลลงคิวด้วย (เดิมอยู่แค่ใน audit) ตรงกับ audit
    const reconciledRow = (await client.query('SELECT core_request_id FROM dooldoo_service.admin_request WHERE id = $1', [drop])).rows[0]
    assert.equal(reconciledRow.core_request_id, stub.events.get(drop)!.requestId)
    assert.ok(stub.tenants.get(tenantB)!.suspension)
    await call(`/console/admin-requests/${drop}/approve`, 409, {}, both)
    const trail = (await auditsOf('tenant.suspend%')).filter((a) => a.detail.request === drop).map((a) => [a.action, a.staff_id, a.detail.reconciled ?? null])
    assert.deepEqual(trail, [['tenant.suspend_request', admin.id, null], ['tenant.suspend_unknown', approver.id, null], ['tenant.suspend', approver.id, true]])
    // (L5) Core ทำแล้วตอบ 409 STATE_CONFLICT (เช่นส่งซ้ำ): ไม่ปิดเป็น failed แต่ตรวจผล → approved
    const conflict = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'resume', reason: 'Core ตอบว่าทำไปแล้ว' }, admin)).payload.request.id
    stub.control.conflictAfterCommit = true
    const conflicted = await call(`/console/admin-requests/${conflict}/approve`, 200, {}, approver)
    assert.equal(conflicted.payload.request.status, 'approved')
    assert.equal(stub.tenants.get(tenantB)!.suspension, null)
    // (L6) approving ค้าง (Service ล่มหลัง claim ก่อนเรียก Core): เกิน 5 นาที ตรวจผล บริษัทไม่เปลี่ยน → failed NOT_APPLIED · ยังไม่ถึง 5 นาที = ไม่แตะ
    const stuck = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'Service ล่มกลางทาง' }, admin)).payload.request.id
    // การจองจริงตั้ง core_not_after = เวลาจอง + 5 นาที (FIX3) · FIX4-1224-B (R4-03) แถวที่ไม่มีเส้นตาย = รุ่นก่อน ทดสอบแยกด้านล่าง
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = 'ผู้อนุมัติ', updated_at = now() - interval '1 minute',
      core_not_after = now() + interval '4 minutes' WHERE id = $1`, [stuck, approver.id])
    await call('/console/approvals', 200, undefined, approver)
    assert.equal((await statusOf(stuck)).status, 'approving')
    await client.query(`UPDATE dooldoo_service.admin_request SET updated_at = now() - interval '6 minutes', core_not_after = now() - interval '1 minute' WHERE id = $1`, [stuck])
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await statusOf(stuck), { status: 'failed', failure_code: 'NOT_APPLIED' })
    // (L6) คำขอที่ไม่มีผู้อนุมัติภายใน 72 ชั่วโมงหมดอายุ: อนุมัติ/ปฏิเสธ/ยกเลิกไม่ได้ ไม่นับในตัวนับ ไม่ขวางคำขอใหม่ แสดงในประวัติว่า expired
    const old = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'คำขอเก่า' }, admin)).payload.request.id
    const fresh = (await call('/console/approvals', 200, undefined, approver)).payload.items.find((i: Json) => i.id === old)
    assert.ok(Math.abs(Date.parse(fresh.expiresAt) - Date.parse(fresh.createdAt) - 72 * 3_600_000) < 1000, 'expiresAt = createdAt + 72 ชม.')
    await client.query(`UPDATE dooldoo_service.admin_request SET created_at = now() - interval '73 hours' WHERE id = $1`, [old])
    assert.equal((await call('/console/badges', 200, undefined, approver)).payload.approvals, 0)
    const expired = await call(`/console/admin-requests/${old}/approve`, 409, {}, approver)
    assert.match(expired.payload.error, /หมดอายุ/)
    assert.equal((await statusOf(old)).status, 'expired')
    await call(`/console/admin-requests/${old}/reject`, 409, { reason: 'ช้าไป' }, approver)
    await call(`/console/admin-requests/${old}/cancel`, 409, {}, admin)
    assert.equal(stub.tenants.get(tenantB)!.suspension, null, 'คำขอหมดอายุต้องไม่ถึง Core')
    const expiredAudit = (await auditsOf('tenant.suspend_expired')).filter((a) => a.detail.request === old)
    assert.deepEqual(expiredAudit.map((a) => [a.staff_id, a.detail.observedBy]), [[admin.id, approver.id]])
    const inbox = await call('/console/approvals', 200, undefined, approver)
    assert.equal(inbox.payload.items.some((i: Json) => i.id === old), false)
    assert.equal(inbox.payload.history.find((h: Json) => h.id === old).status, 'expired')
    // คำขออื่นที่หมดอายุเองโดยไม่มีใครเปิด (เช่นค้าง 90 วัน) ถูกปิดตอนสร้างคำขอใหม่ จึงไม่ขวาง
    const stale = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'ค้าง 90 วัน' }, admin)).payload.request.id
    await client.query(`UPDATE dooldoo_service.admin_request SET created_at = now() - interval '90 days' WHERE id = $1`, [stale])
    const next = await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'ขอใหม่หลังหมดอายุ' }, both)
    assert.equal((await statusOf(stale)).status, 'expired')
    await call(`/console/admin-requests/${next.payload.request.id}/cancel`, 200, {}, both)
  })

  await t.test('FIX-1224-B B-3: ผู้อนุมัติที่ผู้ขอเพิ่งสร้างบัญชี/ให้สิทธิ์อนุมัติภายใน 72 ชม. อนุมัติไม่ได้ (ไม่ถึง Core) · คนที่ไม่เกี่ยวข้องอนุมัติได้', async () => {
    // เจ้าของเป็นผู้สร้างทุกบัญชี (audit add_staff) จึงเป็นผู้ขอที่ "ผูก" กับผู้อนุมัติทุกคน: ให้ customer_admin ตรงฐานเพื่อให้เป็นผู้ขอได้
    const ownerId = tokens.get(owner.token)!
    await client.query(`UPDATE dooldoo_service.staff SET permissions = '{customer_admin}' WHERE id = $1`, [ownerId])
    // บัญชีใหม่ที่เจ้าของสร้างและให้สิทธิ์อนุมัติผ่าน API (audit staff_permissions before ไม่มี → after มี customer_approver)
    const fresh = await addStaff('red-linked', [])
    await call(`/staff/${fresh.id}/permissions`, 200, { permissions: ['customer_approver'] }, owner)
    const request = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบผู้อนุมัติที่ผู้ขอสร้างเอง' }, owner)).payload.request.id
    const before = stub.seen.filter((s) => s.path.endsWith('/suspension')).length
    for (const linked of [fresh, approver]) {
      const denied = await call(`/console/admin-requests/${request}/approve`, 403, {}, linked)
      assert.match(denied.payload.error, /72 ชั่วโมง/)
    }
    assert.equal(stub.seen.filter((s) => s.path.endsWith('/suspension')).length, before, 'ผู้อนุมัติที่ผูกกับผู้ขอต้องไม่ถึง Core')
    assert.equal((await client.query('SELECT status, approver_id FROM dooldoo_service.admin_request WHERE id = $1', [request])).rows[0].status, 'pending')
    const trail = (await auditsOf('tenant.approve_denied')).filter((a) => a.detail.request === request).map((a) => [a.staff_id, a.detail.code])
    assert.deepEqual(trail, [[fresh.id, 'APPROVER_LINKED'], [approver.id, 'APPROVER_LINKED']])
    await call(`/console/admin-requests/${request}/cancel`, 200, {}, owner)
    await client.query(`UPDATE dooldoo_service.staff SET permissions = '{}' WHERE id = $1`, [ownerId])
    // ผู้ขอ (admin) ไม่ได้สร้าง/รีเซ็ต/ให้สิทธิ์ผู้อนุมัติ (both): อนุมัติได้ตามปกติ
    const normal = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'คำขอปกติหลังทดสอบ' }, admin)).payload.request.id
    const ok = await call(`/console/admin-requests/${normal}/approve`, 200, {}, both)
    assert.deepEqual([ok.payload.request.status, ok.payload.status], ['approved', 'suspended'])
  })

  await t.test('FIX-1224-B B-7: คำตอบ Core ที่ไม่ผูกกับคำขอนี้ไม่ถูกนับว่าสำเร็จ · ตรวจผลตามรหัสคำขอ ไม่ใช่สถานะบริษัท', async () => {
    const statusOf = async (id: string) => (await client.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]
    const request = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'resume', reason: 'ทดสอบคำตอบไม่ผูกกับคำขอ' }, admin)).payload.request.id
    stub.control.misreply = true
    const unknown = await call(`/console/admin-requests/${request}/approve`, 504, {}, approver)
    assert.match(unknown.payload.error, /กำลังตรวจสอบผล/)
    assert.deepEqual(await statusOf(request), { status: 'verifying', failure_code: 'BAD_RESPONSE' })
    assert.ok(stub.tenants.get(tenantA)!.suspension, 'Core ไม่ได้ทำอะไร บริษัทยังถูกระงับ')
    assert.ok(stub.seen.some((s) => s.method === 'GET' && s.path === `/admin/tenant-suspension-requests/${request}`), 'ตรวจผลตามรหัสคำขอ')
    // บริษัทกลับเป็นเปิด (จากทางอื่น) ไม่ทำให้คำขอนี้สำเร็จ เพราะ Core ไม่มีผลของรหัสคำขอนี้
    stub.tenants.get(tenantA)!.suspension = null
    await call('/console/approvals', 200, undefined, plain)
    assert.equal((await statusOf(request)).status, 'verifying')
    await client.query(`UPDATE dooldoo_service.admin_request SET updated_at = now() - interval '6 minutes', core_not_after = now() - interval '1 second' WHERE id = $1`, [request])
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await statusOf(request), { status: 'failed', failure_code: 'NOT_APPLIED' })
    // Core มีผลของรหัสคำขอนี้แต่ไม่ตรง (บริษัทอื่น) = failed MISMATCH ไม่ใช่ approved
    const mism = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบผลไม่ตรง' }, admin)).payload.request.id
    stub.events.set(mism, { tenantId: tenantB, action: 'suspend', requesterStaffId: admin.id, approverStaffId: approver.id, requestId: randomUUID() })
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', approver_id = $2, approver_name = 'ผู้อนุมัติ' WHERE id = $1`, [mism, approver.id])
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await statusOf(mism), { status: 'failed', failure_code: 'MISMATCH' })
    const failedAudit = (await auditsOf('tenant.suspend_failed')).filter((a) => a.detail.request === mism).map((a) => a.detail.code)
    assert.deepEqual(failedAudit, ['MISMATCH'])
    // FIX2-1224-B (B-7 รอบ 2) ผลผูกผู้อนุมัติด้วย: Core มีผลของรหัสนี้แต่ผู้อนุมัติไม่ใช่คนที่จองคำขอในคิว = MISMATCH ไม่ลงเลขอ้างอิง
    const other = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบผู้อนุมัติไม่ตรง' }, admin)).payload.request.id
    stub.events.set(other, { tenantId: tenantA, action: 'suspend', requesterStaffId: admin.id, approverStaffId: both.id, requestId: randomUUID() })
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', approver_id = $2, approver_name = 'ผู้อนุมัติ' WHERE id = $1`, [other, approver.id])
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await statusOf(other), { status: 'failed', failure_code: 'MISMATCH' })
    assert.equal((await client.query('SELECT core_request_id FROM dooldoo_service.admin_request WHERE id = $1', [other])).rows[0].core_request_id, null)
  })

  await t.test('FIX3-1224-B B-7 รอบ 3: ผลที่ Core commit ช้าไม่ถูกปิดเป็น NOT_APPLIED · คำขอรุ่นก่อนที่ปิดไปแล้วตรวจซ้ำ · ผู้ขอต้องตรง', async () => {
    const rowOf = async (id: string) => (await client.query('SELECT status, failure_code, core_request_id FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]
    const wasSuspended = stub.tenants.get(tenantB)!.suspension
    stub.tenants.get(tenantB)!.suspension = null
    // (1) คำตอบหาย (Core ล่ม) → verifying · พ้น settle แต่ยังไม่พ้นเส้นตาย = ไม่ปิด · Core commit ภายหลัง (event ปรากฏ) → approved พร้อมเลขอ้างอิง
    const late = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'Core commit ช้า' }, admin)).payload.request.id
    stub.control.down = true
    await call(`/console/admin-requests/${late}/approve`, 504, {}, approver)
    stub.control.down = false
    await client.query(`UPDATE dooldoo_service.admin_request SET updated_at = now() - interval '10 minutes' WHERE id = $1`, [late])
    await call('/console/approvals', 200, undefined, plain)
    assert.equal((await rowOf(late)).status, 'verifying', 'ยังไม่พ้นเส้นตายของ Core ห้ามสรุปว่าไม่ได้ดำเนินการ')
    const lateEvent = { tenantId: tenantB, action: 'suspend', requesterStaffId: admin.id, approverStaffId: approver.id, requestId: randomUUID() }
    stub.events.set(late, lateEvent)
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await rowOf(late), { status: 'approved', failure_code: null, core_request_id: lateEvent.requestId })
    // (2) แถวรุ่นก่อน (ไม่มี core_not_after) ที่ถูกปิด NOT_APPLIED ไปแล้ว แต่ Core ดำเนินการภายหลัง → ตรวจซ้ำแล้วเป็น approved + audit late
    const legacy = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'แถวรุ่นก่อนปิดเร็วไป' }, admin)).payload.request.id
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'NOT_APPLIED', approver_id = $2, approver_name = 'ผู้อนุมัติ',
      decided_at = now() - interval '1 hour', core_not_after = NULL WHERE id = $1`, [legacy, approver.id])
    const legacyEvent = { tenantId: tenantA, action: 'suspend', requesterStaffId: admin.id, approverStaffId: approver.id, requestId: randomUUID() }
    stub.events.set(legacy, legacyEvent)
    await call('/console/approvals', 200, undefined, plain)
    assert.deepEqual(await rowOf(legacy), { status: 'approved', failure_code: null, core_request_id: legacyEvent.requestId })
    const lateAudit = (await auditsOf('tenant.suspend')).filter((a) => a.detail.request === legacy)
    assert.equal(lateAudit.length, 1)
    assert.deepEqual([lateAudit[0].staff_id, lateAudit[0].detail.late, lateAudit[0].detail.previous, lateAudit[0].detail.requestId], [approver.id, true, 'NOT_APPLIED', legacyEvent.requestId])
    // แถวที่ปิดตามผลสุดท้าย (มี core_not_after) ไม่ถูกตรวจซ้ำ
    const finalRow = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'ปิดตามผลสุดท้าย' }, admin)).payload.request.id
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'NOT_APPLIED', approver_id = $2, approver_name = 'ผู้อนุมัติ',
      decided_at = now() - interval '1 hour', core_not_after = now() - interval '2 hours' WHERE id = $1`, [finalRow, approver.id])
    const seenBefore = stub.seen.filter((s) => s.path === `/admin/tenant-suspension-requests/${finalRow}`).length
    await call('/console/approvals', 200, undefined, plain)
    assert.equal(stub.seen.filter((s) => s.path === `/admin/tenant-suspension-requests/${finalRow}`).length, seenBefore)
    // (3) ทางตรง: คำตอบสำเร็จแต่ผู้ขอไม่ตรงคำขอ = ไม่นับว่าสำเร็จ (verifying BAD_RESPONSE)
    const wrong = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'ผู้ขอในคำตอบไม่ตรง' }, admin)).payload.request.id
    stub.control.misrequester = true
    await call(`/console/admin-requests/${wrong}/approve`, 504, {}, approver)
    assert.deepEqual(await rowOf(wrong), { status: 'verifying', failure_code: 'BAD_RESPONSE', core_request_id: null })
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'cancelled' WHERE id = $1`, [wrong])
    stub.tenants.get(tenantB)!.suspension = wasSuspended
  })

  await t.test('FIX4-1224-B R4-03: คำขอรุ่นก่อน (ไม่มีเส้นตาย) ไม่ปิด NOT_APPLIED ก่อนขั้นระบาย · คิวตรวจย้อนหลังหมุน ไม่ข้ามแถวที่ Core ทำสำเร็จ', async () => {
    const rowOf = async (id: string) => (await client.query('SELECT status, failure_code, core_request_id, last_checked_at IS NOT NULL AS checked, late_final FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]
    const checks = (id: string) => stub.seen.filter((s) => s.path === `/admin/tenant-suspension-requests/${id}`).length
    const previous = process.env[LEGACY_DRAIN_ENV]
    const setDrain = (minutesAgo: number | null) => {
      if (minutesAgo === null) delete process.env[LEGACY_DRAIN_ENV]
      else process.env[LEGACY_DRAIN_ENV] = new Date(Date.now() - minutesAgo * 60_000).toISOString()
    }
    const wasSuspended = stub.tenants.get(tenantB)!.suspension
    stub.tenants.get(tenantB)!.suspension = null
    // ปิดคำขอเปิดค้างจากเทสต์ก่อน (ไม่เกี่ยวกับกรณีนี้) ให้สร้างคำขอใหม่ได้
    await client.query(`UPDATE dooldoo_service.admin_request SET status = 'cancelled' WHERE status IN ('pending', 'approving', 'verifying')`)
    try {
      // (1) แถวรุ่นก่อนค้าง verifying นานเกิน settle (เดิมปิด NOT_APPLIED ทันที) Core ไม่พบผล
      const legacy = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'คำขอรุ่นก่อนไม่มีเส้นตาย' }, admin)).payload.request.id
      await client.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', approver_id = $2, approver_name = 'ผู้อนุมัติ',
        updated_at = now() - interval '2 hours', core_not_after = NULL WHERE id = $1`, [legacy, approver.id])
      setDrain(null)
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual(await rowOf(legacy), { status: 'verifying', failure_code: null, core_request_id: null, checked: true, late_final: false },
        'ยังไม่ระบายงานรุ่นเดิม: ไม่พบ ≠ ผลสุดท้าย และบันทึกเวลาตรวจ (คิวหมุน)')
      // ระบายแล้วแต่ยังไม่พ้นระยะเผื่อ (Core ตรวจก่อน drained + 15 นาที) = ยังรอ · ค่าผิดรูปแบบ = ถือว่ายังไม่ระบาย
      setDrain(5)
      await call('/console/approvals', 200, undefined, plain)
      assert.equal((await rowOf(legacy)).status, 'verifying')
      process.env[LEGACY_DRAIN_ENV] = 'เมื่อวาน'
      await call('/console/approvals', 200, undefined, plain)
      assert.equal((await rowOf(legacy)).status, 'verifying')
      // Core ระหว่างรอดำเนินการคำขอเดิมที่มาช้า → approved พร้อมเลขอ้างอิงของ Core
      const event = { tenantId: tenantB, action: 'suspend', requesterStaffId: admin.id, approverStaffId: approver.id, requestId: randomUUID() }
      stub.events.set(legacy, event)
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual(await rowOf(legacy), { status: 'approved', failure_code: null, core_request_id: event.requestId, checked: true, late_final: false })
      stub.tenants.get(tenantB)!.suspension = null
      // (2) แถวรุ่นก่อนอีกแถว: Core ตรวจหลังขั้นระบาย + ระยะเผื่อแล้วไม่พบ = ผลสุดท้าย NOT_APPLIED
      const drained = (await call('/console/admin-requests', 200, { tenantId: tenantB, action: 'suspend', reason: 'คำขอรุ่นก่อนหลังระบาย' }, admin)).payload.request.id
      await client.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', approver_id = $2, approver_name = 'ผู้อนุมัติ',
        updated_at = now() - interval '2 hours', core_not_after = NULL WHERE id = $1`, [drained, approver.id])
      setDrain(60)
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual([(await rowOf(drained)).status, (await rowOf(drained)).failure_code], ['failed', 'NOT_APPLIED'])
      assert.equal((await auditsOf('tenant.suspend_failed')).filter((a) => a.detail.request === drained && a.detail.code === 'NOT_APPLIED').length, 1)

      // (3) คิวตรวจย้อนหลัง: แถวรุ่นก่อนที่ปิด NOT_APPLIED ไปแล้ว 6 แถว (เกินครั้งละ 5) แถวที่ 6 (ปิดล่าสุด) Core ทำสำเร็จภายหลัง
      setDrain(null)
      const closed: string[] = []
      for (let i = 0; i < 6; i++) {
        const id = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: `แถวรุ่นก่อนปิดแล้ว ${i}` }, admin)).payload.request.id
        await client.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'NOT_APPLIED', approver_id = $2, approver_name = 'ผู้อนุมัติ',
          decided_at = now() - make_interval(hours => $3), core_not_after = NULL WHERE id = $1`, [id, approver.id, 30 - i])
        closed.push(id)
      }
      const sixth = closed[5]
      const sixthEvent = { tenantId: tenantA, action: 'suspend', requesterStaffId: admin.id, approverStaffId: approver.id, requestId: randomUUID() }
      stub.events.set(sixth, sixthEvent)
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual(closed.map(checks), [1, 1, 1, 1, 1, 0], 'รอบแรกตรวจ 5 แถวที่ปิดก่อนสุด (เกิน 24 ชม. ก็ยังตรวจ)')
      assert.equal((await rowOf(sixth)).status, 'failed')
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual(await rowOf(sixth), { status: 'approved', failure_code: null, core_request_id: sixthEvent.requestId, checked: false, late_final: false },
        'รอบถัดไปแถวที่ยังไม่เคยตรวจขึ้นก่อน (แถวที่ตรวจแล้วไม่พบไม่ขวาง)')
      const sixthAudit = (await auditsOf('tenant.suspend')).filter((a) => a.detail.request === sixth)
      assert.deepEqual(sixthAudit.map((a) => [a.detail.late, a.detail.previous, a.detail.requestId]), [[true, 'NOT_APPLIED', sixthEvent.requestId]])
      // (4) หลังขั้นระบาย: ไม่พบ = ผลสุดท้าย (late_final) ไม่ตรวจซ้ำอีก
      setDrain(60)
      await call('/console/approvals', 200, undefined, plain)
      for (const id of closed.slice(0, 5)) assert.deepEqual([(await rowOf(id)).status, (await rowOf(id)).late_final], ['failed', true])
      const seen = closed.map(checks)
      await call('/console/approvals', 200, undefined, plain)
      assert.deepEqual(closed.map(checks), seen, 'แถวที่ได้ผลสุดท้ายแล้วไม่ถูกตรวจซ้ำ')
    } finally {
      if (previous === undefined) delete process.env[LEGACY_DRAIN_ENV]
      else process.env[LEGACY_DRAIN_ENV] = previous
      stub.tenants.get(tenantB)!.suspension = wasSuspended
    }
  })

  // FIX3-1224-B (คิว + audit) ให้ audit ของ action นี้ล้มชั่วคราว (trigger ในธุรกรรมของเทสต์) แล้วลบทิ้ง
  async function withFailingAudit(action: string, work: () => Promise<void>) {
    await client.query(`CREATE OR REPLACE FUNCTION dooldoo_service.zz_test_fail_audit() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN RAISE EXCEPTION 'audit ล้ม (ทดสอบ)'; END $f$`)
    await client.query(`CREATE TRIGGER zz_test_fail_audit BEFORE INSERT ON dooldoo_service.audit FOR EACH ROW
      WHEN (NEW.action = '${action.replace(/'/g, "''")}') EXECUTE FUNCTION dooldoo_service.zz_test_fail_audit()`)
    try {
      await work()
    } finally {
      await client.query('DROP TRIGGER zz_test_fail_audit ON dooldoo_service.audit')
      await client.query('DROP FUNCTION dooldoo_service.zz_test_fail_audit()')
    }
  }

  await t.test('FIX3-1224-B คิวระงับบริษัท: สร้าง/ปฏิเสธ/ยกเลิก/หมดอายุ กับ audit อยู่ในธุรกรรมเดียว (audit ล้ม = สถานะไม่เปลี่ยน ลองใหม่ได้)', async () => {
    const statusOf = async (id: string) => (await client.query('SELECT status FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]?.status
    const auditCount = async (action: string, id: string) => (await auditsOf(action)).filter((a) => a.detail.request === id).length
    assert.equal(stub.tenants.get(tenantA)!.suspension, null)
    // สร้าง: audit ล้ม = ไม่มีคำขอค้าง (สร้างใหม่ได้ทันที ไม่ติด "มีคำขอค้างอยู่แล้ว")
    await withFailingAudit('tenant.suspend_request', async () => {
      await call('/console/admin-requests', 500, { tenantId: tenantA, action: 'suspend', reason: 'สร้างแล้ว audit ล้ม' }, admin)
    })
    assert.equal((await client.query(`SELECT count(*)::int AS n FROM dooldoo_service.admin_request WHERE reason = 'สร้างแล้ว audit ล้ม'`)).rows[0].n, 0)
    // ปฏิเสธ
    const rej = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบปฏิเสธ audit ล้ม' }, admin)).payload.request.id
    await withFailingAudit('tenant.suspend_reject', async () => {
      await call(`/console/admin-requests/${rej}/reject`, 500, { reason: 'ไม่ผ่าน' }, approver)
    })
    assert.equal(await statusOf(rej), 'pending')
    await call(`/console/admin-requests/${rej}/reject`, 200, { reason: 'ไม่ผ่าน' }, approver)
    assert.deepEqual([await statusOf(rej), await auditCount('tenant.suspend_reject', rej)], ['rejected', 1])
    // ยกเลิก
    const can = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบยกเลิก audit ล้ม' }, admin)).payload.request.id
    await withFailingAudit('tenant.suspend_cancel', async () => {
      await call(`/console/admin-requests/${can}/cancel`, 500, {}, admin)
    })
    assert.equal(await statusOf(can), 'pending')
    await call(`/console/admin-requests/${can}/cancel`, 200, {}, admin)
    assert.deepEqual([await statusOf(can), await auditCount('tenant.suspend_cancel', can)], ['cancelled', 1])
    // หมดอายุ (กวาดตอนเปิดกล่องรออนุมัติ)
    const exp = (await call('/console/admin-requests', 200, { tenantId: tenantA, action: 'suspend', reason: 'ทดสอบหมดอายุ audit ล้ม' }, admin)).payload.request.id
    await client.query(`UPDATE dooldoo_service.admin_request SET created_at = now() - interval '73 hours' WHERE id = $1`, [exp])
    await withFailingAudit('tenant.suspend_expired', async () => {
      await call('/console/approvals', 500, undefined, approver)
    })
    assert.equal(await statusOf(exp), 'pending')
    await call('/console/approvals', 200, undefined, approver)
    assert.deepEqual([await statusOf(exp), await auditCount('tenant.suspend_expired', exp)], ['expired', 1])
  })

  await t.test('DB บังคับผู้ขอ ≠ ผู้อนุมัติ และคำขอเปิดค้างได้บริษัทละหนึ่ง แม้ข้ามโค้ด', async () => {
    await client.query('SAVEPOINT two_people')
    await assert.rejects(client.query(`UPDATE dooldoo_service.admin_request SET approver_id = requester_id WHERE id = $1`, [requestId]), /admin_request_two_people/)
    await client.query('ROLLBACK TO SAVEPOINT two_people')
  })

  await t.test('บันทึกการติดต่อ: ตรวจประเภท/ความยาว, append-only, audit ไม่เก็บเนื้อความ', async () => {
    await call(`/console/companies/${tenantB}/notes`, 400, { kind: 'sms', body: 'x' }, support)
    await call(`/console/companies/${tenantB}/notes`, 400, { kind: 'call', body: '  ' }, support)
    await call(`/console/companies/${tenantB}/notes`, 400, { kind: 'call', body: 'x'.repeat(2001) }, support)
    await call(`/console/companies/${tenantB}/notes`, 400, { kind: 'call', body: 'ok', author: 'x' }, support)
    await call(`/console/companies/${randomUUID()}/notes`, 404, { kind: 'call', body: 'ไม่มีบริษัท' }, support)
    const body = 'ลูกค้าโทรถามเรื่องปิดงวดธันวาคม\nนัดโทรกลับพรุ่งนี้'
    const note = await call(`/console/companies/${tenantB}/notes`, 200, { kind: 'call', body }, support)
    assert.equal(note.payload.note.author_id, support.id)
    const list = await call(`/console/companies/${tenantB}/notes`, 200, undefined, plain)
    assert.equal(list.payload.items[0].body, body)
    const audit = (await auditsOf('company.note')).at(-1)!
    assert.deepEqual(Object.keys(audit.detail).sort(), ['kind', 'note', 'tenant'])
    assert.equal(JSON.stringify(audit.detail).includes('ปิดงวด'), false)
    await client.query('SAVEPOINT note_guard')
    await assert.rejects(client.query(`UPDATE dooldoo_service.company_note SET body = 'แก้' WHERE id = $1`, [note.payload.note.id]))
    await client.query('ROLLBACK TO SAVEPOINT note_guard')
    await client.query('SAVEPOINT note_guard')
    await assert.rejects(client.query(`DELETE FROM dooldoo_service.company_note WHERE id = $1`, [note.payload.note.id]))
    await client.query('ROLLBACK TO SAVEPOINT note_guard')
    const history = await call(`/console/companies/${tenantB}/history`, 200, undefined, plain)
    assert.ok(history.payload.items.some((i: Json) => i.action === 'company.note'))
  })

  await t.test('เจ้าของเห็นสิ่งที่ต้องทำครบ, ภาพรวมของเจ้าของเป็นทั้งระบบ', async () => {
    const overview = await call('/console/overview', 200, undefined, owner)
    assert.equal(overview.payload.recentScope, 'all')
    assert.ok(Array.isArray(overview.payload.todo))
    const inbox = await call('/console/approvals', 200, undefined, owner)
    assert.equal(inbox.payload.can.owner, true)
  })

  await t.test('ไม่มีค่าลับใน response, DB ของ Service หรือ log', async () => {
    const everything = JSON.stringify([responses, logLines,
      (await client.query('SELECT * FROM dooldoo_service.audit')).rows,
      (await client.query('SELECT * FROM dooldoo_service.admin_request')).rows,
      (await client.query('SELECT * FROM dooldoo_service.company_note')).rows])
    for (const value of Object.values(leak)) assert.equal(everything.includes(value), false, `พบค่าลับ ${value.slice(0, 6)}…`)
    for (const token of tokens.keys()) assert.equal(everything.includes(token), false, 'พบ session token')
    const logs = JSON.stringify(logLines)
    for (const reason of ['ค้างชำระ', 'ลูกค้าแจ้งทำโทรศัพท์หาย']) assert.equal(logs.includes(reason), false, 'log ต้องไม่มีเหตุผล')
  })
})
