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

// SVC-OPS-1229 แพ็ก 2 ฝั่ง Service: ลิงก์ตั้งรหัสผ่านใหม่ของผู้ใช้ลูกค้า (Core จำลองแบบ mTLS ฐาน test อยู่ใน transaction ที่ย้อนตอนจบ)
// ทางตรง customer_admin · เป้าหมายเป็น Super User = คำขอ admin_request ที่ customer_approver คนละคนอนุมัติ
// ลิงก์แสดงครั้งเดียวในคำตอบ ไม่อยู่ใน audit/ตาราง/log ของ Service · audit มีเลขอ้างอิงของ Core
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-ops-1229-pack2.ts (สัญญาเดียวกัน: POST /internal/v1/admin/users/:id/password-reset-links)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
const CORE_APP = 'http://127.0.0.1:3062'

async function startResetStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const users = new Map<string, { superOf: { tenantId: string, tenantCode: string, companyName: string }[] }>()
  const issued: string[] = []
  const seen: { method: string, path: string, staff: string | undefined, body: Json }[] = []
  const control = { failNext: 0 }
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
      const detail = /^\/admin\/users\/([0-9a-f-]{36})$/.exec(path)
      if (req.method === 'GET' && detail) {
        const user = users.get(detail[1])
        if (!user) return reply(res, 404, { error: 'ไม่พบผู้ใช้', code: 'NOT_FOUND' })
        return reply(res, 200, {
          user: { userId: detail[1], username: 'PR2USER', displayName: 'ผู้ใช้ ทดสอบ', createdAt: new Date().toISOString() }, status: 'active',
          lock: { locked: false, failures: 0, until: null, limit: 5 }, sessions: { open: 1, lastSeenAt: null }, events: [],
          memberships: user.superOf.map((m) => ({ ...m, status: 'active', tenantSuspended: false, isSuperUser: true })),
          resetLink: { pending: issued.length > 0, channel: 'provider', expiresAt: new Date(Date.now() + 86_400_000).toISOString() },
        })
      }
      const reset = /^\/admin\/users\/([0-9a-f-]{36})\/password-reset-links$/.exec(path)
      if (req.method === 'POST' && reset) {
        if (control.failNext > 0) { control.failNext--; return reply(res, 500, { error: 'ระบบขัดข้อง', code: 'INTERNAL' }) }
        const user = users.get(reset[1])
        if (!user) return reply(res, 404, { error: 'ไม่พบผู้ใช้', code: 'NOT_FOUND' })
        const twoPerson = typeof body.requesterStaffId === 'string'
        if (user.superOf.length && !twoPerson) return reply(res, 403, { error: 'ผู้ใช้นี้เป็น Super User ต้องมีผู้อนุมัติคนที่สอง', code: 'APPROVAL_REQUIRED' })
        if (twoPerson && body.requesterStaffId === staff) return reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
        const token = randomBytes(32).toString('hex')
        issued.push(token)
        return reply(res, 200, {
          userId: reset[1], resetToken: token, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), replacedLiveLink: issued.length > 1,
          superUser: user.superOf.length > 0, requesterStaffId: twoPerson ? body.requesterStaffId : staff, approverStaffId: twoPerson ? staff : null,
          serviceRequestId: body.serviceRequestId ?? null,
        })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, users, issued, seen, control, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

