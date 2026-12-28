// SVC-OPS-1229 แพ็ก 1 ฝั่ง Service: สร้างร่างแล้วส่งให้ผู้อนุมัติในหน้าอนุมัติของ Core · เชิญ Super User คนแรกที่ยังไม่มีบัญชี
// ลิงก์เชิญแสดงครั้งเดียวในคำตอบของการส่ง ไม่เก็บในร่าง/audit/log · Service ไม่มีปุ่ม/เส้นทางอนุมัติ
// ใช้ Core จำลอง (test/helpers/core-stub.ts) บน mTLS จริง ฐาน test อยู่ใน transaction ที่ย้อนตอนจบ
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { createService } from '../src/server.ts'
import { approverPortal, firstSuperUserOf } from '../src/provisioning.ts'
import { testPki } from './helpers/certs.ts'
import { startCoreStub } from './helpers/core-stub.ts'

type Session = { cookie: string, csrf: string }
type Json = Record<string, any>

const CORE_APP = 'http://127.0.0.1:3061'

test('SVC-OPS-1229 แพ็ก 1: ตัวตรวจชื่อผู้ใช้ลูกค้าและที่อยู่หน้าอนุมัติ (ไม่ใช้ฐาน)', () => {
  assert.deepEqual(firstSuperUserOf({ username: ' cust.a01 ', displayName: 'คุณลูกค้า' }), { username: 'cust.a01', displayName: 'คุณลูกค้า' })
  for (const bad of [null, 'x', { username: '' , displayName: 'ก' }, { username: '-x', displayName: 'ก' }, { username: 'a'.repeat(33), displayName: 'ก' },
    { username: 'ok', displayName: '' }, { username: 'ok', displayName: 'a\u0007' }, { username: 'ok', displayName: 'ก', userId: randomUUID() }]) {
    assert.throws(() => firstSuperUserOf(bad), /[ก-๙]/)
  }
  assert.equal(approverPortal({ DOOLDOO_CORE_APP_URL: CORE_APP }).url, `${CORE_APP}/#approver`)
  const missing = approverPortal({})
  assert.equal(missing.url, null)
  assert.match(missing.problem!, /DOOLDOO_CORE_APP_URL/)
  assert.equal(approverPortal({ DOOLDOO_CORE_APP_URL: CORE_APP }).steps.length, 4)
})

