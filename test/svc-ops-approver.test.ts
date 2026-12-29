import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import test from 'node:test'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-OPS-APPROVER ฝั่ง Service: ปิด/เปิดคืนผู้อนุมัติผ่านสองคน · ทะเบียน (ผู้อนุมัติใหม่ การผูกบัญชี รหัสผ่านที่ลืม) เป็นของทีมปฏิบัติการ
// Core จำลองแบบ mTLS (สัญญาเดียวกับ Core test/full/menus/svc-ops-approver.ts) ฐาน test อยู่ใน transaction ที่ย้อนตอนจบ
// ตรวจ: คอนโซลลงทะเบียน/เลือกบัญชีไม่ได้ (H-1) · เปิดคืนได้เฉพาะแถวที่ Core บอกว่าเปิดคืนได้ · สิทธิ์ผู้ขอ (เปิดคืน = เจ้าของ, ปิด = เจ้าของ/customer_admin)
// ผู้อนุมัติ ≠ ผู้ขอ ≠ บุคคลเป้าหมาย · คำตอบ Core ต้องผูกกับคำขอ · ผลไม่ทราบ = failed UNKNOWN_RESULT · บัญชีเจ้าหน้าที่ที่ผูกถูกปิด = เตือน (L-2)
// ลิงก์ตั้งรหัสผ่านของบัญชีผู้อนุมัติถูกปฏิเสธทุกทาง · ไม่มีรหัสลิงก์ใน audit/ตาราง/log

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
const CORE_APP = 'http://127.0.0.1:3062'

type StubApprover = { username: string, displayName: string, status: 'active' | 'inactive' | 'disabled', linkedStaffId: string | null, canEnable: boolean }

