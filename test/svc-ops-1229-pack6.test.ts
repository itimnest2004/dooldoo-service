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
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-OPS-1229 แพ็ก 6 ฝั่ง Service: ปิดบริษัท/เปิดคืน (สองคน) · ส่งออกข้อมูลทั้งชุด (สองคน ลิงก์ครั้งเดียว) · รายการครบกำหนดเก็บ 5 ปี
// Core จำลองแบบ mTLS · ฐาน test อยู่ใน transaction ที่ย้อนตอนจบ
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-ops-1229-pack6.ts (สัญญาเดียวกัน: POST /internal/v1/admin/tenants/:id/suspension close/reopen,
//   POST /internal/v1/admin/tenants/:id/exports, GET /internal/v1/admin/tenant-closures/due)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
const CORE_APP = 'http://127.0.0.1:3062'

async function startExitStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const state = {
    closure: null as null | { closedAt: string, retainUntil: string, due: boolean },
    due: [] as Json[],
    failExport: 0,
  }
  const issued: string[] = []
  const seen: { method: string, path: string, staff: string | undefined, body: Json }[] = []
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
      const usage = /^\/admin\/tenants\/([0-9a-f-]{36})\/usage$/.exec(path)
      if (req.method === 'GET' && usage) {
        return reply(res, 200, { members: { active: 3, suspended: 0, removed: 0 }, openSessions: 1, suspension: null, closure: state.closure })
      }
      const change = /^\/admin\/tenants\/([0-9a-f-]{36})\/suspension$/.exec(path)
      if (req.method === 'POST' && change) {
        if (body.requesterStaffId === staff) return reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
        if (body.action === 'close') {
          if (state.closure) return reply(res, 409, { error: 'บริษัทนี้ปิดอยู่แล้ว', code: 'STATE_CONFLICT' })
          const now = new Date()
          const retain = new Date(now.getTime() + 7 * 3600_000)
          retain.setUTCFullYear(retain.getUTCFullYear() + 5)
          state.closure = { closedAt: now.toISOString(), retainUntil: retain.toISOString().slice(0, 10), due: false }
        } else if (body.action === 'reopen') {
          if (!state.closure) return reply(res, 409, { error: 'บริษัทนี้ไม่ได้ปิดอยู่', code: 'STATE_CONFLICT' })
          state.closure = null
        } else return reply(res, 400, { error: 'การกระทำไม่ถูกต้อง', code: 'VALIDATION' })
        return reply(res, 200, {
          tenantId: change[1], action: body.action, serviceRequestId: body.serviceRequestId, approverStaffId: staff, requesterStaffId: body.requesterStaffId,
          sessionsRevoked: 0, supportAccessesEnded: 0, ...(state.closure ? { retainUntil: state.closure.retainUntil } : {}),
        })
      }
      const exportPath = /^\/admin\/tenants\/([0-9a-f-]{36})\/exports$/.exec(path)
      if (req.method === 'POST' && exportPath) {
        if (state.failExport > 0) { state.failExport--; return reply(res, 500, { error: 'ระบบขัดข้อง', code: 'INTERNAL' }) }
        if (body.requesterStaffId === staff) return reply(res, 403, { error: 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', code: 'SAME_PERSON' })
        const token = randomBytes(32).toString('hex')
        issued.push(token)
        return reply(res, 201, {
          tenantId: exportPath[1], serviceRequestId: body.serviceRequestId, approverStaffId: staff, requesterStaffId: body.requesterStaffId,
          exportToken: token, expiresAt: new Date(Date.now() + 86_400_000).toISOString(), maxDownloads: 3,
        })
      }
      if (req.method === 'GET' && path === '/admin/tenant-closures/due') return reply(res, 200, { today: '2031-12-30', items: state.due })
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, state, issued, seen, close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }) }
}

