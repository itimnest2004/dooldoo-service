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
import { HttpError } from '../src/input.ts'
import { LEGACY_DRAIN_ENV } from '../src/legacy-drain.ts'
import { createService } from '../src/server.ts'
import { coreAppUrl } from '../src/support.ts'
import { testPki } from './helpers/certs.ts'

// CON-SUPPORT (CON-1223) คอนโซลผู้ให้บริการ: ขอเข้าช่วยเหลือบริษัท (grant / break-glass) ผ่าน Core จำลองแบบ mTLS
// Core จริงทดสอบแยกที่ Core test/full/menus/con-support-access.ts (สัญญาเดียวกัน: /internal/v1/support/*)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }

test('CON-SUPPORT หน่วย: DOOLDOO_CORE_APP_URL ต้องเป็น https หรือ http บน loopback ไม่มี query/hash', () => {
  assert.equal(coreAppUrl({ DOOLDOO_CORE_APP_URL: 'https://app.example.test' }).origin, 'https://app.example.test')
  assert.equal(coreAppUrl({ DOOLDOO_CORE_APP_URL: 'http://127.0.0.1:5193' }).port, '5193')
  for (const bad of [undefined, '', 'http://app.example.test', 'https://a.test/?x=1', 'https://a.test/#x', 'https://u:p@a.test', 'ftp://a.test']) {
    assert.throws(() => coreAppUrl({ DOOLDOO_CORE_APP_URL: bad }), (err: unknown) => err instanceof HttpError && err.status === 503)
  }
})

