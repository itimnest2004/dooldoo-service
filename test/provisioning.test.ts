import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import { coreEnvNames, coreFromEnv, notConnectedMessage } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { createService } from '../src/server.ts'
import { expireDrafts, expiredMessage, sweepExpiredDrafts, systemActorName } from '../src/provisioning.ts'
import { testPki } from './helpers/certs.ts'
import { startCoreStub } from './helpers/core-stub.ts'

type Session = { cookie: string, csrf: string }
type Json = Record<string, any>

test('Phase 2: จัดการบริษัทและ Super User ผ่าน Core (RBAC-10) บน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  let ownerToken = ''
  let employeeToken = ''
  const stub = await startCoreStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => token === ownerToken || (!!employeeToken && token === employeeToken))
  const servers: Server[] = []
  t.after(async () => {
    try {
      for (const server of servers) if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
      await client.query('ROLLBACK')
    } finally {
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

  async function freePort() {
    const probe = createServer().listen(0, '127.0.0.1')
    await once(probe, 'listening')
    const { port } = probe.address() as AddressInfo
    await new Promise<void>((resolve) => probe.close(() => resolve()))
    return port
  }
  async function start(core?: ReturnType<typeof coreFromEnv>, setupToken?: string) {
    const port = await freePort()
    const origin = `http://127.0.0.1:${port}`
    const server = createService(db, { origin, setupToken, core }).listen(port, '127.0.0.1')
    servers.push(server)
    await once(server, 'listening')
    return origin
  }

  const env = { [coreEnvNames.url]: stub.url, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca }
  const consoleLines: string[] = []
  const quiet = coreFromEnv(env, (entry) => consoleLines.push(JSON.stringify(entry)))
  assert.ok(quiet.client)
  const setupToken = randomBytes(32).toString('hex')
  const disabledOrigin = await start(undefined, setupToken)
  const origin = await start(quiet)

  function caller(base: string) {
    return async function call(path: string, status: number, body?: unknown, session?: Session, extra: Record<string, string> = {}) {
      const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
      if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: base, 'X-Service-Request': '1' })
      const res = await fetch(base + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
      const payload = await res.json() as Json
      assert.equal(res.status, status, JSON.stringify(payload))
      if (status >= 400) assert.match(payload.error, /[ก-๙]/)
      return { res, payload }
    }
  }
  const asDisabled = caller(disabledOrigin)
  const api = caller(origin)

  const ownerPassword = randomBytes(18).toString('hex')
  const setup = await asDisabled('/setup', 200, { username: 'prov-owner', displayName: 'เจ้าของทดสอบ Phase 2', password: ownerPassword, token: setupToken })
  const cookie = setup.res.headers.get('set-cookie')!.split(';')[0]
  ownerToken = cookie.split('=')[1]
  const owner: Session = { cookie, csrf: setup.payload.csrf }
  const ownerOnDisabled = owner
  const staffPassword = randomBytes(18).toString('hex')
  await asDisabled('/staff', 200, { username: 'prov-staff', displayName: 'เจ้าหน้าที่ทดสอบ', password: staffPassword }, owner)
  const login = await asDisabled('/login', 200, { username: 'prov-staff', password: staffPassword })
  const employee: Session = { cookie: login.res.headers.get('set-cookie')!.split(';')[0], csrf: login.payload.csrf }

  // RBAC-19 ไม่มีบริษัทโหมด legacy แล้ว: บริษัท ก เป็น RBAC มี Super User หนึ่งคน (เดิมเป็นบริษัท legacy สำหรับ cutover)
  const companyA = stub.addTenant('บริษัท ก ทดสอบ', 'rbac', 1)
  const rbacTenant = stub.addTenant('บริษัท RBAC ทดสอบ', 'rbac', 2)
  rbacTenant.rbacRevision = 4
  // RBAC-404 เป้าหมายต้องเป็นสมาชิกของบริษัทตามรายชื่อจาก Core: เพิ่มสมาชิกใน stub ให้ (ถอน = เป็น Super User อยู่แล้ว)
  const addMember = (tenantId: string, over: Json = {}) => {
    const userId: string = over.userId ?? randomUUID()
    const list = stub.members.get(tenantId) ?? { rbacMode: stub.tenants.get(tenantId)?.rbacMode ?? 'rbac', items: [] }
    list.items.push({ displayName: `สมาชิก ${userId.slice(0, 4)}`, status: 'active', isSuperUser: false, roles: [], ...over, userId })
    stub.members.set(tenantId, list)
    return userId
  }
  const draftBody = (extra: Json = {}) => {
    const body: Json = {
      operation: 'assign_super_user', tenantId: companyA.tenantId, expectedRbacRevision: 0,
      confirmationRef: randomUUID(), reason: 'ทดสอบแต่งตั้ง Super User บริษัทสังเคราะห์', ...extra,
    }
    if (body.userId === undefined) body.userId = addMember(body.tenantId, { isSuperUser: body.operation === 'revoke_super_user' })
    return body
  }
  const submit = (id: string, status = 200) => api(`/provision/drafts/${id}/submit`, status, { confirm: true, reason: 'ตรวจแล้ว ส่งไป Core' }, owner)
  const approve = (draft: Json) => stub.approve(draft.approvalId, 'approver-registered', 'service-owner')

  await t.test('ไม่ตั้ง env → "ยังไม่ได้เชื่อมต่อ Core" ปิดการใช้งานและไม่เรียก Core', async () => {
    const before = stub.seen.length
    const status = (await asDisabled('/provision/status', 200, undefined, ownerOnDisabled)).payload
    assert.equal(status.enabled, false)
    assert.equal(status.message, notConnectedMessage)
    assert.deepEqual(status.missing, Object.values(coreEnvNames))
    assert.equal((await asDisabled('/provision/tenants', 503, undefined, ownerOnDisabled)).payload.error, notConnectedMessage)
    await asDisabled('/provision/tenants/' + companyA.tenantId, 503, undefined, ownerOnDisabled)
    await asDisabled('/provision/drafts', 200, undefined, ownerOnDisabled)
    await asDisabled('/provision/drafts', 503, { operation: 'create_tenant', companyName: 'X', vatRate: '7', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ทดสอบ' }, ownerOnDisabled)
    assert.equal(stub.seen.length, before)
    assert.equal((await api('/provision/status', 200, undefined, owner)).payload.enabled, true)
  })

  await t.test('เฉพาะเจ้าของ ต้องมี session และ CSRF', async () => {
    await api('/provision/status', 401)
    await api('/provision/tenants', 403, undefined, employee)
    await api('/provision/drafts', 403, draftBody(), employee)
    await api('/provision/drafts', 403, draftBody(), owner, { 'X-CSRF-Token': '' })
    await api('/provision/drafts', 403, draftBody(), owner, { Origin: 'https://example.invalid' })
  })

  await t.test('RBAC-204 รายชื่อผู้ใช้ในบริษัท: owner และ staff อ่านได้ ผ่าน allowlist ไม่มีทางเขียน', async () => {
    const superId = randomUUID()
    stub.members.set(rbacTenant.tenantId, {
      rbacMode: 'rbac',
      items: [
        { userId: superId, displayName: 'คุณผู้ดูแล', status: 'active', isSuperUser: true, username: 'login-leak', email: 'leak@example.invalid', roles: [{ roleId: randomUUID(), name: 'Super User', system: true }] },
        { userId: randomUUID(), displayName: 'คุณพนักงาน', status: 'active', isSuperUser: false, roles: [], overrides: [{ scope: 'group:sales' }] },
      ],
    })
    stub.members.set(companyA.tenantId, { rbacMode: 'rbac', items: [{ userId: randomUUID(), displayName: 'คุณเดิม', status: 'active', isSuperUser: false, roles: [], legacyAdmin: true }] })
    const before = stub.seen.length
    const view = (await api(`/provision/tenants/${rbacTenant.tenantId}/members`, 200, undefined, owner)).payload
    assert.deepEqual(Object.keys(view).sort(), ['items', 'nextCursor', 'rbacMode'])
    assert.equal(view.items[0].userId, superId)
    assert.equal(view.items[0].isSuperUser, true)
    assert.ok(!/login-leak|example\.invalid|group:sales/.test(JSON.stringify(view)), 'ส่งต่อ browser เฉพาะ allowlist')
    const seen = stub.seen.at(-1)!
    assert.equal(seen.path, `/internal/v1/tenants/${rbacTenant.tenantId}/members?limit=50`)
    assert.equal(seen.headers['x-service-session'], ownerToken)
    // staff อ่านได้ (Core ตรวจ session ของ staff เองและให้เฉพาะเส้นทางนี้) แต่ส่วนอื่นของ provisioning ยังเฉพาะ owner
    employeeToken = employee.cookie.split('=')[1]
    const staffView = (await api(`/provision/tenants/${companyA.tenantId}/members`, 200, undefined, employee)).payload
    assert.equal(staffView.rbacMode, 'rbac')
    assert.deepEqual(staffView.items[0].roles, [])
    assert.equal(staffView.items[0].isSuperUser, false)
    assert.ok(!('legacyAdmin' in staffView.items[0]), 'RBAC-19 ไม่ส่งธง legacyAdmin ต่อ แม้ Core ส่งมา')
    await api(`/provision/tenants/${companyA.tenantId}`, 403, undefined, employee)
    await api(`/provision/tenants/${randomUUID()}/members`, 404, undefined, owner)
    await api('/provision/tenants/not-a-uuid/members', 400, undefined, owner)
    await api(`/provision/tenants/${companyA.tenantId}/members?cursor=a%20b`, 400, undefined, owner)
    await api(`/provision/tenants/${companyA.tenantId}/members`, 401)
    // ไม่มีเส้นทางเขียน: POST ไปที่ members ได้ 404 และไม่ถึง Core
    const sent = stub.seen.length
    await api(`/provision/tenants/${companyA.tenantId}/members`, 404, { userId: randomUUID(), role: 'super_user' }, owner)
    await api(`/provision/tenants/${companyA.tenantId}/members`, 403, { userId: randomUUID() }, employee)
    assert.equal(stub.seen.length, sent)
    assert.ok(stub.seen.slice(before).every((request) => request.method === 'GET'))
    await asDisabled(`/provision/tenants/${companyA.tenantId}/members`, 503, undefined, ownerOnDisabled)
  })

  await t.test('รายชื่อบริษัทมีค้นหา และรายละเอียดแสดงโหมด RBAC กับจำนวน Super User จาก Core', async () => {
    const all = (await api('/provision/tenants', 200, undefined, owner)).payload
    assert.ok(all.items.length >= 2)
    const found = (await api('/provision/tenants?q=RBAC', 200, undefined, owner)).payload
    assert.deepEqual(found.items.map((i: Json) => i.tenantId), [rbacTenant.tenantId])
    const detail = (await api('/provision/tenants/' + companyA.tenantId, 200, undefined, owner)).payload
    assert.equal(detail.rbacMode, 'rbac')
    assert.equal(detail.activeSuperUserCount, 1)
    assert.deepEqual(detail.tenant.entitlements, { hr: false, payroll: false, transportation: false })
    await api('/provision/tenants/' + randomUUID(), 404, undefined, owner)
    await api('/provision/tenants/not-a-uuid', 400, undefined, owner)
  })

  await t.test('ร่างต้องมีเหตุผล/UUID ถูกต้อง และถอนผู้ที่ไม่ใช่ Super User ไม่ได้', async () => {
    await api('/provision/drafts', 400, draftBody({ reason: '  ' }), owner)
    await api('/provision/drafts', 400, draftBody({ reason: 'a\u0007b' }), owner)
    await api('/provision/drafts', 400, draftBody({ userId: 'x' }), owner)
    await api('/provision/drafts', 400, draftBody({ confirmationRef: '' }), owner)
    await api('/provision/drafts', 400, draftBody({ expectedRbacRevision: -1 }), owner)
    await api('/provision/drafts', 400, draftBody({ operation: 'suspend_tenant' }), owner)
    await api('/provision/drafts', 409, draftBody({ operation: 'revoke_super_user', userId: addMember(companyA.tenantId) }), owner)
    await api('/provision/drafts', 400, { operation: 'create_tenant', companyName: 'บ', vatRate: '101', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ทดสอบ' }, owner)
    await api('/provision/drafts', 400, { operation: 'create_tenant', companyName: 'บ', vatRate: '7', taxId: '123', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ทดสอบ' }, owner)
    assert.equal((await api('/provision/drafts', 200, undefined, owner)).payload.length, 0)
  })

  await t.test('Service ไม่มีทางอนุมัติ: ไม่มีเส้นทาง approve และร่างไม่รับ/ไม่ส่งข้อมูลผู้อนุมัติ ผู้ขอ=ผู้อนุมัติไม่ได้', async () => {
    const draft = (await api('/provision/drafts', 200, draftBody({ approver: 'self', approvedBy: 'me', status: 'approved' }), owner)).payload
    assert.equal(draft.status, 'drafted')
    assert.match(draft.approvalId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.match(draft.idempotencyKey, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.notEqual(draft.approvalId, draft.idempotencyKey)
    const stored = (await db.query('SELECT payload FROM dooldoo_service.provision_draft WHERE id = $1', [draft.id])).rows[0].payload
    assert.deepEqual(Object.keys(stored).sort(), ['action', 'approvalId', 'confirmationRef', 'expectedRbacRevision', 'reason', 'userId'])
    for (const path of [`/provision/drafts/${draft.id}/approve`, '/provision/approvals', `/provision/approvals/${draft.approvalId}/approve`]) {
      await api(path, 404, { approvalId: draft.approvalId }, owner)
    }
    assert.equal((await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload.draft.status, 'drafted')
    assert.throws(() => stub.approve(draft.approvalId, 'service-owner', 'service-owner'), /คนละคน/)
    await submit(draft.id) // ยังไม่มีอนุมัติใน Core
    await api(`/provision/drafts/${draft.id}/cancel`, 200, { reason: 'ทดสอบการยกเลิกร่าง' }, owner)
  })

  await t.test('ส่งก่อนอนุมัติถูกปฏิเสธโดย Core แล้วหลังอนุมัติใน Core จึง executed พร้อมคีย์เดิมและ audit', async () => {
    const draft = (await api('/provision/drafts', 200, draftBody(), owner)).payload
    const early = (await submit(draft.id)).payload
    assert.equal(early.ok, false)
    assert.equal(early.draft.status, 'drafted')
    assert.equal(early.draft.lastErrorCode, 'APPROVAL_REQUIRED')
    stub.registerPending(draft.approvalId)
    assert.equal((await api(`/provision/drafts/${draft.id}/check`, 200, {}, owner)).payload.draft.status, 'drafted')
    approve(draft)
    const checked = (await api(`/provision/drafts/${draft.id}/check`, 200, {}, owner)).payload
    assert.equal(checked.draft.status, 'approved')
    const done = (await submit(draft.id)).payload
    assert.equal(done.ok, true)
    assert.equal(done.draft.status, 'executed')
    assert.ok(done.draft.coreRequestId)
    assert.equal(done.draft.result.rbacMode, 'rbac')
    const sent = stub.seen.filter((r) => r.method === 'POST' && r.path.endsWith('/super-users')).at(-1)!
    assert.equal(sent.headers['idempotency-key'], draft.idempotencyKey)
    assert.equal((sent.body as Json).approvalId, draft.approvalId)
    assert.equal(sent.headers['x-service-session'], ownerToken)
    await submit(draft.id, 409) // ปิดแล้ว
    const timeline = (await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload.timeline as Json[]
    // SVC-OPS-1229 แพ็ก 1 สร้างร่างแล้วส่งให้ผู้อนุมัติในหน้าอนุมัติของ Core ทันที (approval_requested)
    assert.deepEqual(timeline.map((e) => e.action), ['draft_created', 'approval_requested', 'submit', 'result', 'approval_checked', 'approval_checked', 'retry', 'executed'])
    assert.equal(timeline.at(-1)!.outcome, 'executed')
    assert.equal(timeline.at(-1)!.core_request_id, done.draft.coreRequestId)
    const detail = (await api('/provision/tenants/' + companyA.tenantId, 200, undefined, owner)).payload
    assert.equal(detail.rbacMode, 'rbac')
    assert.equal(detail.drafts.some((d: Json) => d.id === draft.id && d.status === 'executed'), true)
  })

  await t.test('ผลตอบหายหลัง Core commit → unconfirmed แล้วลองซ้ำด้วยคีย์เดิมได้ผลเดิม ไม่สร้างซ้ำ', async () => {
    const draft = (await api('/provision/drafts', 200, {
      operation: 'create_tenant', companyName: 'บริษัทสร้างใหม่ทดสอบ', taxId: '0105500000000', vatRate: '7', initialSuperUserId: randomUUID(),
      confirmationRef: randomUUID(), reason: 'สร้างบริษัทลูกค้าสังเคราะห์',
    }, owner)).payload
    assert.equal(draft.summary.taxIdProvided, true)
    assert.ok(!JSON.stringify(draft).includes('0105500000000'), 'เลขภาษีต้องไม่ถูกส่งกลับในผลสร้างร่าง')
    assert.ok(!JSON.stringify((await api('/provision/drafts', 200, undefined, owner)).payload).includes('0105500000000'), 'รายการร่างไม่มีเลขภาษี')
    // RBAC-204 ข้อ 5: กล่องรายละเอียดสำหรับผู้อนุมัติต้องมี key และ body ครบ (รวมเลขภาษี) ให้เครื่องมืออนุมัติของ Core คำนวณ digest ตรง
    const forApprover = (await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload.handoff
    assert.equal(forApprover.idempotencyKey, draft.idempotencyKey)
    assert.equal(forApprover.tenantId, null)
    assert.match(forApprover.requesterStaffId, /^[0-9a-f-]{36}$/)
    assert.deepEqual(Object.keys(forApprover.body), ['companyName', 'taxId', 'vatRate', 'initialSuperUserId', 'confirmationRef', 'reason', 'approvalId'])
    assert.equal(forApprover.body.taxId, '0105500000000')
    assert.equal(forApprover.body.vatRate, '7.00')
    assert.equal(forApprover.body.approvalId, draft.approvalId)
    approve(draft)
    const before = stub.tenants.size
    stub.control.dropNextResponse = true
    const first = (await submit(draft.id)).payload
    assert.equal(first.draft.status, 'unconfirmed')
    assert.equal(first.draft.maybeSent, true)
    assert.equal(stub.tenants.size, before + 1)
    await api(`/provision/drafts/${draft.id}/cancel`, 409, { reason: 'ห้ามยกเลิกขณะผลไม่ชัดเจน' }, owner)
    stub.control.failNext = 1
    assert.equal((await submit(draft.id)).payload.draft.status, 'unconfirmed')
    const retry = (await submit(draft.id)).payload
    assert.equal(retry.draft.status, 'executed')
    assert.match(retry.message, /replay/)
    assert.equal(stub.tenants.size, before + 1)
    assert.equal(retry.draft.attemptCount, 3)
    const keys = new Set(stub.seen.filter((r) => r.path.endsWith('/tenant-provisions')).map((r) => r.headers['idempotency-key']))
    assert.deepEqual([...keys], [draft.idempotencyKey])
    assert.equal(typeof retry.draft.tenantId, 'string')
    assert.ok(retry.draft.result.tenantCode)
    assert.equal(retry.draft.result.databaseName, `tenant${retry.draft.result.tenantCode.slice(1)}`)
    const bodyOnWire = stub.seen.filter((r) => r.path.endsWith('/tenant-provisions')).at(-1)!.body as Json
    assert.equal(bodyOnWire.vatRate, '7.00')
    assert.equal(bodyOnWire.taxId, '0105500000000')
  })

  await t.test('revision เก่า/Super User คนสุดท้ายถูก Core ปฏิเสธและร่างปิดเป็น failed', async () => {
    const stale = (await api('/provision/drafts', 200, draftBody({ tenantId: rbacTenant.tenantId, expectedRbacRevision: 1 }), owner)).payload
    approve(stale)
    const result = (await submit(stale.id)).payload
    assert.equal(result.draft.status, 'failed')
    assert.equal(result.draft.lastErrorCode, 'STALE_RBAC_REVISION')
    await submit(stale.id, 409)
    rbacTenant.activeSuperUserCount = 1
    const last = (await api('/provision/drafts', 200, draftBody({ operation: 'revoke_super_user', tenantId: rbacTenant.tenantId, expectedRbacRevision: 4 }), owner)).payload
    approve(last)
    assert.equal((await submit(last.id)).payload.draft.lastErrorCode, 'LAST_SUPER_USER')
  })

  await t.test('ร่างที่ไม่เคยส่งหมดอายุใน 24 ชั่วโมง ส่งไม่ได้ และยกเลิกต้องมีเหตุผล', async () => {
    const draft = (await api('/provision/drafts', 200, draftBody({ tenantId: rbacTenant.tenantId, expectedRbacRevision: 4 }), owner)).payload
    await api(`/provision/drafts/${draft.id}/cancel`, 400, { reason: '' }, owner)
    await submit(draft.id, 200)
    await db.query(`UPDATE dooldoo_service.provision_draft SET expires_at = now() - interval '1 minute' WHERE id = $1`, [draft.id])
    const seen = stub.seen.length
    await submit(draft.id, 409)
    assert.equal(stub.seen.length, seen, 'ไม่ส่งร่างที่หมดอายุไป Core')
    assert.equal((await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload.draft.status, 'expired')
    await api('/provision/drafts/' + draft.id + '/submit', 400, { confirm: false, reason: 'x' }, owner)
    await api('/provision/drafts/' + draft.id + '/submit', 400, { confirm: true }, owner)
  })

  await t.test('audit ผู้ให้บริการเพิ่มอย่างเดียว ไม่มี token เลขภาษี และมี requestId ที่เชื่อมกับ Core', async () => {
    const audit = (await api('/provision/audit', 200, undefined, owner)).payload as Json[]
    assert.ok(audit.length > 10)
    const text = JSON.stringify(audit)
    for (const secret of [ownerToken, ownerPassword, '0105500000000', 'PRIVATE KEY']) assert.ok(!text.includes(secret))
    assert.ok(audit.some((e) => e.action === 'executed' && e.core_request_id && e.attempt_id))
    assert.ok(audit.every((e) => e.staff_name && e.tenant_label))
    await client.query('SAVEPOINT guard')
    await assert.rejects(db.query(`UPDATE dooldoo_service.provision_audit SET action = 'x'`), /เพิ่มอย่างเดียว/)
    await client.query('ROLLBACK TO SAVEPOINT guard')
    await assert.rejects(db.query(`DELETE FROM dooldoo_service.provision_audit`), /เพิ่มอย่างเดียว/)
    await client.query('ROLLBACK TO SAVEPOINT guard')
    // RBAC-11 M-5: TRUNCATE ข้าม trigger ระดับแถว และ audit เดิมของคอนโซลต้อง append-only ด้วย
    await assert.rejects(db.query(`TRUNCATE dooldoo_service.provision_audit CASCADE`), /เพิ่มอย่างเดียว/)
    await client.query('ROLLBACK TO SAVEPOINT guard')
    await assert.rejects(db.query(`UPDATE dooldoo_service.audit SET action = 'x'`), /เพิ่มอย่างเดียว/)
    await client.query('ROLLBACK TO SAVEPOINT guard')
    await assert.rejects(db.query(`DELETE FROM dooldoo_service.audit WHERE created_at > now() - interval '1 day'`), /เพิ่มอย่างเดียว/)
    await client.query('ROLLBACK TO SAVEPOINT guard')
    const rows = (await db.query(`SELECT count(*)::int AS n FROM dooldoo_service.provision_audit`)).rows[0].n
    assert.equal(rows, audit.length)
  })

  // RBAC-404 อยู่หลังเทสต์ audit (นับแถว audit ด้วย limit 100) เพื่อไม่เปลี่ยนเงื่อนไขของเทสต์เดิม
  await t.test('RBAC-404 เลือกเป้าหมายจากสมาชิกที่เข้าเกณฑ์ และเปลี่ยนเป้าหมาย = ร่างใหม่ที่ต้องอนุมัติใหม่ (AC-10)', async () => {
    const tenant = stub.addTenant('บริษัท RBAC404 ทดสอบ', 'rbac', 1)
    tenant.rbacRevision = 7
    stub.members.set(tenant.tenantId, { rbacMode: 'rbac', items: [] })
    const su = addMember(tenant.tenantId, { displayName: 'คุณสมชาย', isSuperUser: true })
    const twinA = addMember(tenant.tenantId, { displayName: 'คุณสมศรี' })
    const twinB = addMember(tenant.tenantId, { displayName: 'คุณสมศรี' })
    const suspended = addMember(tenant.tenantId, { displayName: 'คุณระงับ', status: 'suspended' })
    const removed = addMember(tenant.tenantId, { displayName: 'คุณถอนแล้ว', status: 'removed' })
    const odd = addMember(tenant.tenantId, { displayName: 'คุณสถานะแปลก', status: 'locked-by-x' })
    const outsider = addMember(rbacTenant.tenantId, { displayName: 'คนนอกบริษัท' })
    const body = (extra: Json) => draftBody({ tenantId: tenant.tenantId, expectedRbacRevision: 7, ...extra })
    const posts = () => stub.seen.filter((r) => r.method === 'POST').length
    const before = posts()

    // สถานะใหม่จาก RBAC-402 ผ่าน allowlist ค่าที่ไม่รู้จัก = unknown
    const view = (await api(`/provision/tenants/${tenant.tenantId}/members`, 200, undefined, owner)).payload
    assert.deepEqual(view.items.map((m: Json) => m.status), ['active', 'active', 'active', 'suspended', 'removed', 'unknown'])

    // ไม่เข้าเกณฑ์: นอกบริษัท / ไม่มีในรายชื่อ / ถูกระงับ / ถูกถอน / สถานะไม่รู้จัก / เป็น Super User แล้ว / ถอนคนที่ไม่ใช่ Super User
    for (const [extra, pattern] of [
      [{ userId: outsider }, /ไม่พบผู้ใช้นี้ในรายชื่อสมาชิก/],
      [{ userId: randomUUID() }, /ไม่พบผู้ใช้นี้ในรายชื่อสมาชิก/],
      [{ userId: suspended }, /ไม่ได้อยู่ในสถานะใช้งาน/],
      [{ userId: removed }, /ไม่ได้อยู่ในสถานะใช้งาน/],
      [{ userId: odd }, /ไม่ได้อยู่ในสถานะใช้งาน/],
      [{ userId: su }, /เป็น Super User อยู่แล้ว/],
      [{ userId: twinA, operation: 'revoke_super_user' }, /ไม่ได้เป็น Super User/],
    ] as [Json, RegExp][]) {
      assert.match((await api('/provision/drafts', 409, body(extra), owner)).payload.error, pattern)
    }
    assert.equal(posts(), before, 'ไม่มีการส่งคำขอเขียนไป Core')
    assert.equal((await db.query('SELECT count(*)::int AS n FROM dooldoo_service.provision_draft WHERE tenant_id = $1', [tenant.tenantId])).rows[0].n, 0)

    // ชื่อซ้ำ: เลือกคนที่สองได้ ร่างผูก userId ที่เลือกและเก็บชื่อเป้าหมายใน audit
    const draft = (await api('/provision/drafts', 200, body({ userId: twinB }), owner)).payload
    assert.equal(draft.summary.userId, twinB)
    const opened = (await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload
    assert.deepEqual(opened.target, { userId: twinB, displayName: 'คุณสมศรี' })
    assert.equal(opened.supersedes, null)
    assert.equal(opened.handoff.body.userId, twinB)

    // อนุมัติแล้วเปลี่ยนเป้าหมาย: staff ทำไม่ได้, เป้าหมายเดิม/ไม่เข้าเกณฑ์ไม่ได้, ต้องมีหลักฐานใหม่
    approve(draft)
    const retarget = (extra: Json = {}) => ({ userId: twinA, confirmationRef: randomUUID(), reason: 'ลูกค้าแจ้งผู้ใช้ผิดคน', ...extra })
    await api(`/provision/drafts/${draft.id}/retarget`, 403, retarget(), employee)
    await api(`/provision/drafts/${draft.id}/retarget`, 409, retarget({ userId: twinB }), owner)
    await api(`/provision/drafts/${draft.id}/retarget`, 409, retarget({ userId: suspended }), owner)
    await api(`/provision/drafts/${draft.id}/retarget`, 400, retarget({ confirmationRef: '' }), owner)
    await api(`/provision/drafts/${draft.id}/retarget`, 400, retarget({ reason: ' ' }), owner)
    tenant.rbacRevision = 8 // revision เปลี่ยนระหว่างนั้น ร่างใหม่ต้องใช้ค่าปัจจุบัน
    const moved = (await api(`/provision/drafts/${draft.id}/retarget`, 200, retarget(), owner)).payload
    assert.equal(moved.superseded.id, draft.id)
    assert.equal(moved.superseded.status, 'cancelled')
    assert.equal(moved.draft.status, 'drafted')
    assert.notEqual(moved.draft.approvalId, draft.approvalId)
    assert.notEqual(moved.draft.idempotencyKey, draft.idempotencyKey)
    assert.equal(moved.draft.summary.userId, twinA)
    assert.equal(moved.draft.summary.expectedRbacRevision, 8)
    const next = (await api(`/provision/drafts/${moved.draft.id}`, 200, undefined, owner)).payload
    assert.equal(next.supersedes, draft.id)
    assert.deepEqual(next.target, { userId: twinA, displayName: 'คุณสมศรี' })
    const old = (await api(`/provision/drafts/${draft.id}`, 200, undefined, owner)).payload
    assert.equal(old.supersededBy, moved.draft.id)
    assert.equal(old.handoff, null, 'ร่างเดิมไม่มีข้อมูลส่งผู้อนุมัติแล้ว')
    assert.deepEqual(old.timeline.map((e: Json) => e.action), ['draft_created', 'approval_requested', 'superseded']) // SVC-OPS-1229 แพ็ก 1

    // ร่างเดิมส่งไม่ได้ และเปลี่ยนเป้าหมายซ้ำไม่ได้ ร่างใหม่ส่งก่อนอนุมัติ → Core ตอบ APPROVAL_REQUIRED (การอนุมัติเดิมไม่ติดมา)
    await submit(draft.id, 409)
    await api(`/provision/drafts/${draft.id}/retarget`, 409, retarget({ userId: twinB }), owner)
    const early = (await submit(moved.draft.id)).payload
    assert.equal(early.draft.status, 'drafted')
    assert.equal(early.draft.lastErrorCode, 'APPROVAL_REQUIRED')
    approve(moved.draft)
    const done = (await submit(moved.draft.id)).payload
    assert.equal(done.draft.status, 'executed')
    const wire = stub.seen.filter((r) => r.method === 'POST' && r.path.endsWith(`/tenants/${tenant.tenantId}/super-users`))
    assert.deepEqual(wire.map((r) => (r.body as Json).userId), [twinA, twinA], 'ส่งเฉพาะเป้าหมายใหม่ ไม่เคยส่งร่างเดิม')
    assert.ok(wire.every((r) => r.headers['idempotency-key'] === moved.draft.idempotencyKey))
    // เปลี่ยนเป้าหมายหลังส่งแล้วไม่ได้
    await api(`/provision/drafts/${moved.draft.id}/retarget`, 409, retarget({ userId: twinB }), owner)
    // audit ของการเปลี่ยนเป้าหมายมีเหตุผลและลิงก์ร่างใหม่ ไม่มี token
    const audit = (await db.query(`SELECT detail FROM dooldoo_service.provision_audit WHERE draft_id = $1 AND action = 'superseded'`, [draft.id])).rows
    assert.equal(audit.length, 1)
    assert.equal(audit[0].detail.newDraftId, moved.draft.id)
    assert.equal(audit[0].detail.previousStatus, 'drafted')
    assert.ok(!JSON.stringify(audit).includes(ownerToken))
  })

  await t.test('ไม่เขียนสคีมาบริษัทหรือตาราง core และ log ของไคลเอนต์ไม่มีความลับ', async () => {
    const tenantRows = await db.query(`SELECT count(*)::int AS n FROM dooldoo.tenant WHERE tenant_name LIKE 'บริษัท%ทดสอบ'`)
    assert.equal(tenantRows.rows[0].n, 0)
    const text = consoleLines.join('\n')
    for (const secret of [ownerToken, ownerPassword, 'PRIVATE KEY', '0105500000000']) assert.ok(!text.includes(secret))
  })

  // RBAC-902 (RBAC-11 L-6) อยู่ท้ายสุด เพื่อไม่เปลี่ยนจำนวนแถว audit ที่เทสต์ก่อนหน้านับ
  await t.test('RBAC-902 L-6: GET ไม่เขียน/ไม่สร้าง audit ร่างหมดอายุแสดงถูกและใช้ไม่ได้ งานกวาดไม่ซ้ำ ไม่แตะ submitting/unconfirmed', async () => {
    const taxId = '0105500000019'
    const tenant = stub.addTenant('บริษัท L6 ทดสอบ', 'rbac', 2)
    tenant.rbacRevision = 3
    const stale = (await api('/provision/drafts', 200, draftBody({ tenantId: tenant.tenantId, expectedRbacRevision: 3 }), owner)).payload
    approve(stale)
    const created = (await api('/provision/drafts', 200, {
      operation: 'create_tenant', companyName: 'บริษัท L6 สร้างใหม่ทดสอบ', taxId, vatRate: '7', initialSuperUserId: randomUUID(),
      confirmationRef: randomUUID(), reason: 'ทดสอบ L-6',
    }, owner)).payload
    const ids = [stale.id, created.id]
    await db.query(`UPDATE dooldoo_service.provision_draft SET expires_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])`, [ids])

    const snapshot = async () => ({
      audit: (await db.query(`SELECT count(*)::int AS n, coalesce(max(id), 0)::text AS last FROM dooldoo_service.provision_audit`)).rows[0],
      drafts: (await db.query(`SELECT id, status, payload, updated_at::text, xmin::text FROM dooldoo_service.provision_draft WHERE id = ANY($1::uuid[]) ORDER BY id`, [ids])).rows,
    })
    const before = await snapshot()
    // อ่านซ้ำทุกเส้นทาง GET ที่เคยเรียก expireStale สองรอบ
    for (let round = 0; round < 2; round++) {
      const list = (await api('/provision/drafts', 200, undefined, owner)).payload as Json[]
      for (const id of ids) assert.equal(list.find((d) => d.id === id)?.status, 'expired')
      const detail = (await api(`/provision/tenants/${tenant.tenantId}`, 200, undefined, owner)).payload
      assert.equal(detail.drafts.find((d: Json) => d.id === stale.id).status, 'expired')
      for (const id of ids) {
        const one = (await api(`/provision/drafts/${id}`, 200, undefined, owner)).payload
        assert.equal(one.draft.status, 'expired')
        assert.equal(one.handoff, null, 'ร่างหมดอายุไม่คืนข้อมูลส่งผู้อนุมัติ')
        assert.ok(!JSON.stringify(one).includes(taxId), 'ผลอ่านร่างหมดอายุไม่มีเลขภาษี')
      }
      assert.ok(!JSON.stringify(list).includes(taxId))
    }
    const createdView = (await api(`/provision/drafts/${created.id}`, 200, undefined, owner)).payload
    assert.equal(createdView.draft.summary.taxIdProvided, true)
    assert.deepEqual(await snapshot(), before, 'GET ไม่เปลี่ยนแถวร่าง (xmin/updated_at/status) และไม่เพิ่ม audit')
    assert.ok(before.drafts.every((d: Json) => d.status !== 'expired'), 'ฐานยังไม่ถูกกวาด')

    // จุดเขียน: ส่ง/ยกเลิก/ตรวจอนุมัติ/เปลี่ยนเป้าหมาย ร่างเลยเวลาไม่ได้ และไม่เรียก Core
    const seen = stub.seen.length
    assert.match((await submit(stale.id, 409)).payload.error, /หมดอายุ/)
    assert.equal(stub.seen.length, seen, 'ไม่ส่งร่างหมดอายุไป Core')
    const expiredAudit = (id: string) => db.query(`SELECT staff_id, staff_name, detail FROM dooldoo_service.provision_audit WHERE draft_id = $1 AND action = 'expired'`, [id])
    let rows = (await expiredAudit(stale.id)).rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0].staff_name, systemActorName)
    assert.deepEqual({ by: rows[0].detail.by, trigger: rows[0].detail.trigger }, { by: 'system', trigger: 'submit' })
    // ส่งซ้ำ / ตรวจอนุมัติ / ยกเลิก / งานกวาด หลังหมดอายุแล้ว ไม่เพิ่ม audit expired ซ้ำ
    assert.match((await submit(stale.id, 409)).payload.error, /ปิดแล้ว/)
    await api(`/provision/drafts/${stale.id}/check`, 409, {}, owner)
    await api(`/provision/drafts/${stale.id}/cancel`, 409, { reason: 'ลองยกเลิก' }, owner)
    await api(`/provision/drafts/${stale.id}/retarget`, 409, { userId: randomUUID(), confirmationRef: randomUUID(), reason: 'ลองเปลี่ยน' }, owner)
    assert.equal(await expireDrafts(client, 'job', { id: stale.id, by: { id: randomUUID(), display_name: 'x', username: 'x', role: 'owner' } }), 0)
    assert.equal((await expiredAudit(stale.id)).rows.length, 1)
    assert.equal(stub.seen.length, seen)

    // ยกเลิกร่างที่พ้นเวลา = ปิดเป็น expired (ไม่ใช่ cancelled) และล้าง taxId
    assert.match((await api(`/provision/drafts/${created.id}/cancel`, 409, { reason: 'ยกเลิก' }, owner)).payload.error, /หมดอายุ/)
    const createdRow = (await db.query(`SELECT status, payload FROM dooldoo_service.provision_draft WHERE id = $1`, [created.id])).rows[0]
    assert.equal(createdRow.status, 'expired')
    assert.equal('taxId' in createdRow.payload, false)
    assert.equal(createdRow.payload.taxIdProvided, true)
    rows = (await expiredAudit(created.id)).rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0].detail.trigger, 'cancel')

    // ไม่แตะ submitting/unconfirmed แม้ expires_at ผ่านไปแล้ว: เก็บ taxId/attempt ไว้ตรวจผลกับ Core
    const sending = (await api('/provision/drafts', 200, {
      operation: 'create_tenant', companyName: 'บริษัท L6 กำลังส่งทดสอบ', taxId, vatRate: '7', initialSuperUserId: randomUUID(),
      confirmationRef: randomUUID(), reason: 'ทดสอบ L-6 submitting',
    }, owner)).payload
    const unsure = (await api('/provision/drafts', 200, {
      operation: 'create_tenant', companyName: 'บริษัท L6 ไม่ชัดเจนทดสอบ', taxId, vatRate: '7', initialSuperUserId: randomUUID(),
      confirmationRef: randomUUID(), reason: 'ทดสอบ L-6 unconfirmed',
    }, owner)).payload
    await db.query(`UPDATE dooldoo_service.provision_draft SET status = 'submitting', last_attempt_id = gen_random_uuid(), last_attempt_at = now(), attempt_count = 1, expires_at = now() - interval '1 minute' WHERE id = $1`, [sending.id])
    await db.query(`UPDATE dooldoo_service.provision_draft SET status = 'unconfirmed', maybe_sent = true, attempt_count = 1, expires_at = now() - interval '1 minute' WHERE id = $1`, [unsure.id])
    // ร่างเลยเวลาอีกหนึ่งรายการให้งานกวาดของระบบเปลี่ยน
    const lone = (await api('/provision/drafts', 200, draftBody({ tenantId: tenant.tenantId, expectedRbacRevision: 3 }), owner)).payload
    await db.query(`UPDATE dooldoo_service.provision_draft SET expires_at = now() - interval '1 minute' WHERE id = $1`, [lone.id])
    const keep = async () => (await db.query(`SELECT id, status, payload, maybe_sent, last_attempt_id, attempt_count, updated_at::text FROM dooldoo_service.provision_draft WHERE id = ANY($1::uuid[]) ORDER BY id`, [[sending.id, unsure.id]])).rows
    const kept = await keep()
    assert.ok(await sweepExpiredDrafts(db) >= 1)
    assert.equal(await sweepExpiredDrafts(db), 0, 'กวาดซ้ำไม่มีอะไรเปลี่ยน')
    assert.deepEqual(await keep(), kept, 'งานกวาดไม่แตะ submitting/unconfirmed')
    assert.ok(kept.every((row: Json) => row.payload.taxId === taxId))
    rows = (await expiredAudit(lone.id)).rows
    assert.equal(rows.length, 1)
    assert.equal(rows[0].detail.trigger, 'job')
    assert.equal(rows[0].detail.triggeredBy, undefined, 'งานระบบไม่ผูกกับผู้ใช้')
    for (const id of [sending.id, unsure.id]) {
      assert.equal((await expiredAudit(id)).rows.length, 0)
      const view = (await api(`/provision/drafts/${id}`, 200, undefined, owner)).payload
      assert.notEqual(view.draft.status, 'expired')
    }
    // ร่าง unconfirmed ที่เลยเวลายังส่งซ้ำด้วยคีย์เดิมได้ (ไม่ถูกตัดว่าหมดอายุ)
    const resend = await submit(unsure.id, 200)
    assert.notEqual(resend.payload.message, expiredMessage)
    assert.notEqual(resend.payload.draft.status, 'expired')
    // SVC-OPS-1229 แพ็ก 1 คีย์เดียวกันใช้ส่งร่างให้ผู้อนุมัติหนึ่งครั้ง (/approval-requests) + ส่งงานหนึ่งครั้ง
    assert.equal(stub.seen.filter((r) => r.headers['idempotency-key'] === unsure.idempotencyKey && r.path !== '/internal/v1/approval-requests').length, 1)
  })
})