test('SVC-OPS-1229 แพ็ก 6 ปิดบริษัท/ส่งออกข้อมูล/ครบกำหนดเก็บ (คอนโซล) บน PostgreSQL test', async (t) => {
  const savedAppUrl = process.env.DOOLDOO_CORE_APP_URL
  process.env.DOOLDOO_CORE_APP_URL = CORE_APP
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startExitStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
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
  const setup = await call('/setup', 200, { username: 'pk6-owner', displayName: 'เจ้าของ ทดสอบปิดบริษัท', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  tokens.set(owner.token, (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'pk6-owner'`)).rows[0].id)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const admin = await addStaff('pk6-admin', ['customer_admin'])
  const approver = await addStaff('pk6-approver', ['customer_approver'])
  const both = await addStaff('pk6-both', ['customer_admin', 'customer_approver'])
  const plain = await addStaff('pk6-plain', ['support'])

  const digits = randomInt(900000, 999999)
  const tenantId = (await client.query(
    'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
    [`C${digits}`, 'บริษัท ทดสอบปิดกิจการ', `tenant${digits}`],
  )).rows[0].id as string
  const audits = async (action: string) => (await db.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = $1 ORDER BY created_at, id`, [action])).rows
  const coreCalls = (suffix: string) => stub.seen.filter((r) => r.method === 'POST' && r.path.endsWith(suffix)).length
  const reason = 'ลูกค้าแจ้งเลิกใช้บริการเป็นหนังสือ ยืนยันตัวตนผู้มีอำนาจแล้ว'

  await t.test('ปิดบริษัท: ขอ (customer_admin) → ผู้ขออนุมัติเองไม่ได้ → customer_approver อนุมัติ → Core action close · สถานะ closed · audit ทั้งสองฝั่ง', async () => {
    await call('/console/admin-requests', 403, { tenantId, action: 'close', reason }, plain)
    assert.ok((await audits('tenant.request_denied')).some((r) => r.detail.code === 'FORBIDDEN'))
    const created = (await call('/console/admin-requests', 200, { tenantId, action: 'close', reason }, both)).payload.request
    assert.deepEqual([created.kind, created.status], ['tenant_close', 'pending'])
    assert.ok((await audits('tenant.close_request')).some((r) => r.detail.request === created.id))
    await call('/console/admin-requests', 409, { tenantId, action: 'reopen', reason }, admin) // ยังไม่ได้ปิด
    const list = (await call('/console/approvals', 200, undefined, approver)).payload
    const item = list.items.find((i: Json) => i.id === created.id)
    assert.deepEqual([item.type, item.canApprove], ['tenant_close', true])
    const before = coreCalls('/suspension')
    await call(`/console/admin-requests/${created.id}/approve`, 403, {}, both)
    assert.equal(coreCalls('/suspension'), before, 'ผู้ขอเองไม่ถึง Core')
    assert.ok((await audits('tenant.approve_denied')).some((r) => r.detail.code === 'SAME_PERSON' && r.detail.request === created.id))
    const approved = (await call(`/console/admin-requests/${created.id}/approve`, 200, {}, approver)).payload
    assert.equal(approved.status, 'closed')
    const sent = stub.seen.filter((r) => r.path.endsWith('/suspension')).at(-1)!
    assert.deepEqual([sent.staff, sent.body.action, sent.body.requesterStaffId, sent.body.serviceRequestId, typeof sent.body.notAfter],
      [approver.id, 'close', both.id, created.id, 'string'])
    const done = (await audits('tenant.close')).at(-1)!
    assert.deepEqual([done.staff_id, done.detail.request, done.detail.requester], [approver.id, created.id, both.id])
    const page = (await call(`/console/companies/${tenantId}`, 200, undefined, admin)).payload
    assert.equal(page.status, 'closed')
    assert.equal(page.usage.closure.retainUntil, stub.state.closure!.retainUntil)
    assert.equal(page.can.requestSuspension, true)
    await call('/console/admin-requests', 409, { tenantId, action: 'close', reason }, admin) // ปิดอยู่แล้ว
  })

  await t.test('เปิดคืน: สองคนเหมือนกัน → Core action reopen · สถานะกลับเป็น active', async () => {
    const created = (await call('/console/admin-requests', 200, { tenantId, action: 'reopen', reason: 'ลูกค้ากลับมาใช้บริการต่อ' }, admin)).payload.request
    assert.equal(created.kind, 'tenant_reopen')
    await call(`/console/admin-requests/${created.id}/approve`, 403, {}, admin) // admin ไม่มีสิทธิ์อนุมัติ
    const approved = (await call(`/console/admin-requests/${created.id}/approve`, 200, {}, approver)).payload
    assert.equal(approved.status, 'active')
    assert.equal(stub.seen.filter((r) => r.path.endsWith('/suspension')).at(-1)!.body.action, 'reopen')
    assert.ok((await audits('tenant.reopen')).some((r) => r.detail.request === created.id && r.staff_id === approver.id))
    assert.equal((await call(`/console/companies/${tenantId}`, 200, undefined, admin)).payload.status, 'active')
  })

  let exportToken = ''
  await t.test('ส่งออกทั้งชุด: ขอ → ผู้ขอเองอนุมัติไม่ได้ (403 ไม่ถึง Core) → ผู้อนุมัติคนละคนได้ลิงก์ครั้งเดียว #export-download= · audit ไม่มีรหัส', async () => {
    await call('/exit/export-requests', 403, { tenantId, reason }, plain)
    await call('/exit/export-requests', 403, { tenantId, reason }, approver) // ผู้อนุมัติอย่างเดียวขอไม่ได้
    assert.equal((await audits('tenant.export_request_denied')).filter((r) => r.detail.code === 'FORBIDDEN').length, 2)
    await call('/exit/export-requests', 400, { tenantId }, admin)
    await call('/exit/export-requests', 400, { tenantId, reason, link: 'x' }, admin)
    const created = (await call('/exit/export-requests', 200, { tenantId, reason }, both)).payload.request
    assert.deepEqual([created.kind, created.status], ['tenant_export', 'pending'])
    await call('/exit/export-requests', 409, { tenantId, reason }, admin) // ค้างได้บริษัทละหนึ่ง
    // คำขอส่งออกค้างไม่ขวางคำขอปิด (นับแยก) และหน้าบริษัทแสดงแยกกัน
    const close = (await call('/console/admin-requests', 200, { tenantId, action: 'close', reason }, admin)).payload.request
    const page = (await call(`/console/companies/${tenantId}`, 200, undefined, admin)).payload
    assert.equal(page.openExportRequest.id, created.id)
    assert.equal(page.openAdminRequest.id, close.id)
    await call(`/console/admin-requests/${close.id}/cancel`, 200, {}, admin)

    const list = (await call('/console/approvals', 200, undefined, approver)).payload
    assert.deepEqual(list.items.filter((i: Json) => i.id === created.id).map((i: Json) => [i.type, i.canApprove]), [['tenant_export', true]])
    const before = coreCalls('/exports')
    await call(`/console/admin-requests/${created.id}/approve`, 403, {}, both)
    assert.equal(coreCalls('/exports'), before, 'ผู้ขอเองไม่ถึง Core')
    assert.ok((await audits('tenant.export_approve_denied')).some((r) => r.detail.code === 'SAME_PERSON'))
    const approved = (await call(`/console/admin-requests/${created.id}/approve`, 200, {}, approver)).payload
    exportToken = stub.issued.at(-1)!
    assert.equal(approved.link, `${CORE_APP}/#export-download=${exportToken}`)
    assert.equal(approved.maxDownloads, 3)
    assert.ok(approved.expiresAt)
    const sent = stub.seen.filter((r) => r.path.endsWith('/exports')).at(-1)!
    assert.deepEqual([sent.staff, sent.body.requesterStaffId, sent.body.serviceRequestId, typeof sent.body.notAfter, sent.body.reason],
      [approver.id, both.id, created.id, 'string', reason])
    const { rows: [row] } = await db.query('SELECT status, approver_id, core_request_id FROM dooldoo_service.admin_request WHERE id = $1', [created.id])
    assert.deepEqual([row.status, row.approver_id, row.core_request_id], ['approved', approver.id, approved.requestId])
    const granted = (await audits('tenant.export')).at(-1)!
    assert.deepEqual([granted.staff_id, granted.detail.request, granted.detail.requester, granted.detail.requestId], [approver.id, created.id, both.id, approved.requestId])
    await call(`/console/admin-requests/${created.id}/approve`, 409, {}, approver) // อนุมัติซ้ำไม่ได้
    assert.equal((await call(`/console/companies/${tenantId}`, 200, undefined, admin)).payload.openExportRequest, null)
  })

  await t.test('ส่งออก: Core ล้มระหว่างอนุมัติ = ไม่สำเร็จ ไม่มีลิงก์ · ยกเลิก/ไม่อนุมัติ มีบันทึก', async () => {
    const created = (await call('/exit/export-requests', 200, { tenantId, reason }, admin)).payload.request
    stub.state.failExport = 1
    const failed = await call(`/console/admin-requests/${created.id}/approve`, 502, {}, approver)
    assert.equal(failed.payload.link, undefined)
    const { rows: [row] } = await db.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [created.id])
    assert.deepEqual([row.status, row.failure_code], ['failed', 'UNKNOWN_RESULT'])
    assert.ok((await audits('tenant.export_failed')).some((r) => r.detail.request === created.id))
    const cancelled = (await call('/exit/export-requests', 200, { tenantId, reason }, admin)).payload.request
    await call(`/console/admin-requests/${cancelled.id}/cancel`, 200, {}, admin)
    assert.ok((await audits('tenant.export_cancel')).some((r) => r.detail.request === cancelled.id))
    const rejected = (await call('/exit/export-requests', 200, { tenantId, reason }, admin)).payload.request
    await call(`/console/admin-requests/${rejected.id}/reject`, 200, { reason: 'ยังยืนยันผู้มีอำนาจไม่ได้' }, approver)
    assert.ok((await audits('tenant.export_reject')).some((r) => r.detail.request === rejected.id))
    // ค้าง approving เกินเวลา settle = ปิดเป็นไม่สำเร็จ ไม่ใช้การตรวจผลของการระงับบริษัท
    const stuck = (await call('/exit/export-requests', 200, { tenantId, reason }, admin)).payload.request
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = 'x', updated_at = now() - interval '6 minutes' WHERE id = $1`,
      [stuck.id, approver.id])
    const mark = stub.seen.length
    await call('/console/approvals', 200, undefined, approver)
    assert.deepEqual((await db.query('SELECT status, failure_code FROM dooldoo_service.admin_request WHERE id = $1', [stuck.id])).rows[0], { status: 'failed', failure_code: 'UNKNOWN_RESULT' })
    assert.ok(!stub.seen.slice(mark).some((r) => r.path.includes('tenant-suspension-requests')))
  })

  await t.test('ครบกำหนดเก็บ: รายการ + checklist อ้าง runbook ไม่มีปุ่ม/เส้นทางลบ · อยู่ใน "สิ่งที่ต้องทำ" · สิทธิ์', async () => {
    const empty = (await call('/exit/due', 200, undefined, approver)).payload
    assert.deepEqual(empty.items, [])
    assert.equal((await call('/console/overview', 200, undefined, approver)).payload.todo.some((i: Json) => i.key === 'retention_due'), false)
    stub.state.due = [
      { tenantId, tenantCode: `C${digits}`, companyName: 'บริษัท ทดสอบปิดกิจการ', closedAt: '2026-12-29T03:00:00.000Z', retainUntil: '2031-12-29', members: 3 },
      { tenantId: 'not-a-uuid', tenantCode: 'X', companyName: 'ข้อมูลเสีย', closedAt: null, retainUntil: '2031-12-29', members: 1 },
    ]
    const due = (await call('/exit/due', 200, undefined, approver)).payload
    assert.equal(due.today, '2031-12-30')
    assert.deepEqual(due.items.map((i: Json) => [i.tenantId, i.retainUntil, i.members]), [[tenantId, '2031-12-29', 3]], 'กรองรายการที่ไม่ถูกต้องออก')
    assert.equal(due.checklist.length, 5)
    assert.ok(due.checklist.every((step: string) => /[ก-๙]/.test(step)))
    assert.ok(due.checklist.findIndex((s: string) => s.includes('ข้อมูลส่วนบุคคล')) < due.checklist.findIndex((s: string) => s.includes('ลบสคีมา')), 'ลบข้อมูลส่วนบุคคลก่อนลบบริษัท')
    assert.match(due.runbook, /runbook\.md/)
    const todo = (await call('/console/overview', 200, undefined, approver)).payload.todo.find((i: Json) => i.key === 'retention_due')
    assert.deepEqual([todo.count, todo.href], [1, '#/exit'])
    assert.equal((await call('/exit/due', 200, undefined, admin)).payload.items.length, 1)
    await call('/exit/due', 403, undefined, plain)
    assert.equal((await call('/console/overview', 200, undefined, plain)).payload.todo.some((i: Json) => i.key === 'retention_due'), false)
    // ไม่มีเส้นทางลบบริษัทในคอนโซล
    for (const path of ['/exit/delete', `/exit/tenants/${tenantId}/delete`, '/exit/due']) {
      const res = await fetch(`${origin}/api${path}`, { method: 'POST', headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf, 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' }, body: '{}' })
      assert.equal(res.status, 404, path)
    }
    const { readFile } = await import('node:fs/promises')
    const ui = await readFile(new URL('../ui/src/exit.tsx', import.meta.url), 'utf8')
    assert.equal(/<button[^>]*>[^<]*(?:ลบ|delete)/i.test(ui), false, 'หน้าครบกำหนดไม่มีปุ่มลบ')
  })

  await t.test('ไม่มีรหัสลิงก์ส่งออกใน audit ตาราง Service และ log · ป้ายภาษาไทยครบ', async () => {
    assert.ok(exportToken && stub.issued.length >= 1)
    const { rows: auditRows } = await db.query(`SELECT action, detail::text AS detail FROM dooldoo_service.audit`)
    const { rows: requestRows } = await db.query(`SELECT row_to_json(r)::text AS row FROM dooldoo_service.admin_request r`)
    const everything = [...auditRows.map((r) => r.detail), ...requestRows.map((r) => r.row), ...logLines].join('\n')
    for (const token of stub.issued) assert.equal(everything.includes(token), false, 'พบรหัสลิงก์')
    assert.equal(everything.includes('export-download='), false)
    const { actionLabels } = await import('../src/audit-labels.ts')
    for (const action of new Set(auditRows.map((r) => r.action).filter((a: string) => /^tenant\.(close|reopen|export)/.test(a)))) {
      assert.match(actionLabels[action] ?? '', /[ก-๙]/, `ไม่มีป้าย ${action}`)
    }
  })
})