// Core จำลองเฉพาะเส้นทาง support ตรวจ client cert (CN dooldoo-service) และ X-Service-Session เหมือนของจริง
async function startSupportStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined, ownerOf: () => string | undefined) {
  const tenants = new Map<string, { tenantId: string, tenantCode: string, companyName: string, grant: { scope: string, expiresAt: string } | null }>()
  const approvals = new Map<string, { requester: string, approver: string, tenantId: string, used: boolean, serviceRequestId: string, scope: string, minutes: number, reason: string }>()
  // FIX-1224-B (B-12) state จาก Core: pending_open (ยังไม่ใช้รหัส) · active (ใช้รหัสแล้ว session ยังใช้ได้) · expired · ended
  const accesses = new Map<string, { tenantId: string, tenantCode: string, staffId: string, mode: string, scope: string, ended: boolean, state: string, endReason?: string, serviceRequestId?: string }>()
  const seen: { method: string, path: string, body: Json | undefined, staff: string | undefined }[] = []
  const issued: string[] = []
  // FIX-1224-B (B-6) dropApprove = Core บันทึกการอนุมัติแล้วตัดการเชื่อมต่อก่อนตอบ
  // FIX2-1224-B (B-6 รอบ 2) approveRateLimited = Core ตอบ 429 ที่เส้นทางอนุมัติ (ไม่บันทึกรอบนั้น)
  // FIX3-1224-B (B-6 รอบ 3) dropBeforeRecord = ตัดการเชื่อมต่อก่อน Core บันทึก (Core ไม่มีการอนุมัติของคำขอนี้)
  // FIX4-1224-B (R4-04) failEnd = Core ยุติการเข้าไม่ได้ (เครือข่ายล้ม) ตอบ 503
  // FIX5-1224-B (R5-01/R5-02) holdAccesses/holdLaunch = ประตูหน่วงคำตอบ (ปล่อยเมื่อ promise resolve) ใช้จัดลำดับคำขอที่ทำพร้อมกัน
  //   dropLaunch = Core ออกรหัสแล้วตัดการเชื่อมต่อก่อนตอบ (คำตอบหาย)
  const control = { rateLimited: false, dropApprove: false, approveRateLimited: false, dropBeforeRecord: false, failEnd: false, dropLaunch: false,
    holdAccesses: undefined as Promise<void> | undefined, holdLaunch: undefined as Promise<void> | undefined }
  const reply = (res: import('node:http').ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const raw = Buffer.concat(chunks).toString()
      const body = raw ? JSON.parse(raw) as Json : undefined
      const full = new URL((req.url ?? '').replace('/internal/v1', ''), 'https://core.invalid')
      const path = full.pathname
      seen.push({ method: req.method ?? '', path, body, staff })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      const tenantPath = /^\/support\/tenants\/([0-9a-f-]{36})$/.exec(path)
      if (req.method === 'GET' && tenantPath) {
        const tenant = tenants.get(tenantPath[1])
        if (!tenant) return reply(res, 404, { error: 'ไม่พบบริษัท', code: 'NOT_FOUND' })
        const { grant, ...rest } = tenant
        // ฟิลด์เกินสัญญา (schema) ต้องไม่หลุดไปหน้าจอ
        return reply(res, 200, { tenant: { ...rest, schemaName: 'tenant_secret' }, grant })
      }
      if (req.method === 'GET' && path === '/support/accesses') {
        // FIX4-1224-B (R4-04) ตัวกรอง serviceRequestId (Core รับได้ตัวเดียว)
        const byRequest = full.searchParams.get('serviceRequestId')
        const gate = control.holdAccesses
        control.holdAccesses = undefined
        // ประตูหน่วง: ตอบเมื่อปล่อย และถ่ายรายการ ณ ตอนตอบ (FIX6-1224-B R6-01: เหมือน Core ประมวลผลรายการช้า หลังรอบอื่นออกรหัสแล้ว)
        const answer = () => reply(res, 200, { items: snapshot() })
        const snapshot = () => [...accesses.entries()].filter(([, a]) => !byRequest || a.serviceRequestId === byRequest).map(([accessId, a]) => ({
          accessId, tenantId: a.tenantId, tenantCode: a.tenantCode, staffId: a.staffId, staffName: 'เจ้าหน้าที่', mode: a.mode, scope: a.scope,
          startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + 3_600_000).toISOString(), endedAt: a.ended ? new Date().toISOString() : null,
          endReason: a.ended ? (a.endReason ?? 'staff_ended') : null, state: a.ended ? 'ended' : a.state, active: !a.ended && a.state === 'active',
          serviceRequestId: a.serviceRequestId ?? null,
        }))
        if (gate) { void gate.then(answer); return }
        return answer()
      }
      if (req.method === 'POST' && path === '/support/approvals') {
        if (control.approveRateLimited) return reply(res, 429, { error: 'คำขอถี่เกินกำหนด', code: 'RATE_LIMITED' })
        if (body!.requesterStaffId === staff) return reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
        // Core หลัง FIX-1224-B (B-6): ส่งซ้ำด้วยคำขอ/ข้อมูลเดิม = คืนการอนุมัติเดิม (200 replay) · ข้อมูลต่าง = 409
        const earlier = [...approvals.entries()].find(([, a]) => a.serviceRequestId === body!.serviceRequestId)
        if (earlier) {
          const [approvalId, a] = earlier
          const same = a.requester === body!.requesterStaffId && a.approver === staff && a.tenantId === body!.tenantId
            && a.scope === body!.scope && a.minutes === body!.minutes && a.reason === body!.reason
          return same ? reply(res, 200, { approvalId, expiresAt: new Date(Date.now() + 1_800_000).toISOString(), serviceRequestId: body!.serviceRequestId, replay: true })
            : reply(res, 409, { error: 'คำขอนี้อนุมัติไปแล้วด้วยข้อมูลอื่น', code: 'CONFLICT' })
        }
        // FIX3-1224-B (B-6 รอบ 3) เหมือน Core: resultOnly ไม่สร้างการอนุมัติ · พ้น startBy แล้วไม่สร้างการอนุมัติใหม่
        const late = typeof body!.startBy === 'string' && Date.now() > Date.parse(body!.startBy)
        if (body!.resultOnly === true) {
          return late ? reply(res, 404, { error: 'ไม่พบการอนุมัติของคำขอนี้', code: 'APPROVAL_NOT_FOUND' })
            : reply(res, 409, { error: 'ยังสรุปผลไม่ได้', code: 'NOT_FINAL' })
        }
        if (late) return reply(res, 409, { error: 'พ้นเวลาอนุมัติ', code: 'APPROVAL_WINDOW_CLOSED' })
        if (control.dropBeforeRecord) { control.dropBeforeRecord = false; return req.socket.destroy() }
        const approvalId = randomUUID()
        approvals.set(approvalId, { requester: body!.requesterStaffId, approver: staff, tenantId: body!.tenantId, used: false, serviceRequestId: body!.serviceRequestId,
          scope: body!.scope, minutes: body!.minutes, reason: body!.reason })
        if (control.dropApprove) { control.dropApprove = false; return req.socket.destroy() }
        return reply(res, 201, { approvalId, expiresAt: new Date(Date.now() + 1_800_000).toISOString(), serviceRequestId: body!.serviceRequestId })
      }
      if (req.method === 'POST' && path === '/support/launches') {
        if (control.rateLimited) return reply(res, 429, { error: 'ขอรหัสเข้าบ่อยเกินไป', code: 'RATE_LIMITED' })
        const tenant = tenants.get(body!.tenantId)
        if (!tenant) return reply(res, 404, { error: 'ไม่พบบริษัท', code: 'NOT_FOUND' })
        if (body!.mode === 'grant' && !tenant.grant) return reply(res, 403, { error: 'บริษัทยังไม่อนุญาต', code: 'NO_GRANT' })
        if (body!.mode === 'break_glass') {
          const approval = approvals.get(body!.approvalId)
          if (!approval || approval.used || approval.requester !== staff) return reply(res, 403, { error: 'ไม่มีการอนุมัติที่ใช้ได้', code: 'NO_APPROVAL' })
          approval.used = true
        }
        const accessId = randomUUID()
        const launchCode = randomBytes(32).toString('hex')
        issued.push(launchCode)
        accesses.set(accessId, { tenantId: tenant.tenantId, tenantCode: tenant.tenantCode, staffId: staff, mode: body!.mode, scope: body!.scope, ended: false, state: 'pending_open', serviceRequestId: body!.serviceRequestId })
        if (control.dropLaunch) { control.dropLaunch = false; return req.socket.destroy() }
        const gate = control.holdLaunch
        control.holdLaunch = undefined
        if (gate) { void gate.then(() => reply(res, 201, { accessId, launchCode, codeExpiresAt: new Date(Date.now() + 60_000).toISOString(), endsAt: new Date(Date.now() + body!.minutes * 60_000).toISOString(), tenantCode: tenant.tenantCode })); return }
        return reply(res, 201, { accessId, launchCode, codeExpiresAt: new Date(Date.now() + 60_000).toISOString(), endsAt: new Date(Date.now() + body!.minutes * 60_000).toISOString(), tenantCode: tenant.tenantCode })
      }
      const end = /^\/support\/accesses\/([0-9a-f-]{36})\/end$/.exec(path)
      if (req.method === 'POST' && end) {
        if (control.failEnd) return reply(res, 503, { error: 'ฐานข้อมูลไม่พร้อม', code: 'UNAVAILABLE' })
        const access = accesses.get(end[1])
        if (!access) return reply(res, 404, { error: 'ไม่พบ', code: 'NOT_FOUND' })
        const ended = !access.ended
        access.ended = true
        return reply(res, 200, { accessId: end[1], ended, endedAt: new Date().toISOString(), endReason: 'staff_ended' })
      }
      // FIX-1224-B (B-8) เจ้าของรีเซ็ตรหัสผ่าน/ปิดบัญชี: ยุติการเข้าช่วยเหลือที่เปิดอยู่ทั้งหมดของเจ้าหน้าที่คนนั้น
      const staffEnd = /^\/support\/staff\/([0-9a-f-]{36})\/access-ends$/.exec(path)
      if (req.method === 'POST' && staffEnd) {
        if (staff !== ownerOf()) return reply(res, 403, { error: 'เฉพาะเจ้าของ', code: 'FORBIDDEN' })
        if (!['password_reset', 'staff_disabled'].includes(body?.reason)) return reply(res, 400, { error: 'เหตุผลไม่ถูกต้อง', code: 'BAD_REQUEST' })
        let ended = 0
        for (const access of accesses.values()) {
          if (access.staffId === staffEnd[1] && !access.ended) { access.ended = true; access.endReason = 'staff_disabled'; ended++ }
        }
        return reply(res, 200, { staffId: staffEnd[1], ended })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    url: `https://127.0.0.1:${port}`, tenants, approvals, accesses, seen, issued, control,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('CON-SUPPORT ขอเข้าช่วยเหลือบริษัทบน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  let ownerId: string | undefined
  const stub = await startSupportStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token), () => ownerId)
  const savedAppUrl = process.env.DOOLDOO_CORE_APP_URL
  process.env.DOOLDOO_CORE_APP_URL = 'http://127.0.0.1:5193'
  let app: Server | undefined
  t.after(async () => {
    try {
      if (app?.listening) await new Promise<void>((resolve) => app!.close(() => resolve()))
      await client.query('ROLLBACK')
    } finally {
      if (savedAppUrl === undefined) delete process.env.DOOLDOO_CORE_APP_URL
      else process.env.DOOLDOO_CORE_APP_URL = savedAppUrl
      client.release()
      await pool.end()
      await stub.close()
      pki.cleanup()
    }
  })
  await client.query('BEGIN')
  let beforeWork: (() => Promise<unknown>) | undefined
  const db: Database = {
    query: client.query.bind(client),
    async transaction(work) {
      await client.query('SAVEPOINT service_request')
      // FIX-1224-B (B-5) จำลองการแข่ง: งานที่ทำ "ระหว่าง" ตรวจรหัสผ่านนอก transaction กับการเริ่ม transaction ของ login
      const between = beforeWork
      beforeWork = undefined
      if (between) await between()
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

  async function call(path: string, status: number, body?: Json, session?: Session, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
    const payload = await res.json() as Json
    assert.equal(res.status, status, `${path}: ${JSON.stringify(payload)}`)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const sessionOf = (res: Response, csrf: string): Session => {
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    return { cookie, csrf, token: cookie.split('=')[1] }
  }
  const password = () => randomBytes(18).toString('hex')
  const ownerPassword = password()
  const setup = await call('/setup', 200, { username: 'sup-owner', displayName: 'เจ้าของ CON-SUPPORT', password: ownerPassword, token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  ownerId = (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'sup-owner'`)).rows[0].id
  tokens.set(owner.token, ownerId!)
  const support = await addStaff('sup-agent', ['support'])
  const both = await addStaff('sup-both', ['support', 'support_approver'])
  const approver = await addStaff('sup-approver', ['support_approver'])
  const plain = await addStaff('sup-plain', [])

  const digits = randomInt(100000, 999999)
  const granted = { tenantId: randomUUID(), tenantCode: `C${digits}`, companyName: 'บริษัทอนุญาต', grant: { scope: 'edit', expiresAt: new Date(Date.now() + 86_400_000).toISOString() } }
  const viewOnly = { tenantId: randomUUID(), tenantCode: `C${digits + 1}`, companyName: 'บริษัทดูอย่างเดียว', grant: { scope: 'view', expiresAt: new Date(Date.now() + 86_400_000).toISOString() } }
  const closed = { tenantId: randomUUID(), tenantCode: `C${digits + 2}`, companyName: 'บริษัทไม่อนุญาต', grant: null }
  for (const tenant of [granted, viewOnly, closed]) stub.tenants.set(tenant.tenantId, tenant)
  const request = (tenant: { tenantId: string }, extra: Json = {}) => ({ tenantId: tenant.tenantId, mode: 'grant', scope: 'edit', minutes: 60, reason: 'ลูกค้าแจ้งปิดงวดไม่ได้', ...extra })

  await t.test('สิทธิ์: ไม่มี support/support_approver ใช้ไม่ได้ ข้อมูลบริษัทส่งเฉพาะฟิลด์ตามสัญญา', async () => {
    await call(`/support/tenants/${granted.tenantId}`, 403, undefined, plain)
    await call('/support/requests', 403, undefined, plain)
    await call('/support/requests', 403, request(granted), plain)
    await call(`/support/tenants/${granted.tenantId}`, 403, undefined, approver)
    const info = await call(`/support/tenants/${granted.tenantId}`, 200, undefined, support)
    assert.deepEqual(Object.keys(info.payload).sort(), ['companyName', 'grant', 'tenantCode', 'tenantId'])
    assert.equal(JSON.stringify(info.payload).includes('tenant_secret'), false)
    assert.equal(info.payload.grant.scope, 'edit')
  })

  await t.test('CSRF/Origin และบัญชีที่ต้องเปลี่ยนรหัส ถูกปฏิเสธ', async () => {
    await call('/support/requests', 403, request(granted), { ...support, csrf: 'x'.repeat(64) })
    await call('/support/requests', 403, request(granted), support, { Origin: 'http://evil.example' })
    await client.query('UPDATE dooldoo_service.staff SET password_must_change = true WHERE id = $1', [support.id])
    await call('/support/requests', 403, request(granted), support)
    await call('/support/requests', 403, undefined, support)
    await client.query('UPDATE dooldoo_service.staff SET password_must_change = false WHERE id = $1', [support.id])
  })

  let grantAccessId = ''
  await t.test('แบบบริษัทอนุญาต: ได้ลิงก์เข้าครั้งเดียว ไม่เก็บรหัสใน DB/audit/log และ audit จับคู่ requestId กับ Core', async () => {
    const before = stub.seen.length
    const res = await call('/support/requests', 200, request(granted), support)
    assert.match(res.payload.launchUrl, new RegExp(`^http://127\\.0\\.0\\.1:5193/#support=[0-9a-f]{64}&company=${granted.tenantCode}$`))
    const code = stub.issued.at(-1)!
    assert.ok(res.payload.launchUrl.includes(code))
    grantAccessId = res.payload.accessId
    const launch = stub.seen.slice(before).find((s) => s.path === '/support/launches')!
    assert.deepEqual(Object.keys(launch.body!).sort(), ['minutes', 'mode', 'reason', 'scope', 'serviceRequestId', 'tenantId'])
    assert.equal(launch.staff, support.id)
    const row = (await client.query('SELECT * FROM dooldoo_service.support_request WHERE id = $1', [res.payload.request])).rows[0]
    assert.equal(row.status, 'launched')
    assert.equal(row.core_access_id, grantAccessId)
    const audits = (await client.query(`SELECT action, detail::text AS detail FROM dooldoo_service.audit WHERE staff_id = $1 AND action LIKE 'support.%' ORDER BY id`, [support.id])).rows
    assert.deepEqual(audits.map((a) => a.action), ['support.request', 'support.enter'])
    assert.equal(JSON.parse(audits[1].detail).requestId, res.payload.requestId)
    const everything = JSON.stringify([(await client.query('SELECT * FROM dooldoo_service.support_request')).rows,
      (await client.query('SELECT * FROM dooldoo_service.audit')).rows, logLines])
    for (const issued of stub.issued) assert.equal(everything.includes(issued), false, 'พบ launch code ใน DB/audit/log')
  })

  await t.test('แบบบริษัทอนุญาต: บริษัทไม่อนุญาต/อนุญาตแค่ดู/เกินเวลา ถูกปฏิเสธก่อนขอรหัส', async () => {
    const launches = () => stub.seen.filter((s) => s.path === '/support/launches').length
    const before = launches()
    await call('/support/requests', 403, request(closed), support)
    await call('/support/requests', 403, request(viewOnly), support)
    await call('/support/requests', 200, request(viewOnly, { scope: 'view' }), support)
    await call('/support/requests', 400, request(granted, { minutes: 241 }), support)
    await call('/support/requests', 400, request(granted, { reason: '  ' }), support)
    await call('/support/requests', 400, request(granted, { extra: 1 }), support)
    await call('/support/requests', 400, request(granted, { mode: 'break_glass', minutes: 121 }), support)
    assert.equal(launches(), before + 1)
  })

  await t.test('ฉุกเฉิน: ผู้ขออนุมัติเองไม่ได้ ผู้อนุมัติคนอื่นอนุมัติแล้วผู้ขอเข้าได้ครั้งเดียว', async () => {
    const created = await call('/support/requests', 200, request(closed, { mode: 'break_glass', minutes: 30 }), both)
    const id = created.payload.request.id
    assert.equal(created.payload.request.status, 'pending')
    assert.equal(created.payload.launchUrl, undefined)
    await call(`/support/requests/${id}/approve`, 403, {}, both)
    await call(`/support/requests/${id}/approve`, 403, {}, support)
    await call(`/support/requests/${id}/launch`, 409, {}, both)
    const approved = await call(`/support/requests/${id}/approve`, 200, {}, approver)
    assert.equal(approved.payload.request.status, 'approved')
    assert.equal(approved.payload.request.approverName, 'เจ้าหน้าที่ sup-approver')
    const sent = stub.seen.filter((s) => s.path === '/support/approvals').at(-1)!
    assert.equal(sent.body!.requesterStaffId, both.id)
    assert.equal(sent.staff, approver.id)
    await call(`/support/requests/${id}/approve`, 409, {}, approver)
    await call(`/support/requests/${id}/launch`, 404, {}, support)
    const launched = await call(`/support/requests/${id}/launch`, 200, {}, both)
    assert.match(launched.payload.launchUrl, /#support=[0-9a-f]{64}&company=/)
    await call(`/support/requests/${id}/launch`, 409, {}, both)
    const audit = (await client.query(`SELECT action FROM dooldoo_service.audit WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [id])).rows
    assert.deepEqual(audit.map((a) => a.action), ['support.request', 'support.approve', 'support.enter'])
  })

  await t.test('ฉุกเฉิน: ไม่อนุมัติ ยกเลิก และคำขอค้างเกิน 30 นาที ใช้ไม่ได้', async () => {
    const rejected = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    // SVC-REDESIGN ปฏิเสธต้องมีเหตุผล
    await call(`/support/requests/${rejected}/reject`, 400, {}, approver)
    await call(`/support/requests/${rejected}/reject`, 200, { reason: 'ยังไม่มีหลักฐานจากลูกค้า' }, approver)
    await call(`/support/requests/${rejected}/launch`, 409, {}, support)
    const cancelled = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    await call(`/support/requests/${cancelled}/cancel`, 404, {}, approver)
    await call(`/support/requests/${cancelled}/cancel`, 200, {}, support)
    await call(`/support/requests/${cancelled}/approve`, 409, {}, approver)
    const stale = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    await client.query(`UPDATE dooldoo_service.support_request SET created_at = now() - interval '31 minutes' WHERE id = $1`, [stale])
    await call(`/support/requests/${stale}/approve`, 409, {}, approver)
    const list = await call('/support/requests', 200, undefined, approver)
    assert.equal(list.payload.items.find((item: Json) => item.id === stale).status, 'expired')
    assert.equal(list.payload.can.approve, true)
    assert.equal(list.payload.can.support, false)
  })

  await t.test('DB บังคับผู้ขอ ≠ ผู้อนุมัติ แม้ข้ามโค้ด', async () => {
    const id = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), both)).payload.request.id
    await client.query('SAVEPOINT same_person')
    await assert.rejects(client.query(`UPDATE dooldoo_service.support_request SET approver_id = requester_id WHERE id = $1`, [id]), /support_request_two_people/)
    await client.query('ROLLBACK TO SAVEPOINT same_person')
  })

  await t.test('Core ตอบ 429 (rate limit ขอรหัส) ส่งต่อเป็น 429 และคำขอปิดเป็น failed', async () => {
    // ทั้งเทสต์อยู่ในธุรกรรมเดียว now() เท่ากันทุกแถว จึงนับจำนวนแทนการเรียงตามเวลา
    const failedCount = async () => Number((await client.query(`SELECT count(*) FROM dooldoo_service.support_request WHERE requester_id = $1 AND status = 'failed'`, [support.id])).rows[0].count)
    const before = await failedCount()
    stub.control.rateLimited = true
    const res = await call('/support/requests', 429, request(granted), support)
    assert.match(res.payload.error, /RATE_LIMITED/)
    stub.control.rateLimited = false
    assert.equal(await failedCount(), before + 1)
    const launching = await client.query(`SELECT 1 FROM dooldoo_service.support_request WHERE status = 'launching'`)
    assert.equal(launching.rowCount, 0)
  })

  await t.test('รายการเข้าช่วยเหลือและยุติ: audit support.exit พร้อม requestId ของ Core', async () => {
    await call('/support/accesses', 403, undefined, plain)
    stub.accesses.get(grantAccessId)!.state = 'active'
    const list = await call('/support/accesses', 200, undefined, approver)
    assert.ok(list.payload.items.some((item: Json) => item.accessId === grantAccessId && item.active))
    await call(`/support/accesses/${grantAccessId}/end`, 400, { extra: 1 }, support)
    const ended = await call(`/support/accesses/${grantAccessId}/end`, 200, {}, support)
    assert.equal(ended.payload.ended, true)
    const audit = (await client.query(`SELECT detail FROM dooldoo_service.audit WHERE action = 'support.exit' ORDER BY id DESC LIMIT 1`)).rows[0]
    assert.equal(audit.detail.accessId, grantAccessId)
    assert.equal(audit.detail.requestId, ended.payload.requestId)
    await call(`/support/accesses/${randomUUID()}/end`, 404, {}, support)
  })

  await t.test('FIX-1224-B B-6: จองคำขอก่อนเรียก Core · คำตอบหาย = approving ผู้อนุมัติคนเดิมกดซ้ำได้ผลเดิม (ไม่อนุมัติซ้ำ)', async () => {
    const id = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    const approvalsBefore = stub.approvals.size
    stub.control.dropApprove = true
    const unknown = await call(`/support/requests/${id}/approve`, 504, {}, approver)
    assert.match(unknown.payload.error, /ไม่อนุมัติซ้ำ/)
    const row = async () => (await client.query('SELECT status, approver_id, core_approval_id FROM dooldoo_service.support_request WHERE id = $1', [id])).rows[0]
    assert.deepEqual(await row(), { status: 'approving', approver_id: approver.id, core_approval_id: null })
    // ระหว่าง approving: ผู้อนุมัติคนอื่นอนุมัติแทรกไม่ได้ ผู้ขอยกเลิก/เข้าไม่ได้ ไม่ถึง Core
    const sentBefore = stub.seen.filter((s) => s.path === '/support/approvals').length
    await call(`/support/requests/${id}/approve`, 409, {}, both)
    await call(`/support/requests/${id}/cancel`, 409, {}, support)
    await call(`/support/requests/${id}/launch`, 409, {}, support)
    assert.equal(stub.seen.filter((s) => s.path === '/support/approvals').length, sentBefore)
    const list = await call('/support/requests', 200, undefined, approver)
    assert.equal(list.payload.items.find((item: Json) => item.id === id).status, 'approving')
    // ผู้อนุมัติคนเดิมกดซ้ำ: Core คืนการอนุมัติเดิม (replay) Service ปิดเป็น approved ด้วย approvalId เดียวกัน
    const retried = await call(`/support/requests/${id}/approve`, 200, {}, approver)
    assert.equal(retried.payload.request.status, 'approved')
    assert.equal(stub.approvals.size, approvalsBefore + 1, 'Core มีการอนุมัติเดียวของคำขอนี้')
    const [approvalId] = [...stub.approvals.entries()].find(([, a]) => a.serviceRequestId === id)!
    assert.equal((await row()).core_approval_id, approvalId)
    const audit = (await client.query(`SELECT action FROM dooldoo_service.audit WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [id])).rows
    assert.deepEqual(audit.map((a) => a.action), ['support.request', 'support.approve_unknown', 'support.approve'])
    await call(`/support/requests/${id}/cancel`, 200, {}, support)
  })

  await t.test('FIX2-1224-B B-6: คำตอบหายแล้วลองซ้ำเจอ 429 = คงจอง (ไม่คืน pending) · 429 รอบแรกที่ไม่เคยส่งถึง Core = คืน pending', async () => {
    const row = async (rid: string) => (await client.query(
      'SELECT status, approver_id, core_approval_id, core_maybe_sent FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]
    const auditOf = async (rid: string) => (await client.query(
      `SELECT action, detail FROM dooldoo_service.audit WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [rid])).rows
    // (ก) รอบแรก Core บันทึกแล้วแต่คำตอบหาย → ลองซ้ำถูกจำกัดอัตรา (429): Core อาจมีการอนุมัติแล้ว จึงต้องคง approving
    const id = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    stub.control.dropApprove = true
    await call(`/support/requests/${id}/approve`, 504, {}, approver)
    stub.control.approveRateLimited = true
    const limited = await call(`/support/requests/${id}/approve`, 429, {}, approver)
    assert.match(limited.payload.error, /อาจบันทึกที่ Core แล้ว/)
    stub.control.approveRateLimited = false
    assert.deepEqual(await row(id), { status: 'approving', approver_id: approver.id, core_approval_id: null, core_maybe_sent: true })
    // คิวไม่เปิด: ผู้อนุมัติอื่นอนุมัติ/ปฏิเสธไม่ได้ ผู้ขอยกเลิกไม่ได้ (ไม่มีคำขอใหม่ไปถึง Core)
    const sentBefore = stub.seen.filter((s) => s.path === '/support/approvals').length
    await call(`/support/requests/${id}/approve`, 409, {}, both)
    await call(`/support/requests/${id}/reject`, 409, { reason: 'ทดสอบปฏิเสธระหว่างรอผล' }, both)
    await call(`/support/requests/${id}/cancel`, 409, {}, support)
    assert.equal(stub.seen.filter((s) => s.path === '/support/approvals').length, sentBefore)
    // ผู้อนุมัติคนเดิมกดซ้ำได้ผลเดิมจาก Core (replay) ปิดเป็น approved ด้วยการอนุมัติเดียว
    const ok = await call(`/support/requests/${id}/approve`, 200, {}, approver)
    assert.equal(ok.payload.request.status, 'approved')
    const mine = [...stub.approvals.entries()].filter(([, a]) => a.serviceRequestId === id)
    assert.equal(mine.length, 1)
    assert.equal((await row(id)).core_approval_id, mine[0][0])
    const trail = await auditOf(id)
    assert.deepEqual(trail.map((a) => a.action), ['support.request', 'support.approve_unknown', 'support.approve_unknown', 'support.approve'])
    assert.equal(trail[2].detail.earlierAttempt, true)
    assert.equal(trail[3].detail.replay, true)
    await call(`/support/requests/${id}/cancel`, 200, {}, support)

    // (ข) รอบแรก (ไม่เคยส่งถึง Core) ถูกจำกัดอัตรา = ยืนยันได้ว่ายังไม่ถูกบันทึก คืน pending ให้ผู้อนุมัติคนอื่นทำต่อได้
    const id2 = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    stub.control.approveRateLimited = true
    await call(`/support/requests/${id2}/approve`, 429, {}, approver)
    stub.control.approveRateLimited = false
    assert.deepEqual(await row(id2), { status: 'pending', approver_id: null, core_approval_id: null, core_maybe_sent: false })
    assert.deepEqual((await auditOf(id2)).map((a) => a.action), ['support.request', 'support.approve_failed'])
    const other = await call(`/support/requests/${id2}/approve`, 200, {}, both)
    assert.equal(other.payload.request.status, 'approved')
    await call(`/support/requests/${id2}/cancel`, 200, {}, support)
  })

  await t.test('FIX3-1224-B B-6 รอบ 3: พ้นเวลาอนุมัติแล้วผู้อนุมัติคนเดิมตรวจผลได้ (ไม่เริ่มอนุมัติใหม่) · Core ไม่มีผล = ปิดไม่สำเร็จ', async () => {
    const row = async (rid: string) => (await client.query('SELECT status, core_approval_id FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]
    const trail = async (rid: string) => (await client.query(
      `SELECT action, detail FROM dooldoo_service.audit WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [rid])).rows
    const sentFor = (rid: string) => stub.seen.filter((s) => s.path === '/support/approvals' && s.body?.serviceRequestId === rid)
    const backdate = (rid: string) => client.query(`UPDATE dooldoo_service.support_request SET created_at = now() - interval '31 minutes' WHERE id = $1`, [rid])
    // (ก) Core บันทึกแล้วแต่คำตอบหาย จากนั้นพ้น 30 นาที: ยังแสดง "กำลังบันทึก" ผู้อนุมัติคนเดิมกดตรวจผลได้ คนอื่นไม่ได้
    const id = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    stub.control.dropApprove = true
    await call(`/support/requests/${id}/approve`, 504, {}, approver)
    await backdate(id)
    const mineView = (await call('/support/requests', 200, undefined, approver)).payload.items.find((i: Json) => i.id === id)
    assert.deepEqual([mineView.status, mineView.canCheck], ['approving', true])
    const otherView = (await call('/support/requests', 200, undefined, both)).payload.items.find((i: Json) => i.id === id)
    assert.equal(otherView.canCheck, false)
    await call(`/support/requests/${id}/approve`, 409, {}, both)
    const approvalsBefore = stub.approvals.size
    const checked = await call(`/support/requests/${id}/approve`, 200, {}, approver)
    assert.equal(checked.payload.request.status, 'approved')
    assert.equal(stub.approvals.size, approvalsBefore, 'ตรวจผลไม่สร้างการอนุมัติใหม่')
    const last = sentFor(id).at(-1)!
    assert.equal(last.body!.resultOnly, true)
    assert.match(String(last.body!.startBy), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/)
    assert.ok(sentFor(id).every((s) => typeof s.body!.startBy === 'string'), 'ทุกคำขอไป Core มีเส้นตาย startBy')
    const [approvalId] = [...stub.approvals.entries()].find(([, a]) => a.serviceRequestId === id)!
    assert.equal((await row(id)).core_approval_id, approvalId)
    const done = (await trail(id)).at(-1)!
    assert.deepEqual([done.action, done.detail.checked, done.detail.approvalId], ['support.approve', true, approvalId])
    await call(`/support/requests/${id}/cancel`, 200, {}, support)
    // (ข) ตัดการเชื่อมต่อก่อน Core บันทึก แล้วพ้น 30 นาที: ตรวจผล → Core ยืนยันว่าไม่มี (ผลสุดท้าย) = failed + audit ในธุรกรรมเดียว
    const id2 = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    stub.control.dropBeforeRecord = true
    await call(`/support/requests/${id2}/approve`, 504, {}, approver)
    assert.equal((await row(id2)).status, 'approving')
    await backdate(id2)
    const before2 = stub.approvals.size
    const closedOut = await call(`/support/requests/${id2}/approve`, 409, {}, approver)
    assert.match(closedOut.payload.error, /ไม่ได้บันทึกการอนุมัตินี้/)
    assert.equal(stub.approvals.size, before2, 'ไม่มีการอนุมัติใหม่หลังเส้นตาย')
    assert.equal((await row(id2)).status, 'failed')
    const failed = (await trail(id2)).at(-1)!
    assert.deepEqual([failed.action, failed.detail.code, failed.detail.checked], ['support.approve_failed', 'NOT_APPROVED', true])
    await call(`/support/requests/${id2}/approve`, 409, {}, approver)
  })

  await t.test('FIX4-1224-B R4-03: คำขอเข้าช่วยเหลือที่อาจมีรอบจาก Service รุ่นก่อน (ไม่ส่ง startBy) ไม่ปิดจาก APPROVAL_NOT_FOUND ก่อนขั้นระบาย', async () => {
    const row = async (rid: string) => (await client.query('SELECT status, start_enforced FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]
    const lastAudit = async (rid: string) => (await client.query(
      `SELECT action, detail FROM dooldoo_service.audit WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id DESC LIMIT 1`, [rid])).rows[0]
    const backdate = (rid: string) => client.query(`UPDATE dooldoo_service.support_request SET created_at = now() - interval '31 minutes' WHERE id = $1`, [rid])
    const previous = process.env[LEGACY_DRAIN_ENV]
    const setDrain = (minutesAgo: number | null) => {
      if (minutesAgo === null) delete process.env[LEGACY_DRAIN_ENV]
      else process.env[LEGACY_DRAIN_ENV] = new Date(Date.now() - minutesAgo * 60_000).toISOString()
    }
    try {
      setDrain(null)
      // (ก) คำขอใหม่: รอบแรกที่จองส่ง startBy เสมอ = start_enforced
      const fresh = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
      stub.control.dropBeforeRecord = true
      await call(`/support/requests/${fresh}/approve`, 504, {}, approver)
      assert.deepEqual(await row(fresh), { status: 'approving', start_enforced: true })
      await client.query(`UPDATE dooldoo_service.support_request SET status = 'cancelled' WHERE id = $1`, [fresh])
      // (ข) แถวรุ่นก่อน: Service รุ่นก่อนจองและส่งไป Core แล้ว (core_maybe_sent ไม่มี start_enforced) ผู้อนุมัติคนเดิมกดซ้ำด้วยรุ่นใหม่
      //     รอบใหม่ส่ง startBy แต่รอบเก่าอาจถึง Core ภายหลัง = ยังไม่ start_enforced
      const legacy = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
      await client.query(`UPDATE dooldoo_service.support_request SET status = 'approving', approver_id = $2, approver_name = 'ผู้อนุมัติ',
        core_maybe_sent = true, start_enforced = false WHERE id = $1`, [legacy, approver.id])
      stub.control.dropBeforeRecord = true
      await call(`/support/requests/${legacy}/approve`, 504, {}, approver)
      assert.deepEqual(await row(legacy), { status: 'approving', start_enforced: false })
      await backdate(legacy)
      const approvals = stub.approvals.size
      const waiting = await call(`/support/requests/${legacy}/approve`, 409, {}, approver)
      assert.match(waiting.payload.error, /ระบบรุ่นก่อน/)
      assert.equal((await row(legacy)).status, 'approving', 'ยังไม่ระบายงานรุ่นเดิม: APPROVAL_NOT_FOUND ไม่ใช่ผลสุดท้าย')
      const unknown = await lastAudit(legacy)
      assert.deepEqual([unknown.action, unknown.detail.code, unknown.detail.checked], ['support.approve_unknown', 'LEGACY_UNCONFIRMED', true])
      // ระบายแล้วแต่ยังไม่พ้นระยะเผื่อ = ยังรอ
      setDrain(5)
      await call(`/support/requests/${legacy}/approve`, 409, {}, approver)
      assert.equal((await row(legacy)).status, 'approving')
      // พ้นขั้นระบาย + ระยะเผื่อ: Core ยืนยันว่าไม่มี = ผลสุดท้าย failed (audit ในธุรกรรมเดียว) ไม่มีการอนุมัติใหม่
      setDrain(60)
      const closedOut = await call(`/support/requests/${legacy}/approve`, 409, {}, approver)
      assert.match(closedOut.payload.error, /ไม่ได้บันทึกการอนุมัตินี้/)
      assert.equal((await row(legacy)).status, 'failed')
      const failed = await lastAudit(legacy)
      assert.deepEqual([failed.action, failed.detail.code], ['support.approve_failed', 'NOT_APPROVED'])
      assert.equal(stub.approvals.size, approvals)
    } finally {
      if (previous === undefined) delete process.env[LEGACY_DRAIN_ENV]
      else process.env[LEGACY_DRAIN_ENV] = previous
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

  await t.test('FIX3-1224-B คิวช่วยเหลือฉุกเฉิน: สร้าง/ปฏิเสธ/ยกเลิก กับ audit อยู่ในธุรกรรมเดียว (audit ล้ม = สถานะไม่เปลี่ยน)', async () => {
    const statusOf = async (rid: string) => (await client.query('SELECT status FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]?.status
    const count = async (action: string, rid: string) => Number((await client.query(
      `SELECT count(*) FROM dooldoo_service.audit WHERE action = $1 AND detail->>'request' = $2`, [action, rid])).rows[0].count)
    const reasonText = 'สร้างคำขอแล้ว audit ล้ม'
    await withFailingAudit('support.request', async () => {
      await call('/support/requests', 500, request(closed, { mode: 'break_glass', scope: 'view', reason: reasonText }), support)
    })
    assert.equal(Number((await client.query('SELECT count(*) FROM dooldoo_service.support_request WHERE reason = $1', [reasonText])).rows[0].count), 0)
    const rej = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    await withFailingAudit('support.reject', async () => {
      await call(`/support/requests/${rej}/reject`, 500, { reason: 'ทดสอบ audit ล้ม' }, approver)
    })
    assert.equal(await statusOf(rej), 'pending')
    await call(`/support/requests/${rej}/reject`, 200, { reason: 'ทดสอบ audit ล้ม' }, approver)
    assert.deepEqual([await statusOf(rej), await count('support.reject', rej)], ['rejected', 1])
    const can = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id
    await withFailingAudit('support.cancel', async () => {
      await call(`/support/requests/${can}/cancel`, 500, {}, support)
    })
    assert.equal(await statusOf(can), 'pending')
    await call(`/support/requests/${can}/cancel`, 200, {}, support)
    assert.deepEqual([await statusOf(can), await count('support.cancel', can)], ['cancelled', 1])
  })

  await t.test('FIX4-1224-B R4-04: Core ออกรหัสแล้วแต่บันทึกผลไม่ได้ = ยุติการเข้านั้นทันที · ค้าง launching กู้ได้จากผลที่ผูกรหัสคำขอ (ปิด/คืนอนุมัติ) พร้อม audit', async () => {
    const statusOf = async (rid: string) => (await client.query('SELECT status FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]?.status
    const audits = async (rid: string) => (await client.query(`SELECT action, detail FROM dooldoo_service.audit
      WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [rid])).rows as { action: string, detail: Json }[]
    const accessOf = (rid: string) => [...stub.accesses.entries()].filter(([, a]) => a.serviceRequestId === rid)
    const launches = () => stub.seen.filter((s) => s.path === '/support/launches').length
    const age = (rid: string) => client.query(`UPDATE dooldoo_service.support_request SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [rid])
    const approvedRequest = async () => {
      const rid = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id as string
      assert.equal((await call(`/support/requests/${rid}/approve`, 200, {}, approver)).payload.request.status, 'approved')
      return rid
    }

    // (1) Core ออกรหัสแล้ว audit support.enter ล้ม: ไม่ได้ลิงก์ และ Service ยุติการเข้านั้นที่ Core ทันที แถวค้าง launching
    const first = await approvedRequest()
    await withFailingAudit('support.enter', async () => {
      await call(`/support/requests/${first}/launch`, 500, {}, support)
    })
    assert.equal(await statusOf(first), 'launching')
    assert.deepEqual(accessOf(first).map(([, a]) => a.ended), [true], 'รหัสที่ไม่ได้ส่งถึงผู้ใช้ต้องถูกยุติที่ Core')
    // ยังไม่พ้นเวลากู้ = 409 ไม่เรียก Core ซ้ำ · พ้นแล้วผู้ขอเห็นปุ่มตรวจสถานะ (คนอื่นไม่เห็น)
    await call(`/support/requests/${first}/launch`, 409, {}, support)
    await age(first)
    const listed = (await call('/support/requests', 200, undefined, support)).payload.items.find((item: Json) => item.id === first)
    assert.equal(listed.canRecover, true)
    assert.equal((await call('/support/requests', 200, undefined, approver)).payload.items.find((item: Json) => item.id === first).canRecover, false)
    const before = launches()
    const recovered = await call(`/support/requests/${first}/launch`, 409, {}, support)
    assert.match(recovered.payload.error, /สร้างคำขอใหม่/)
    assert.equal(launches(), before, 'กู้แล้วไม่ขอรหัสใหม่ (การอนุมัติใช้ไปแล้ว)')
    assert.equal(await statusOf(first), 'failed')
    const recoveredAudit = (await audits(first)).filter((a) => a.action === 'support.launch_failed')
    assert.deepEqual(recoveredAudit.map((a) => [a.detail.recovered, a.detail.code, a.detail.accessesEnded]), [[true, 'LINK_NOT_DELIVERED', 0]])

    // (2) ยุติทันทีไม่สำเร็จ (Core ยุติไม่ได้): การกู้ยุติให้ก่อนปิด · ยุติยังไม่ได้ = คงค้าง launching
    const second = await approvedRequest()
    stub.control.failEnd = true
    try {
      await withFailingAudit('support.enter', async () => {
        await call(`/support/requests/${second}/launch`, 500, {}, support)
      })
      await age(second)
      await call(`/support/requests/${second}/launch`, 502, {}, support)
      assert.equal(await statusOf(second), 'launching', 'ยุติที่ Core ไม่ได้ = ยังไม่ปิดคำขอ')
    } finally {
      stub.control.failEnd = false
    }
    assert.deepEqual(accessOf(second).map(([, a]) => a.ended), [false])
    await call(`/support/requests/${second}/launch`, 409, {}, support)
    assert.deepEqual(accessOf(second).map(([, a]) => a.ended), [true])
    assert.equal(await statusOf(second), 'failed')
    assert.equal((await audits(second)).find((a) => a.action === 'support.launch_failed' && a.detail.recovered)?.detail.accessesEnded, 1)

    // (3) Service ล่มก่อนเรียก Core (ค้าง launching ไม่มีการเข้าที่ Core): กู้คืนเป็นอนุมัติแล้วเข้าต่อได้ในคำขอเดียวกัน
    //     audit ของการกู้ล้ม = คงค้าง (ไม่มีอะไรเปลี่ยน) ลองใหม่ได้
    const third = await approvedRequest()
    await client.query(`UPDATE dooldoo_service.support_request SET status = 'launching', updated_at = now() - interval '5 minutes' WHERE id = $1`, [third])
    await withFailingAudit('support.launch_failed', async () => {
      await call(`/support/requests/${third}/launch`, 500, {}, support)
    })
    assert.equal(await statusOf(third), 'launching')
    const resumed = await call(`/support/requests/${third}/launch`, 200, {}, support)
    assert.match(resumed.payload.launchUrl, /#support=[0-9a-f]{64}&company=/)
    assert.equal(await statusOf(third), 'launched')
    assert.deepEqual((await audits(third)).map((a) => [a.action, a.detail.code ?? null]),
      [['support.request', null], ['support.approve', null], ['support.launch_failed', 'NOT_STARTED'], ['support.enter', null]])
    assert.equal(accessOf(third).length, 1, 'Core ออกรหัสครั้งเดียว')
  })

  await t.test('FIX5-1224-B R5-01/R5-02: กู้ launching พร้อมกันไม่ทับการจองรอบใหม่ · launch ที่บันทึกผลไม่ได้ไม่คืนลิงก์ · คำตอบ launch หาย = กู้และยุติการเข้า', async () => {
    const statusOf = async (rid: string) => (await client.query('SELECT status FROM dooldoo_service.support_request WHERE id = $1', [rid])).rows[0]?.status
    const audits = async (rid: string) => (await client.query(`SELECT action, detail FROM dooldoo_service.audit
      WHERE action LIKE 'support.%' AND detail->>'request' = $1 ORDER BY id`, [rid])).rows as { action: string, detail: Json }[]
    const accessOf = (rid: string) => [...stub.accesses.entries()].filter(([, a]) => a.serviceRequestId === rid)
    const approvedRequest = async () => {
      const rid = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), support)).payload.request.id as string
      assert.equal((await call(`/support/requests/${rid}/approve`, 200, {}, approver)).payload.request.status, 'approved')
      return rid
    }
    const gate = () => { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve }); return { wait, open } }
    const until = async (done: () => boolean) => {
      for (let i = 0; i < 500 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10))
      assert.ok(done(), 'คำขอไม่ถึงจุดที่รอ')
    }
    const sentTo = (path: string, rid?: string) => stub.seen.filter((s) => s.path === path && (!rid || s.body?.serviceRequestId === rid)).length

    // (1) R5-01 + FIX6-1224-B R6-01: ค้าง launching ไม่มีการเข้าที่ Core · B กดตรวจสถานะก่อน (จองสิทธิ์กู้แล้วรอรายการจาก Core
    //     ซึ่ง Core ประมวลผลช้า ถ่ายรายการตอนตอบ) · A กดซ้ำระหว่างนั้น = 409 ไม่ค้น/ไม่ยุติ/ไม่ขอรหัส · B ได้คำตอบแล้วกู้และเปิดการเข้าต่อได้
    //     (ก่อนแก้: A กู้และได้ลิงก์ แล้วรายการของ B เห็น access ของ A จึงยุติลิงก์ที่เพิ่งส่ง โดย Service ไม่มี audit)
    const race = await approvedRequest()
    await client.query(`UPDATE dooldoo_service.support_request SET status = 'launching', updated_at = now() - interval '5 minutes' WHERE id = $1`, [race])
    const listsBefore = sentTo('/support/accesses')
    const holdB = gate()
    stub.control.holdAccesses = holdB.wait
    const b = call(`/support/requests/${race}/launch`, 200, {}, support)
    await until(() => sentTo('/support/accesses') > listsBefore)
    const blocked = await call(`/support/requests/${race}/launch`, 409, {}, support)
    assert.match(blocked.payload.error, /กำลัง/)
    assert.equal(sentTo('/support/accesses'), listsBefore + 1, 'คำขอที่จองสิทธิ์กู้ไม่ได้ต้องไม่ค้นรายการ')
    assert.equal(sentTo('/support/launches', race), 0)
    holdB.open()
    assert.match((await b).payload.launchUrl, /#support=[0-9a-f]{64}&company=/)
    assert.equal(await statusOf(race), 'launched')
    const raceTrail = (await audits(race)).map((x) => [x.action, x.detail.code ?? null])
    assert.deepEqual(raceTrail, [['support.request', null], ['support.approve', null], ['support.launch_failed', 'NOT_STARTED'], ['support.enter', null]])
    assert.deepEqual(accessOf(race).map(([, x]) => x.ended), [false], 'Core ออกรหัสครั้งเดียว ยังใช้ได้ ไม่ถูกการกู้ยุติ')

    // (1b) FIX6-1224-B R6-01: การกู้ยุติ access แล้วแต่แถวถูกเปลี่ยนระหว่างนั้น (CAS ปลายทางไม่ผ่าน) = 409 พร้อม audit การยุติฝั่ง Service
    const changedMid = await approvedRequest()
    stub.control.dropLaunch = true
    await call(`/support/requests/${changedMid}/launch`, 504, {}, support)
    await client.query(`UPDATE dooldoo_service.support_request SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [changedMid])
    const listed = sentTo('/support/accesses')
    const holdC = gate()
    stub.control.holdAccesses = holdC.wait
    const c = call(`/support/requests/${changedMid}/launch`, 409, {}, support)
    await until(() => sentTo('/support/accesses') > listed)
    await client.query(`UPDATE dooldoo_service.support_request SET updated_at = now() - interval '1 second' WHERE id = $1`, [changedMid])
    holdC.open()
    assert.match((await c).payload.error, /ถูกเปลี่ยนสถานะ/)
    assert.deepEqual(accessOf(changedMid).map(([, x]) => x.ended), [true])
    assert.deepEqual((await audits(changedMid)).filter((x) => x.detail.recovered).map((x) => [x.action, x.detail.code, x.detail.accessesEnded]),
      [['support.launch_failed', 'STATE_CHANGED', 1]])
    await client.query(`UPDATE dooldoo_service.support_request SET status = 'failed' WHERE id = $1`, [changedMid])

    // (2) R5-01 (ข): แถวถูกเปลี่ยนระหว่างรอรหัสจาก Core (ปิดไปแล้ว หรือถูกจองรอบใหม่) = ไม่คืนลิงก์ ยุติการเข้าที่เพิ่งออก ตอบ 409
    for (const change of [`status = 'failed'`, `updated_at = now() - interval '1 second'`]) {
      const rid = await approvedRequest()
      const hold = gate()
      stub.control.holdLaunch = hold.wait
      const pending = call(`/support/requests/${rid}/launch`, 409, {}, support)
      await until(() => sentTo('/support/launches', rid) === 1)
      await client.query(`UPDATE dooldoo_service.support_request SET ${change} WHERE id = $1`, [rid])
      hold.open()
      const answer = (await pending).payload
      assert.equal(answer.launchUrl, undefined, change)
      assert.match(answer.error, /ไม่ส่งลิงก์/)
      assert.deepEqual(accessOf(rid).map(([, x]) => x.ended), [true], `${change}: การเข้าที่ออกแล้วต้องถูกยุติ`)
      const trail = await audits(rid)
      assert.equal(trail.some((x) => x.action === 'support.enter'), false)
      assert.deepEqual(trail.filter((x) => x.detail.code === 'STATE_CHANGED').map((x) => [x.action, x.detail.accessEnded]), [['support.launch_failed', true]])
    }

    // (3) R5-02: Core ออกรหัสแล้วคำตอบหาย = คง launching (ไม่คืนอนุมัติ/ไม่ปิดทันที) · พ้นเวลากู้ ยุติการเข้าแล้วปิด LINK_NOT_DELIVERED
    const lost = await approvedRequest()
    stub.control.dropLaunch = true
    const unknown = await call(`/support/requests/${lost}/launch`, 504, {}, support)
    assert.match(unknown.payload.error, /ตรวจสถานะการเข้า/)
    assert.equal(await statusOf(lost), 'launching')
    assert.deepEqual((await audits(lost)).filter((x) => x.action === 'support.launch_unknown').map((x) => x.detail.status), [504])
    assert.deepEqual(accessOf(lost).map(([, x]) => x.ended), [false])
    await call(`/support/requests/${lost}/launch`, 409, {}, support)
    assert.equal(sentTo('/support/launches', lost), 1, 'ยังไม่พ้นเวลากู้ = ไม่ขอรหัสซ้ำ')
    await client.query(`UPDATE dooldoo_service.support_request SET updated_at = now() - interval '5 minutes' WHERE id = $1`, [lost])
    const closedLost = await call(`/support/requests/${lost}/launch`, 409, {}, support)
    assert.match(closedLost.payload.error, /สร้างคำขอใหม่/)
    assert.equal(await statusOf(lost), 'failed')
    assert.deepEqual(accessOf(lost).map(([, x]) => x.ended), [true], 'การเข้าที่ออกแล้วแต่คำตอบหายต้องถูกยุติ')
    assert.deepEqual((await audits(lost)).filter((x) => x.detail.recovered).map((x) => [x.detail.code, x.detail.accessesEnded]), [['LINK_NOT_DELIVERED', 1]])
    // grant: คำตอบหายตอนสร้างคำขอ = คง launching เช่นกัน (ไม่ปิด failed ทันที)
    stub.control.dropLaunch = true
    const grantCount = (await client.query(`SELECT count(*)::int AS n FROM dooldoo_service.support_request WHERE mode = 'grant' AND status = 'launching'`)).rows[0].n
    await call('/support/requests', 504, request(granted, { scope: 'view' }), support)
    assert.equal((await client.query(`SELECT count(*)::int AS n FROM dooldoo_service.support_request WHERE mode = 'grant' AND status = 'launching'`)).rows[0].n, grantCount + 1)
    await client.query(`UPDATE dooldoo_service.support_request SET status = 'cancelled' WHERE mode = 'grant' AND status = 'launching'`)
  })

  await t.test('FIX-1224-B B-3: ผู้อนุมัติที่ผู้ขอเพิ่งสร้างบัญชี/ให้สิทธิ์อนุมัติภายใน 72 ชม. อนุมัติการเข้าฉุกเฉินไม่ได้ (ไม่ถึง Core)', async () => {
    // เจ้าของสร้างทุกบัญชี: ให้เจ้าของมีสิทธิ์ support ตรงฐานเพื่อเป็นผู้ขอ แล้วให้สิทธิ์อนุมัติแก่บัญชีใหม่ผ่าน API
    await client.query(`UPDATE dooldoo_service.staff SET permissions = '{support}' WHERE id = $1`, [ownerId])
    const fresh = await addStaff('sup-linked', [])
    await call(`/staff/${fresh.id}/permissions`, 200, { permissions: ['support_approver'] }, owner)
    const id = (await call('/support/requests', 200, request(closed, { mode: 'break_glass', scope: 'view' }), owner)).payload.request.id
    const sentBefore = stub.seen.filter((s) => s.path === '/support/approvals').length
    for (const linked of [fresh, approver]) {
      const denied = await call(`/support/requests/${id}/approve`, 403, {}, linked)
      assert.match(denied.payload.error, /72 ชั่วโมง/)
    }
    assert.equal(stub.seen.filter((s) => s.path === '/support/approvals').length, sentBefore, 'ต้องไม่ถึง Core')
    assert.equal((await client.query('SELECT status FROM dooldoo_service.support_request WHERE id = $1', [id])).rows[0].status, 'pending')
    const denied = (await client.query(`SELECT staff_id, detail->>'code' AS code FROM dooldoo_service.audit WHERE action = 'support.approve_denied' AND detail->>'request' = $1 ORDER BY id`, [id])).rows
    assert.deepEqual(denied, [{ staff_id: fresh.id, code: 'APPROVER_LINKED' }, { staff_id: approver.id, code: 'APPROVER_LINKED' }])
    await call(`/support/requests/${id}/cancel`, 200, {}, owner)
    await client.query(`UPDATE dooldoo_service.staff SET permissions = '{}' WHERE id = $1`, [ownerId])
  })

  await t.test('FIX-1224-B B-12/B-13: รายการแยก เปิดใช้อยู่/รอเปิด/หมดอายุ และ canEnd เฉพาะของตัวเอง', async () => {
    const mine = (await call('/support/requests', 200, request(granted), support)).payload.accessId as string
    const other = [...stub.accesses.entries()].find(([, a]) => a.staffId === both.id && !a.ended)?.[0]
    assert.ok(other, 'ต้องมีการเข้าช่วยเหลือของเจ้าหน้าที่อื่นจากเทสต์ฉุกเฉิน')
    stub.accesses.get(other)!.state = 'active'
    const expiredId = randomUUID()
    stub.accesses.set(expiredId, { tenantId: granted.tenantId, tenantCode: granted.tenantCode, staffId: support.id, mode: 'grant', scope: 'view', ended: false, state: 'expired' })
    const items = (await call('/support/accesses', 200, undefined, support)).payload.items as Json[]
    const byId = Object.fromEntries(items.map((item) => [item.accessId, item])) as Record<string, Json>
    assert.deepEqual([byId[mine].state, byId[mine].active, byId[mine].canEnd], ['pending_open', false, true])
    assert.deepEqual([byId[other].state, byId[other].active, byId[other].canEnd, byId[other].mine], ['active', true, false, false])
    assert.deepEqual([byId[expiredId].state, byId[expiredId].active], ['expired', false])
    stub.accesses.delete(expiredId)
  })

  await t.test('FIX-1224-B B-5: รหัสผ่านถูกเปลี่ยนระหว่างตรวจรหัสกับสร้าง session = 401 ไม่สร้าง session จากรหัสเดิม', async () => {
    const pw = password()
    const created = await call('/staff', 200, { username: 'sup-race', displayName: 'เจ้าหน้าที่ แข่งรหัส', password: pw }, owner)
    const sessions = async () => Number((await client.query('SELECT count(*) FROM dooldoo_service.session WHERE staff_id = $1', [created.payload.id])).rows[0].count)
    // ระหว่างนั้นเจ้าของรีเซ็ตรหัสผ่าน (hash เปลี่ยน) : ใช้ hash ของบัญชีอื่นแทน ไม่ต้องรู้รหัสผ่าน
    beforeWork = () => client.query(`UPDATE dooldoo_service.staff SET password_hash = (SELECT password_hash FROM dooldoo_service.staff WHERE username = 'sup-plain') WHERE id = $1`, [created.payload.id])
    await call('/login', 401, { username: 'sup-race', password: pw })
    assert.equal(beforeWork, undefined, 'ต้องจำลองการแข่งจริง')
    assert.equal(await sessions(), 0)
    const logins = await client.query(`SELECT 1 FROM dooldoo_service.audit WHERE action = 'login' AND staff_id = $1`, [created.payload.id])
    assert.equal(logins.rowCount, 0)
  })

  await t.test('FIX-1224-B B-8: เจ้าของรีเซ็ตรหัสผ่าน/ปิดบัญชี = Core ยุติการเข้าช่วยเหลือที่เปิดอยู่ของคนนั้น', async () => {
    // ใช้บัญชีใหม่ เพื่อไม่ให้ session ของบัญชีที่เทสต์อื่นใช้ถูกลบ
    const agent = await addStaff('sup-reset', ['support'])
    await call('/support/requests', 200, request(granted), agent)
    const open = () => [...stub.accesses.values()].filter((a) => a.staffId === agent.id && !a.ended).length
    assert.equal(open(), 1)
    await call(`/staff/${agent.id}/reset-password`, 200, {}, owner)
    const sent = stub.seen.filter((s) => s.path === `/support/staff/${agent.id}/access-ends`)
    assert.deepEqual(sent.map((s) => [s.staff, s.body?.reason]), [[ownerId, 'password_reset']])
    assert.equal(open(), 0)
    const audit = (await client.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = 'support.staff_end' ORDER BY id DESC LIMIT 1`)).rows[0]
    assert.deepEqual([audit.staff_id, audit.detail.staff, audit.detail.reason, audit.detail.ended], [ownerId, agent.id, 'password_reset', 1])
    // ปิดบัญชี (both ไม่ถูกใช้ในเทสต์ถัดไป): เหตุผล staff_disabled
    await call(`/staff/${both.id}/disable`, 200, {}, owner)
    assert.equal(stub.seen.filter((s) => s.path === `/support/staff/${both.id}/access-ends`).at(-1)!.body!.reason, 'staff_disabled')
    assert.equal([...stub.accesses.values()].filter((a) => a.staffId === both.id && !a.ended).length, 0)
  })

  await t.test('ไม่ได้ตั้ง DOOLDOO_CORE_APP_URL: ไม่ขอรหัสจาก Core เลย', async () => {
    delete process.env.DOOLDOO_CORE_APP_URL
    const before = stub.seen.length
    await call('/support/requests', 503, request(granted), support)
    assert.equal(stub.seen.slice(before).some((s) => s.path === '/support/launches'), false)
    process.env.DOOLDOO_CORE_APP_URL = 'http://127.0.0.1:5193'
  })
})