async function startStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const users = new Map<string, { username: string, displayName: string }>()
  const approvers = new Map<string, StubApprover>()
  const issued: string[] = []
  const seen: { method: string, path: string, staff: string | undefined, body: Json }[] = []
  const control = { failNext: 0, untieNext: 0, codeNext: '' }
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
      const path = new URL(req.url ?? '/', 'https://core.test').pathname.replace('/internal/v1', '')
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) as Json : {}
      seen.push({ method: req.method ?? '', path, staff, body })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      if (req.method === 'GET' && path === '/admin/approvers') {
        return reply(res, 200, {
          items: [...approvers].map(([userId, a]) => ({ userId, ...a, scriptAccount: false, suspended: false, openSessions: a.status === 'active' ? 1 : 0, lastChange: null })),
          scriptOnlyApprovers: 0,
        })
      }
      const detail = /^\/admin\/users\/([0-9a-f-]{36})$/.exec(path)
      if (req.method === 'GET' && detail) {
        const user = users.get(detail[1])
        if (!user) return reply(res, 404, { error: 'ไม่พบผู้ใช้', code: 'NOT_FOUND' })
        return reply(res, 200, {
          user: { userId: detail[1], username: user.username, displayName: user.displayName, createdAt: new Date().toISOString() }, status: 'active',
          lock: { locked: false, failures: 0, until: null, limit: 5 }, sessions: { open: 0, lastSeenAt: null }, events: [],
          memberships: [{ tenantId: randomUUID(), tenantCode: 'APV', companyName: 'บริษัท ทดสอบ', isSuperUser: true, status: 'active' }],
          approverAccount: approvers.has(detail[1]), resetLink: { pending: false, channel: null, expiresAt: null },
        })
      }
      const twoPerson = () => {
        if (typeof body.requesterStaffId !== 'string' || typeof body.serviceRequestId !== 'string' || typeof body.notAfter !== 'string') {
          reply(res, 400, { error: 'ข้อมูลไม่ครบ', code: 'BAD_REQUEST' })
          return false
        }
        if (body.requesterStaffId === staff) {
          reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
          return false
        }
        if (Object.keys(body).some((key) => !['reason', 'requesterStaffId', 'serviceRequestId', 'notAfter'].includes(key))) {
          reply(res, 400, { error: 'มีข้อมูลที่ไม่อนุญาต', code: 'BAD_REQUEST' })
          return false
        }
        return true
      }
      const tie = (userId: string) => control.untieNext > 0 && control.untieNext--
        ? { userId, requesterStaffId: body.requesterStaffId, approverStaffId: staff, serviceRequestId: randomUUID() }
        : { userId, requesterStaffId: body.requesterStaffId, approverStaffId: staff, serviceRequestId: body.serviceRequestId }
      // Core จริง: provision_approver_enable ปฏิเสธเมื่อไม่มีแถว/แถวไม่เคยถูกคอนโซลปิด (NOT_REGISTERED) และไม่แตะ core_user_id/service_staff_id
      const on = /^\/admin\/approvers\/([0-9a-f-]{36})\/activation$/.exec(path)
      if (req.method === 'POST' && on) {
        if (control.failNext > 0) { control.failNext--; return reply(res, 500, { error: 'ระบบขัดข้อง', code: 'INTERNAL' }) }
        if (!twoPerson()) return
        if (control.codeNext) { const code = control.codeNext; control.codeNext = ''; return reply(res, 409, { error: 'สถานะไม่พร้อม', code }) }
        const current = approvers.get(on[1])
        if (!current || !current.canEnable) return reply(res, 409, { error: 'ไม่อยู่ในทะเบียน', code: 'NOT_REGISTERED' })
        if (current.linkedStaffId === staff || current.linkedStaffId === body.requesterStaffId) return reply(res, 403, { error: 'บุคคลเป้าหมายอนุมัติเองไม่ได้', code: 'SAME_PERSON' })
        if (current.status !== 'inactive') return reply(res, 409, { error: 'สถานะเปลี่ยนไปแล้ว', code: 'STATE_CONFLICT' })
        current.status = 'active'
        current.canEnable = false
        return reply(res, 200, { ...tie(on[1]), status: 'active', sessionsRevoked: 2 })
      }
      const off = /^\/admin\/approvers\/([0-9a-f-]{36})\/deactivation$/.exec(path)
      if (req.method === 'POST' && off) {
        if (!twoPerson()) return
        const current = approvers.get(off[1])
        if (!current) return reply(res, 409, { error: 'ไม่อยู่ในทะเบียน', code: 'NOT_REGISTERED' })
        if (current.status !== 'active') return reply(res, 409, { error: 'สถานะเปลี่ยนไปแล้ว', code: 'STATE_CONFLICT' })
        if (current.linkedStaffId === staff) return reply(res, 403, { error: 'บุคคลเป้าหมายอนุมัติเองไม่ได้', code: 'SAME_PERSON' })
        current.status = 'inactive'
        current.canEnable = true
        return reply(res, 200, { ...tie(off[1]), status: 'inactive', sessionsRevoked: 1 })
      }
      const reset = /^\/admin\/users\/([0-9a-f-]{36})\/password-reset-links$/.exec(path)
      if (req.method === 'POST' && reset) {
        // Core จริง: บัญชีที่อยู่ในทะเบียนบุคคล (ทุกสถานะ) ออกลิงก์ไม่ได้ทั้งทางตรงและสองคน
        if (approvers.has(reset[1])) return reply(res, 403, { error: 'บัญชีผู้อนุมัติ ให้แจ้งทีมปฏิบัติการ', code: 'APPROVER_ACCOUNT' })
        if (typeof body.requesterStaffId === 'string' && !twoPerson()) return
        const token = randomBytes(32).toString('hex')
        issued.push(token)
        return reply(res, 200, {
          userId: reset[1], resetToken: token, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), replacedLiveLink: false, superUser: false,
          requesterStaffId: body.requesterStaffId ?? staff, approverStaffId: body.requesterStaffId ? staff : null, serviceRequestId: body.serviceRequestId ?? null,
        })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, users, approvers, issued, seen, control, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