test('SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ (คอนโซล) บน PostgreSQL test', async (t) => {
  const savedAppUrl = process.env.DOOLDOO_CORE_APP_URL
  process.env.DOOLDOO_CORE_APP_URL = CORE_APP
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startResetStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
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
  const setup = await call('/setup', 200, { username: 'pr2-owner', displayName: 'เจ้าของ ทดสอบลิงก์', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  tokens.set(owner.token, (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'pr2-owner'`)).rows[0].id)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const admin = await addStaff('pr2-admin', ['customer_admin'])
  const approver = await addStaff('pr2-approver', ['customer_approver'])
  const both = await addStaff('pr2-both', ['customer_admin', 'customer_approver'])
  const plain = await addStaff('pr2-plain', ['support'])

  const member = randomUUID()
  const superUser = randomUUID()
  const tenant = { tenantId: randomUUID(), tenantCode: 'S900111', companyName: 'บริษัท ทดสอบลิงก์' }
  stub.users.set(member, { superOf: [] })
  stub.users.set(superUser, { superOf: [tenant] })
  const resetCalls = () => stub.seen.filter((r) => r.path.endsWith('/password-reset-links')).length
  const audits = async (action: string) => (await db.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = $1 ORDER BY created_at, id`, [action])).rows
  const reason = { reason: 'ลูกค้าโทรแจ้งลืมรหัสผ่าน ยืนยันตัวตนด้วยเลขผู้เสียภาษีและผู้ติดต่อแล้ว' }

  await t.test('ทางตรง: customer_admin ได้ลิงก์ครั้งเดียว · audit มีเลขอ้างอิง ไม่มีลิงก์/รหัส · หน้าผู้ใช้บอกว่ามีลิงก์ค้าง', async () => {
    const { payload } = await call(`/console/users/${member}/password-reset-link`, 200, reason, admin)
    const token = stub.issued.at(-1)!
    assert.equal(payload.link, `${CORE_APP}/#reset-password=${token}`)
    assert.match(payload.requestId, /^[0-9a-f-]{36}$/)
    assert.ok(payload.expiresAt)
    const [row] = await audits('user.password_reset_link')
    assert.equal(row.staff_id, admin.id)
    assert.equal(row.detail.requestId, payload.requestId)
    assert.equal(row.detail.user, member)
    assert.equal(row.detail.twoPerson, false)
    assert.equal(stub.seen.at(-1)!.body.reason, reason.reason)
    assert.deepEqual(Object.keys(stub.seen.at(-1)!.body), ['reason'])
    const page = (await call(`/console/users/${member}`, 200, undefined, admin)).payload
    assert.equal(page.resetLink.pending, true)
    assert.equal(page.can.resetLink, true)
    assert.equal(JSON.stringify(page).includes(token), false)
  })

  await t.test('ไม่มีสิทธิ์ (support/ผู้อนุมัติอย่างเดียว) 403 + บันทึก ไม่ถึง Core · ไม่ตั้งที่อยู่ Core = 503 ไม่ขอรหัส', async () => {
    const before = resetCalls()
    await call(`/console/users/${member}/password-reset-link`, 403, reason, plain)
    await call(`/console/users/${member}/password-reset-link`, 403, reason, approver)
    assert.equal((await audits('user.password_reset_link_denied')).filter((r) => r.detail.code === 'FORBIDDEN').length, 2)
    await call(`/console/users/${member}/password-reset-link`, 400, {}, admin)
    await call(`/console/users/${member}/password-reset-link`, 400, { ...reason, link: 'x' }, admin)
    delete process.env.DOOLDOO_CORE_APP_URL
    await call(`/console/users/${member}/password-reset-link`, 503, reason, admin)
    process.env.DOOLDOO_CORE_APP_URL = CORE_APP
    assert.equal(resetCalls(), before, 'ไม่เรียก Core')
  })

  let requestId = ''
  await t.test('เป้าหมายเป็น Super User: ทางตรงถูก Core ปฏิเสธ · ขออนุมัติ → ผู้ขออนุมัติเองไม่ได้ (403) → customer_approver คนละคนได้ลิงก์', async () => {
    const direct = await call(`/console/users/${superUser}/password-reset-link`, 403, reason, admin)
    assert.match(direct.payload.error, /Super User/)
    assert.ok((await audits('user.password_reset_link_denied')).some((r) => r.detail.code === 'APPROVAL_REQUIRED'))
    await call(`/console/users/${member}/password-reset-request`, 409, reason, admin) // ไม่ใช่ Super User ไม่ต้องขออนุมัติ
    const created = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, both)).payload.request
    requestId = created.id
    assert.deepEqual([created.kind, created.user_id, created.tenant_id, created.status], ['user_password_reset', superUser, tenant.tenantId, 'pending'])
    await call(`/console/users/${superUser}/password-reset-request`, 409, reason, admin) // คำขอค้างได้ผู้ใช้ละหนึ่ง
    // คำขอระงับบริษัทเดียวกันยังสร้างได้ (คำขอค้างนับแยกชนิด)
    await db.query(`INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status)
      VALUES ('tenant_suspend', $1, $2, $3, 'ทดสอบนับแยก', $4, 'x', 'pending')`, [tenant.tenantId, tenant.tenantCode, tenant.companyName, admin.id])
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'cancelled' WHERE kind = 'tenant_suspend' AND tenant_id = $1`, [tenant.tenantId])
    const list = (await call('/console/approvals', 200, undefined, approver)).payload
    const item = list.items.find((i: Json) => i.id === requestId)
    assert.deepEqual([item.type, item.userId, item.canApprove], ['user_password_reset', superUser, true])
    assert.match(item.userLabel, /PR2USER/)
    const before = resetCalls()
    await call(`/console/admin-requests/${requestId}/approve`, 403, {}, both) // ผู้ขอเอง
    assert.equal(resetCalls(), before)
    assert.ok((await audits('user.password_reset_approve_denied')).some((r) => r.detail.code === 'SAME_PERSON'))
    const approved = (await call(`/console/admin-requests/${requestId}/approve`, 200, {}, approver)).payload
    const token = stub.issued.at(-1)!
    assert.equal(approved.link, `${CORE_APP}/#reset-password=${token}`)
    const sent = stub.seen.at(-1)!
    assert.equal(sent.staff, approver.id)
    assert.deepEqual([sent.body.requesterStaffId, sent.body.serviceRequestId, typeof sent.body.notAfter], [both.id, requestId, 'string'])
    const { rows: [row] } = await db.query('SELECT status, approver_id, core_request_id FROM dooldoo_service.admin_request WHERE id = $1', [requestId])
    assert.deepEqual([row.status, row.approver_id, row.core_request_id], ['approved', approver.id, approved.requestId])
    const granted = (await audits('user.password_reset_link')).at(-1)!
    assert.equal(granted.staff_id, approver.id)
    assert.deepEqual([granted.detail.twoPerson, granted.detail.request, granted.detail.requester, granted.detail.requestId], [true, requestId, both.id, approved.requestId])
    assert.ok((await audits('user.password_reset_request')).some((r) => r.detail.request === requestId && r.detail.user === superUser))
    await call(`/console/admin-requests/${requestId}/approve`, 409, {}, approver) // อนุมัติซ้ำไม่ได้
  })

  await t.test('Core ล้มระหว่างอนุมัติ = ปิดคำขอเป็นไม่สำเร็จ ไม่มีลิงก์ · ยกเลิก/ปฏิเสธ/หมดอายุ/ค้าง มีบันทึกชนิดผู้ใช้', async () => {
    const created = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    stub.control.failNext = 1
    const failed = await call(`/console/admin-requests/${created.id}/approve`, 502, {}, approver)
    assert.equal(failed.payload.link, undefined)
    const { rows: [row] } = await db.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [created.id])
    assert.deepEqual([row.status, row.failure_code], ['failed', 'UNKNOWN_RESULT'])
    assert.ok((await audits('user.password_reset_failed')).some((r) => r.detail.request === created.id && r.detail.code === 'UNKNOWN_RESULT'))

    const cancelled = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    await call(`/console/admin-requests/${cancelled.id}/cancel`, 200, {}, admin)
    assert.ok((await audits('user.password_reset_cancel')).some((r) => r.detail.request === cancelled.id))
    const rejected = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    await call(`/console/admin-requests/${rejected.id}/reject`, 200, { reason: 'ยืนยันตัวตนไม่พอ' }, approver)
    assert.ok((await audits('user.password_reset_reject')).some((r) => r.detail.request === rejected.id))

    const stale = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    await db.query(`UPDATE dooldoo_service.admin_request SET created_at = now() - interval '73 hours' WHERE id = $1`, [stale.id])
    await call('/console/approvals', 200, undefined, approver)
    assert.equal((await db.query('SELECT status FROM dooldoo_service.admin_request WHERE id = $1', [stale.id])).rows[0].status, 'expired')
    assert.ok((await audits('user.password_reset_expired')).some((r) => r.detail.request === stale.id && r.detail.user === superUser))

    const stuck = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = 'x', updated_at = now() - interval '6 minutes' WHERE id = $1`,
      [stuck.id, approver.id])
    const before = stub.seen.length
    await call('/console/approvals', 200, undefined, approver)
    assert.deepEqual((await db.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [stuck.id])).rows[0], { status: 'failed', failure_code: 'UNKNOWN_RESULT' })
    assert.ok(!stub.seen.slice(before).some((r) => r.path.includes('tenant-suspension')), 'ไม่ตรวจผลคำขอลิงก์ด้วยเส้นทางระงับบริษัท')

    // FIX-SEC2 L-1 คำขอลิงก์ที่ยังไม่ข้ามเส้น settle (verifying ใหม่ ๆ) ไม่ถูกหยิบไปตรวจผลแบบการระงับบริษัท
    const fresh = (await call(`/console/users/${superUser}/password-reset-request`, 200, reason, admin)).payload.request
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', approver_id = $2, approver_name = 'x', updated_at = now() WHERE id = $1`,
      [fresh.id, approver.id])
    const mark = stub.seen.length
    await call('/console/approvals', 200, undefined, approver)
    assert.ok(!stub.seen.slice(mark).some((r) => r.path.includes('tenant-suspension')), 'sweep ไม่แตะคำขอชนิด user_password_reset')
    assert.deepEqual((await db.query('SELECT status, last_checked_at FROM dooldoo_service.admin_request WHERE id = $1', [fresh.id])).rows[0],
      { status: 'verifying', last_checked_at: null })
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'UNKNOWN_RESULT', decided_at = now() WHERE id = $1`, [fresh.id])
  })

  await t.test('ไม่มีลิงก์/รหัสใน audit ตาราง Service และ log · ป้ายภาษาไทยครบ', async () => {
    assert.ok(stub.issued.length >= 2)
    const { rows: auditRows } = await db.query(`SELECT action, detail::text AS detail FROM dooldoo_service.audit`)
    const { rows: requestRows } = await db.query(`SELECT row_to_json(r)::text AS row FROM dooldoo_service.admin_request r`)
    const everything = [...auditRows.map((r) => r.detail), ...requestRows.map((r) => r.row), ...logLines].join('\n')
    for (const token of stub.issued) assert.equal(everything.includes(token), false, 'พบรหัสลิงก์')
    assert.equal(everything.includes('reset-password='), false)
    const { actionLabels } = await import('../src/audit-labels.ts')
    for (const action of new Set(auditRows.map((r) => r.action).filter((a: string) => a.startsWith('user.password_reset')))) {
      assert.match(actionLabels[action] ?? '', /[ก-๙]/, `ไม่มีป้าย ${action}`)
    }
  })
})