test('SVC-OPS-1229 แพ็ก 1: ร่างส่งให้ผู้อนุมัติ · เชิญ Super User คนแรก · ลิงก์ครั้งเดียว · ออกลิงก์ใหม่ผ่านการอนุมัติ', async (t) => {
  const savedAppUrl = process.env.DOOLDOO_CORE_APP_URL
  process.env.DOOLDOO_CORE_APP_URL = CORE_APP
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  let ownerToken = ''
  const stub = await startCoreStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => token === ownerToken)
  const servers: Server[] = []
  t.after(async () => {
    try {
      for (const server of servers) if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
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
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address() as AddressInfo
  await new Promise<void>((resolve) => probe.close(() => resolve()))
  const origin = `http://127.0.0.1:${port}`
  const consoleLines: string[] = []
  const env = { [coreEnvNames.url]: stub.url, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca }
  const core = coreFromEnv(env, (entry) => consoleLines.push(JSON.stringify(entry)))
  const setupToken = randomBytes(32).toString('hex')
  const server = createService(db, { origin, setupToken, core }).listen(port, '127.0.0.1')
  servers.push(server)
  await once(server, 'listening')

  const api = async (path: string, status: number, body?: unknown, session?: Session) => {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) })
    const payload = await res.json() as Json
    assert.equal(res.status, status, JSON.stringify(payload))
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const setup = await api('/setup', 200, { username: 'p1229-owner', displayName: 'เจ้าของทดสอบแพ็ก 1', password: randomBytes(18).toString('hex'), token: setupToken })
  const cookie = setup.res.headers.get('set-cookie')!.split(';')[0]
  ownerToken = cookie.split('=')[1]
  const owner: Session = { cookie, csrf: setup.payload.csrf }
  const submit = (id: string, status = 200) => api(`/provision/drafts/${id}/submit`, status, { confirm: true, reason: 'ผู้อนุมัติอนุมัติแล้ว ส่งไป Core' }, owner)
  const inviteBody = (extra: Json = {}) => ({
    operation: 'create_tenant', companyName: `บริษัทลูกค้าใหม่ ${randomUUID().slice(0, 6)}`, vatRate: '7', taxId: '0105551234567',
    firstSuperUser: { username: `cust${randomUUID().slice(0, 6)}`, displayName: 'คุณลูกค้า ใหม่' }, confirmationRef: randomUUID(),
    reason: 'ลูกค้าใหม่ยังไม่มีบัญชี เปิดบริษัทตามใบสมัคร', ...extra,
  })
  const tokens: string[] = []
  const links: string[] = []

  let inviteDraft: Json = {}
  let tenantId = ''

  await t.test('สร้างร่างแบบเชิญ = ส่งให้ผู้อนุมัติใน Core ทันทีด้วยคีย์/ร่างเดียวกับที่จะส่งงาน · เลือกได้อย่างเดียว', async () => {
    await api('/provision/drafts', 400, inviteBody({ initialSuperUserId: randomUUID() }), owner)
    await api('/provision/drafts', 400, inviteBody({ firstSuperUser: { username: 'มีไทย', displayName: 'ก' } }), owner)
    const created = (await api('/provision/drafts', 200, inviteBody(), owner)).payload
    inviteDraft = created
    assert.deepEqual(created.approvalRequest, { sent: true, message: 'ส่งให้ผู้อนุมัติแล้ว รอผู้อนุมัติตัดสินในหน้าอนุมัติของ Core' })
    assert.equal(created.summary.initialSuperUserId, undefined)
    assert.match(created.summary.firstSuperUser.username, /^cust/)
    const sent = stub.seen.filter((r) => r.path === '/internal/v1/approval-requests').at(-1)!
    assert.equal(sent.headers['idempotency-key'], created.idempotencyKey)
    assert.equal(sent.headers['x-service-session'], ownerToken)
    const stored = (await db.query('SELECT payload FROM dooldoo_service.provision_draft WHERE id = $1', [created.id])).rows[0].payload
    assert.deepEqual(sent.body, { target: 'create', request: stored })
    assert.deepEqual(Object.keys(stored).sort(), ['approvalId', 'companyName', 'confirmationRef', 'firstSuperUser', 'reason', 'taxId', 'vatRate'])
    const detail = (await api(`/provision/drafts/${created.id}`, 200, undefined, owner)).payload
    assert.equal(detail.handoff, null, 'ร่างแบบเชิญไม่มีข้อมูลสำหรับสคริปต์ (อนุมัติที่หน้าอนุมัติเท่านั้น)')
    assert.equal(detail.approverPortal.url, `${CORE_APP}/#approver`)
    assert.ok(detail.approverPortal.steps.some((step: string) => /ไม่ใช่ผู้สร้างร่าง/.test(step)))
    assert.deepEqual(detail.timeline.map((e: Json) => [e.action, e.outcome]), [['draft_created', 'drafted'], ['approval_requested', 'sent']])
    // ส่งให้ผู้อนุมัติอีกครั้ง = Core คืนสถานะเดิม
    const again = (await api(`/provision/drafts/${created.id}/request-approval`, 200, {}, owner)).payload
    assert.equal(again.approvalRequest.sent, true)
  })

  await t.test('Service ไม่มีทางอนุมัติ · ส่งงานก่อนอนุมัติ = รออนุมัติ (APPROVAL_REQUIRED)', async () => {
    for (const path of [`/provision/drafts/${inviteDraft.id}/approve`, `/provision/drafts/${inviteDraft.id}/decision`, '/provision/approvals', '/approver/login']) {
      await api(path, 404, { approvalId: inviteDraft.approvalId, decision: 'approved' }, owner)
    }
    assert.ok(!stub.seen.some((r) => /approve|decision/.test(r.path) && r.method === 'POST' && !r.path.endsWith('/approval-requests')))
    const early = (await submit(inviteDraft.id)).payload
    assert.deepEqual([early.ok, early.draft.status, early.draft.lastErrorCode, early.invitation], [false, 'drafted', 'APPROVAL_REQUIRED', undefined])
  })

  await t.test('หลังอนุมัติใน Core: ส่งงาน → บริษัทใหม่ + ลิงก์เชิญครั้งเดียว (ไม่เก็บใน Service) · ไม่ตั้งที่อยู่ Core = ไม่ส่ง', async () => {
    stub.approve(inviteDraft.approvalId, 'approver-registered', 'service-owner')
    assert.equal((await api(`/provision/drafts/${inviteDraft.id}/check`, 200, {}, owner)).payload.draft.status, 'approved')
    delete process.env.DOOLDOO_CORE_APP_URL
    const before = stub.seen.length
    await submit(inviteDraft.id, 503)
    assert.equal(stub.seen.length, before, 'ไม่ขอรหัสเชิญจาก Core ถ้าสร้างลิงก์ไม่ได้')
    process.env.DOOLDOO_CORE_APP_URL = CORE_APP
    const done = (await submit(inviteDraft.id)).payload
    assert.equal(done.ok, true, done.message)
    assert.equal(done.draft.status, 'executed')
    const token = stub.issuedInvites.at(-1)!
    tokens.push(token)
    links.push(done.invitation.link)
    assert.equal(done.invitation.link, `${CORE_APP}/#invite=${token}`)
    assert.match(done.invitation.username, /^cust/)
    assert.ok(done.invitation.expiresAt)
    tenantId = done.draft.tenantId
    assert.equal(done.draft.result.initialSuperUserId, undefined) // Core ส่ง null (ไม่มีผู้ใช้เดิม) ผลที่เก็บไม่มีค่านี้
    assert.match(done.draft.result.firstSuperUserUsername, /^cust/)
    assert.equal(done.draft.payload, undefined)
  })

  await t.test('ออกลิงก์เชิญใหม่ = ร่างใหม่ที่ต้องอนุมัติใน Core ก่อน · ได้ลิงก์ใหม่ครั้งเดียว', async () => {
    await api('/provision/drafts', 400, { operation: 'reissue_super_user_invite', tenantId: 'x', confirmationRef: randomUUID(), reason: 'ลิงก์หาย' }, owner)
    const draft = (await api('/provision/drafts', 200, { operation: 'reissue_super_user_invite', tenantId, confirmationRef: randomUUID(), reason: 'ลูกค้าแจ้งลิงก์หาย' }, owner)).payload
    assert.equal(draft.operation, 'reissue_super_user_invite')
    assert.equal(draft.approvalRequest.sent, true)
    const sent = stub.seen.filter((r) => r.path === '/internal/v1/approval-requests').at(-1)!
    assert.deepEqual((sent.body as Json).target, 'invite-reissue')
    assert.equal((sent.body as Json).tenantId, tenantId)
    const early = (await submit(draft.id)).payload
    assert.equal(early.draft.lastErrorCode, 'APPROVAL_REQUIRED')
    stub.approve(draft.approvalId, 'approver-registered', 'service-owner')
    const done = (await submit(draft.id)).payload
    assert.equal(done.ok, true, done.message)
    const token = stub.issuedInvites.at(-1)!
    assert.notEqual(token, tokens[0])
    tokens.push(token)
    links.push(done.invitation.link)
    assert.equal(done.invitation.link, `${CORE_APP}/#invite=${token}`)
    const posted = stub.seen.filter((r) => r.path === `/internal/v1/tenants/${tenantId}/first-super-user-invitations`)
    assert.equal(posted.length, 2)
    assert.equal(posted[1].headers['idempotency-key'], draft.idempotencyKey)
  })

  await t.test('ทางบัญชีเดิม (userId) ยังใช้ได้ และยังมีข้อมูลสำหรับสคริปต์สำรอง', async () => {
    const draft = (await api('/provision/drafts', 200, {
      operation: 'create_tenant', companyName: 'บริษัทลูกค้าที่มีบัญชี', vatRate: '7', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ลูกค้ามีบัญชีแล้ว',
    }, owner)).payload
    assert.equal(draft.approvalRequest.sent, true)
    const detail = (await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload
    assert.ok(detail.handoff, 'มีข้อมูลสำหรับสคริปต์สำรอง')
    assert.equal(detail.approverPortal.url, `${CORE_APP}/#approver`)
    stub.approve(draft.approvalId, 'approver-registered', 'service-owner')
    const done = (await submit(draft.id)).payload
    assert.equal(done.ok, true)
    assert.equal(done.invitation, undefined)
  })

  await t.test('รหัส/ลิงก์เชิญไม่อยู่ในฐานของ Service หรือ log', async () => {
    const tables = ['provision_draft', 'provision_audit', 'audit']
    for (const table of tables) {
      const { rows } = await db.query(`SELECT row_to_json(t)::text AS line FROM dooldoo_service.${table} t`)
      const text = rows.map((r: Json) => r.line).join('\n')
      for (const secret of [...tokens, ...links, '#invite=']) assert.ok(!text.includes(secret), `${table} ต้องไม่มีรหัสเชิญ`)
    }
    const logged = consoleLines.join('\n')
    assert.ok(consoleLines.length > 0)
    for (const secret of [...tokens, ownerToken, 'invite=']) assert.ok(!logged.includes(secret), 'log ต้องไม่มีค่าลับ')
    assert.ok(consoleLines.some((line) => line.includes('approval-requests.create')))
  })
})