test('SVC-OPS-APPROVER ปิด/เปิดคืนผู้อนุมัติผ่านสองคน (คอนโซล) บน PostgreSQL test', async (t) => {
  const savedAppUrl = process.env.DOOLDOO_CORE_APP_URL
  process.env.DOOLDOO_CORE_APP_URL = CORE_APP
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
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
  const originalLog = console.log
  const originalError = console.error
  console.log = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')) }
  console.error = (...args: unknown[]) => { logLines.push(args.map(String).join(' ')) }
  t.after(() => { console.log = originalLog; console.error = originalError })
  app = createService(db, { origin, setupToken, core }).listen(port, '127.0.0.1')
  await once(app, 'listening')

  async function call(path: string, status: number, body?: Json, session?: Session) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) })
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
  const setup = await call('/setup', 200, { username: 'apv-owner', displayName: 'เจ้าของ ทดสอบผู้อนุมัติ', password: password(), token: setupToken })
  const owner = { ...sessionOf(setup.res, setup.payload.csrf), id: '' }
  owner.id = (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'apv-owner'`)).rows[0].id
  tokens.set(owner.token, owner.id)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const admin = await addStaff('apv-admin', ['customer_admin'])
  const approver = await addStaff('apv-approver', ['customer_approver'])
  const plain = await addStaff('apv-plain', ['support'])
  // ผู้อนุมัติหลักเป็นบัญชีเก่า (ไม่มีบันทึกว่าเจ้าของสร้าง/ให้สิทธิ์ใน 72 ชม.) สร้างตรงในฐานด้วยรหัสผ่านสุ่มชุดเดียวกับบัญชีต้นแบบ
  async function addOldStaff(username: string, permissions: string[]) {
    const pw = password()
    const template = await call('/staff', 200, { username: `${username}-tpl`, displayName: 'ต้นแบบ', password: pw }, owner)
    const { rows: [row] } = await db.query<{ id: string }>(
      `INSERT INTO dooldoo_service.staff (username, display_name, password_hash, role, permissions)
       SELECT $2, $3, password_hash, 'staff', $4 FROM dooldoo_service.staff WHERE id = $1 RETURNING id`, [template.payload.id, username, `เจ้าหน้าที่ ${username}`, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, row.id)
    return { ...session, id: row.id }
  }
  const second = await addOldStaff('apv-approver2', ['customer_approver'])

  const alice = randomUUID() // ผู้อนุมัติที่ทีมปฏิบัติการผูกกับบัญชีเจ้าหน้าที่ apv-approver
  const bob = randomUUID() // แถวที่ทีมปฏิบัติการทำไว้แต่ยังไม่เคยเป็นผู้อนุมัติจากคอนโซล (เปิดคืนไม่ได้)
  const carol = randomUUID() // ผู้อนุมัติที่บัญชีเจ้าหน้าที่ที่ผูกถูกปิดใน Service แล้ว
  const dave = randomUUID() // ผู้ใช้ทั่วไป ไม่อยู่ในทะเบียน
  const gone = await addStaff('apv-gone', ['support'])
  await db.query('UPDATE dooldoo_service.staff SET disabled_at = now() WHERE id = $1', [gone.id])
  stub.users.set(alice, { username: 'APVALICE', displayName: 'อลิส ผู้อนุมัติ' })
  stub.users.set(bob, { username: 'APVBOB', displayName: 'บ๊อบ ผู้อนุมัติ' })
  stub.users.set(carol, { username: 'APVCAROL', displayName: 'แคโรล ผู้อนุมัติ' })
  stub.users.set(dave, { username: 'APVDAVE', displayName: 'เดฟ ผู้ใช้' })
  stub.approvers.set(alice, { ...stub.users.get(alice)!, status: 'active', linkedStaffId: approver.id, canEnable: false })
  stub.approvers.set(bob, { ...stub.users.get(bob)!, status: 'inactive', linkedStaffId: null, canEnable: false })
  stub.approvers.set(carol, { ...stub.users.get(carol)!, status: 'active', linkedStaffId: gone.id, canEnable: false })
  const coreWrites = () => stub.seen.filter((r) => r.method === 'POST' && r.path.startsWith('/admin/approvers')).length
  const audits = async (action: string) => (await db.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = $1 ORDER BY created_at, id`, [action])).rows
  const reason = 'รับตำแหน่งผู้อนุมัติคืนหลังกลับจากลาตามคำสั่งผู้บริหาร'
  const requestRow = async (id: string) => (await db.query('SELECT status, failure_code, approver_id, core_request_id, tenant_id FROM dooldoo_service.admin_request WHERE id = $1', [id])).rows[0]
  const request = async (action: string, userId: string, who: Session, why = reason) =>
    (await call('/console/approvers/requests', 200, { action, userId, reason: why }, who)).payload.request as Json
  const disableBySecond = async (userId: string) => {
    const created = await request('disable', userId, admin, 'ย้ายไปฝ่ายอื่น')
    assert.equal((await call(`/console/admin-requests/${created.id}/approve`, 200, {}, second)).payload.status, 'inactive')
  }

  await t.test('หน้าผู้อนุมัติ: สิทธิ์ดู/ขอ · ไม่มีรายชื่อบัญชีให้เลือกผูก · บัญชีเจ้าหน้าที่ที่ผูกถูกปิด = เตือน (L-2)', async () => {
    await call('/console/approvers', 403, undefined, plain)
    const page = (await call('/console/approvers', 200, undefined, owner)).payload
    assert.deepEqual(page.can, { enable: true, disable: true, approve: false })
    assert.equal(page.staff, undefined, 'ไม่มีรายชื่อเจ้าหน้าที่ให้เลือกผูก')
    const byUser = new Map<string, Json>(page.items.map((i: Json) => [i.userId, i]))
    assert.deepEqual([byUser.get(carol)!.linkedStaffDisabled, byUser.get(alice)!.linkedStaffDisabled, byUser.get(bob)!.linkedStaffDisabled], [true, false, false])
    assert.match(byUser.get(carol)!.linkedStaffName, /apv-gone/)
    assert.deepEqual([byUser.get(alice)!.canEnable, byUser.get(bob)!.canEnable], [false, false])
    assert.deepEqual((await call('/console/approvers', 200, undefined, admin)).payload.can, { enable: false, disable: true, approve: false })
    assert.deepEqual((await call('/console/approvers', 200, undefined, approver)).payload.can, { enable: false, disable: false, approve: true })
  })

  await t.test('H-1 คอนโซลลงทะเบียน/เลือกบัญชีไม่ได้: ทุกทางถูกปฏิเสธก่อนถึง Core', async () => {
    const before = coreWrites()
    await call('/console/approvers/requests', 400, { action: 'register', userId: dave, reason }, owner) // ไม่มีการลงทะเบียนแล้ว
    await call('/console/approvers/requests', 400, { action: 'register', userId: dave, staffId: approver.id, reason }, owner)
    await call('/console/approvers/requests', 400, { action: 'enable', userId: alice, staffId: approver.id, reason }, owner) // เลือกบัญชีเจ้าหน้าที่ไม่ได้
    await call('/console/approvers/requests', 400, { action: 'disable', userId: alice, staffId: approver.id, reason }, owner)
    await call('/console/approvers/requests', 400, { action: 'enable', userId: alice, reason, token: 'x' }, owner)
    await call('/console/approvers/requests', 400, { action: 'grant', userId: alice, reason }, owner)
    await call('/console/approvers/requests', 400, { action: 'enable', userId: alice }, owner)
    const notListed = await call('/console/approvers/requests', 409, { action: 'enable', userId: dave, reason }, owner) // ไม่อยู่ในทะเบียน
    assert.match(notListed.payload.error, /ทีมปฏิบัติการ/)
    await call('/console/approvers/requests', 409, { action: 'disable', userId: dave, reason }, owner)
    const never = await call('/console/approvers/requests', 409, { action: 'enable', userId: bob, reason }, owner) // แถวของทีมปฏิบัติการที่คอนโซลไม่เคยปิด
    assert.match(never.payload.error, /ทีมปฏิบัติการ/)
    await call('/console/approvers/requests', 409, { action: 'enable', userId: alice, reason }, owner) // ใช้งานอยู่แล้ว
    await call('/console/approvers/requests', 409, { action: 'disable', userId: bob, reason }, owner) // ไม่ได้ใช้งาน
    await call('/console/approvers/requests', 403, { action: 'enable', userId: alice, reason }, admin) // เปิดคืน = เฉพาะเจ้าของ
    assert.ok((await audits('approver.enable_request_denied')).some((r) => r.staff_id === admin.id && r.detail.code === 'FORBIDDEN'))
    await call('/console/approvers/requests', 403, { action: 'disable', userId: alice, reason }, plain)
    assert.equal(coreWrites(), before, 'ไม่ถึง Core')
    assert.equal((await db.query(`SELECT 1 FROM dooldoo_service.admin_request WHERE kind LIKE 'approver_%'`)).rowCount, 0)
    // เส้นทางลงทะเบียนเดิมของ Core ไม่มีใน client แล้ว
    assert.equal(typeof (core.client as any).adminApproverRegister, 'undefined')
  })

  await t.test('ปิดผู้อนุมัติ: customer_admin ขอ · บุคคลเป้าหมาย (ผูกอยู่) อนุมัติแล้ว Core ปฏิเสธ · คนอื่นอนุมัติได้ · คำขอค้างได้หนึ่ง', async () => {
    const created = await request('disable', alice, admin, 'ย้ายไปฝ่ายอื่น')
    assert.deepEqual([created.kind, created.user_id, created.tenant_id, created.status], ['approver_disable', alice, null, 'pending'])
    assert.equal('link_staff_id' in created, false)
    await call('/console/approvers/requests', 409, { action: 'disable', userId: alice, reason }, owner) // บัญชีละหนึ่งคำขอค้าง
    await call(`/console/admin-requests/${created.id}/approve`, 403, {}, approver) // Core: บุคคลเป้าหมาย
    const row = await requestRow(created.id)
    assert.deepEqual([row.status, row.failure_code], ['failed', 'SAME_PERSON'])
    const again = await request('disable', alice, admin, 'ย้ายไปฝ่ายอื่น')
    const approved = (await call(`/console/admin-requests/${again.id}/approve`, 200, {}, second)).payload
    assert.equal(approved.status, 'inactive')
    assert.equal(stub.approvers.get(alice)!.status, 'inactive')
    const sent = stub.seen.at(-1)!
    assert.equal(sent.path, `/admin/approvers/${alice}/deactivation`)
    assert.deepEqual(Object.keys(sent.body).sort(), ['notAfter', 'reason', 'requesterStaffId', 'serviceRequestId'])
    const [done] = await audits('approver.disable')
    assert.deepEqual([done.staff_id, done.detail.user, done.detail.requester, done.detail.sessionsRevoked], [second.id, alice, admin.id, 1])
    const page = (await call('/console/approvers', 200, undefined, owner)).payload
    assert.equal(page.items.find((i: Json) => i.userId === alice).canEnable, true)
    assert.equal((await call(`/console/users/${alice}`, 200, undefined, admin)).payload.approverAccount, true, 'ยังเป็นบัญชีในทะเบียน (ลิงก์ตั้งรหัสผ่านยังถูกปฏิเสธ)')
  })

  let enableId = ''
  await t.test('เปิดคืน: เจ้าของขอ · ผู้ขอ/บุคคลเป้าหมายอนุมัติไม่ได้ · ผู้อนุมัติคนอื่นได้ · ส่งเฉพาะคำขอ ไม่ส่งบัญชีให้ผูก · audit ครบ', async () => {
    const created = await request('enable', alice, owner)
    enableId = created.id
    assert.deepEqual([created.kind, created.user_id, created.tenant_id, created.status], ['approver_enable', alice, null, 'pending'])
    const item = (await call('/console/approvals', 200, undefined, second)).payload.items.find((i: Json) => i.id === enableId)
    assert.deepEqual([item.type, item.userId, item.canApprove], ['approver_enable', alice, true])
    assert.match(item.userLabel, /APVALICE/)
    const before = coreWrites()
    await call(`/console/admin-requests/${enableId}/approve`, 403, {}, owner) // ผู้ขอ (ไม่มีสิทธิ์อนุมัติด้วย)
    await call(`/console/admin-requests/${enableId}/approve`, 403, {}, admin) // ไม่มีสิทธิ์อนุมัติ
    assert.equal(coreWrites(), before, 'ไม่ถึง Core')
    // บุคคลเป้าหมาย (apv-approver) เจ้าของเพิ่งสร้างบัญชีให้: Service กันด้วยกฎ 72 ชม. ก่อนถึง Core (Core กัน SAME_PERSON ซ้ำอีกชั้น ดูการปิดด้านบน)
    await call(`/console/admin-requests/${enableId}/approve`, 403, {}, approver)
    assert.ok((await audits('approver.enable_approve_denied')).some((r) => r.staff_id === approver.id && r.detail.code === 'APPROVER_LINKED'))
    assert.equal((await requestRow(enableId)).status, 'pending')
    assert.equal(coreWrites(), before, 'ไม่ถึง Core')
    const next = { id: enableId }
    const approved = (await call(`/console/admin-requests/${next.id}/approve`, 200, {}, second)).payload
    assert.equal(approved.status, 'active')
    const sent = stub.seen.at(-1)!
    assert.deepEqual([sent.method, sent.path, sent.staff], ['POST', `/admin/approvers/${alice}/activation`, second.id])
    assert.deepEqual([sent.body.requesterStaffId, sent.body.serviceRequestId, typeof sent.body.notAfter, 'staffId' in sent.body, 'userId' in sent.body],
      [owner.id, next.id, 'string', false, false])
    const row = await requestRow(next.id)
    assert.deepEqual([row.status, row.approver_id, row.core_request_id], ['approved', second.id, approved.requestId])
    const [done] = await audits('approver.enable')
    assert.equal(done.staff_id, second.id)
    assert.deepEqual([done.detail.user, done.detail.request, done.detail.requester, done.detail.sessionsRevoked], [alice, next.id, owner.id, 2])
    assert.ok((await audits('approver.enable_request')).some((r) => r.detail.request === next.id))
    await call(`/console/admin-requests/${next.id}/approve`, 409, {}, second) // อนุมัติซ้ำไม่ได้
    assert.equal(stub.approvers.get(alice)!.linkedStaffId, approver.id, 'การผูกบัญชีไม่เปลี่ยน')
    await call('/console/approvers/requests', 409, { action: 'enable', userId: alice, reason }, owner) // เป็นอยู่แล้ว
    const history = (await call('/console/approvals', 200, undefined, second)).payload.history.find((h: Json) => h.id === next.id)
    assert.match(history.tenant_name, /APVALICE/) // ประวัติแสดงชื่อบัญชีแทนชื่อบริษัท
  })

  await t.test('Core ล้ม = UNKNOWN_RESULT · ไม่ผูกกับคำขอ = BAD_RESPONSE · Core ปฏิเสธ (M-1) = รหัสของ Core · ค้างเกินเวลา · ปฏิเสธ/ยกเลิก/หมดอายุ', async () => {
    await disableBySecond(alice)
    const one = await request('enable', alice, owner)
    stub.control.failNext = 1
    await call(`/console/admin-requests/${one.id}/approve`, 502, {}, second)
    assert.deepEqual([(await requestRow(one.id)).status, (await requestRow(one.id)).failure_code], ['failed', 'UNKNOWN_RESULT'])
    assert.ok((await audits('approver.enable_failed')).some((r) => r.detail.request === one.id && r.detail.code === 'UNKNOWN_RESULT'))

    for (const code of ['RESET_PENDING', 'RESET_RECENT']) {
      const blocked = await request('enable', alice, owner)
      stub.control.codeNext = code
      await call(`/console/admin-requests/${blocked.id}/approve`, 409, {}, second)
      assert.deepEqual([(await requestRow(blocked.id)).status, (await requestRow(blocked.id)).failure_code], ['failed', code])
    }

    const two = await request('enable', alice, owner)
    stub.control.untieNext = 1
    await call(`/console/admin-requests/${two.id}/approve`, 502, {}, second)
    assert.equal((await requestRow(two.id)).failure_code, 'BAD_RESPONSE')
    Object.assign(stub.approvers.get(alice)!, { status: 'inactive', canEnable: true }) // จำลองว่า Core ไม่ได้บันทึก (สถานะจริงดูจากรายชื่อ Core)

    const stuck = await request('enable', alice, owner)
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = 'x', updated_at = now() - interval '6 minutes' WHERE id = $1`,
      [stuck.id, second.id])
    await call('/console/approvals', 200, undefined, second)
    assert.deepEqual([(await requestRow(stuck.id)).status, (await requestRow(stuck.id)).failure_code], ['failed', 'UNKNOWN_RESULT'])
    assert.ok(!stub.seen.some((r) => r.path.includes('tenant-suspension')), 'ไม่ตรวจผลด้วยเส้นทางระงับบริษัท')

    const rejected = await request('enable', alice, owner)
    await call(`/console/admin-requests/${rejected.id}/reject`, 200, { reason: 'ยังไม่ผ่านการอบรม' }, second)
    assert.ok((await audits('approver.enable_reject')).some((r) => r.detail.request === rejected.id && r.detail.user === alice))
    const cancelled = await request('enable', alice, owner)
    await call(`/console/admin-requests/${cancelled.id}/cancel`, 200, {}, owner)
    assert.ok((await audits('approver.enable_cancel')).some((r) => r.detail.request === cancelled.id))
    const stale = await request('enable', alice, owner)
    await db.query(`UPDATE dooldoo_service.admin_request SET created_at = now() - interval '73 hours' WHERE id = $1`, [stale.id])
    await call('/console/approvals', 200, undefined, second)
    assert.equal((await requestRow(stale.id)).status, 'expired')
    assert.ok((await audits('approver.enable_expired')).some((r) => r.detail.request === stale.id))
  })

  await t.test('ลิงก์ตั้งรหัสผ่านของบัญชีผู้อนุมัติถูกปฏิเสธทุกทาง (ทางตรง Core 403 · คำขอสองคน 409 ไม่สร้างคำขอ) · ผู้ใช้ทั่วไปยังออกได้', async () => {
    const issuedBefore = stub.issued.length
    for (const userId of [alice, bob]) { // ใช้งานอยู่ และไม่ได้ใช้งาน
      assert.equal((await call(`/console/users/${userId}`, 200, undefined, admin)).payload.approverAccount, true)
      const direct = await call(`/console/users/${userId}/password-reset-link`, 403, { reason }, admin)
      assert.match(direct.payload.error, /[ก-๙]/)
      assert.ok((await audits('user.password_reset_link_denied')).some((r) => r.detail.user === userId && r.detail.code === 'APPROVER_ACCOUNT'))
      const twoPerson = await call(`/console/users/${userId}/password-reset-request`, 409, { reason }, admin)
      assert.match(twoPerson.payload.error, /ทีมปฏิบัติการ/)
    }
    assert.equal((await db.query(`SELECT 1 FROM dooldoo_service.admin_request WHERE kind = 'user_password_reset' AND user_id = ANY($1::uuid[])`, [[alice, bob]])).rowCount, 0)
    assert.equal(stub.issued.length, issuedBefore, 'ไม่มีลิงก์ออก')
    assert.equal((await call(`/console/users/${dave}`, 200, undefined, admin)).payload.approverAccount, false)
    const ok = (await call(`/console/users/${dave}/password-reset-link`, 200, { reason }, admin)).payload
    assert.equal(ok.link, `${CORE_APP}/#reset-password=${stub.issued.at(-1)}`)
  })

  await t.test('สคีมา: ไม่มีชนิดลงทะเบียน/คอลัมน์ผูกบัญชี · คำขอลิงก์ต้องมีบริษัท · คำขอผู้อนุมัติต้องไม่มีบริษัท', async () => {
    const { rows: columns } = await db.query(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'dooldoo_service' AND table_name = 'admin_request'`)
    assert.equal(columns.some((c) => c.column_name === 'link_staff_id'), false)
    const rejects = async (sql: string, params: unknown[]) => {
      await client.query('SAVEPOINT schema_probe')
      await assert.rejects(client.query(sql, params), (err: any) => err.code === '23514')
      await client.query('ROLLBACK TO SAVEPOINT schema_probe')
    }
    const insert = `INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status, user_id, user_label)
      VALUES ($1, $2, $3, $4, 'ทดสอบสคีมา', $5, 'ผู้ขอ', 'pending', $6, 'บัญชี')`
    await rejects(insert, ['approver_register', null, null, null, owner.id, dave])
    await rejects(insert, ['user_password_reset', null, null, null, owner.id, dave])
    await rejects(insert, ['approver_enable', randomUUID(), 'APV', 'บริษัท', owner.id, dave])
    await rejects(insert, ['approver_disable', null, null, null, owner.id, null])
  })

  await t.test('ไม่มีรหัสลิงก์ใน audit ตาราง Service และ log · ป้ายภาษาไทยครบ', async () => {
    assert.ok(stub.issued.length >= 1)
    const { rows: auditRows } = await db.query(`SELECT action, detail::text AS detail FROM dooldoo_service.audit`)
    const { rows: requestRows } = await db.query(`SELECT row_to_json(r)::text AS row FROM dooldoo_service.admin_request r`)
    const everything = [...auditRows.map((r) => r.detail), ...requestRows.map((r) => r.row), ...logLines].join('\n')
    for (const token of stub.issued) assert.equal(everything.includes(token), false, 'พบรหัสลิงก์')
    assert.equal(everything.includes('reset-password='), false)
    const { actionLabels } = await import('../src/audit-labels.ts')
    for (const action of new Set(auditRows.map((r) => r.action).filter((a: string) => a.startsWith('approver.') || a.startsWith('user.password_reset')))) {
      assert.match(actionLabels[action] ?? '', /[ก-๙]/, `ไม่มีป้าย ${action}`)
    }
    assert.equal(Object.keys(actionLabels).some((a) => a.startsWith('approver.register')), false)
  })
})
