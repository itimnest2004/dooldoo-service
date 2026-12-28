import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { Server, ServerResponse } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import test from 'node:test'
import { clearBillingCache, stateView } from '../src/billing.ts'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ และประกาศถึงลูกค้า ฝั่ง Service (Core จำลองแบบ mTLS)
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-ops-1229-pack5.ts (สัญญาเดียวกัน /internal/v1/admin/tenants/{id}/subscription|payments,
// /admin/billing/attention, /admin/announcements[/{id}/cancel])

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
// ค่าที่ Core อาจส่งเกินมา/ห้ามเก็บใน audit → Service ต้องตัดทิ้ง
const leak = { bank: '123-4-56789-0', secretNote: 'โอนจากบัญชีส่วนตัวคุณสมชาย', body: 'เนื้อความลับห้ามอยู่ใน audit' }
const DAY = 86_400_000
const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10) // วันที่ไทย
const shift = (days: number) => new Date(Date.parse(`${today}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const screenText = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, '').replace(/\{\/\*[\s\S]*?\*\/\}/g, '')

test('SVC-OPS-1229 แพ็ก 5 ฟังก์ชันบริสุทธิ์ และโค้ดไม่ระงับเอง/ไม่ render HTML', () => {
  assert.deepEqual(stateView({ status: 'hacked', daysLeft: -1, daysOverdue: 1.5, suggestSuspension: 'yes' }), { status: 'none', daysLeft: null, daysOverdue: null, suggestSuspension: false })
  assert.deepEqual(stateView({ status: 'overdue', daysLeft: null, daysOverdue: 31, suggestSuspension: true }), { status: 'overdue', daysLeft: null, daysOverdue: 31, suggestSuspension: true })
  const billing = read('../src/billing.ts')
  const notice = read('../src/notice.ts')
  // ฝั่ง Service เรียก Core ได้เฉพาะเส้นทางแพ็กเกจ/ประกาศ ไม่มีคำสั่งระงับบริษัท
  assert.deepEqual([...new Set([...billing.matchAll(/client\(ctx\)\.(\w+)/g)].map((m) => m[1]))].sort(),
    ['adminBillingAttention', 'adminRecordTenantPayment', 'adminSetTenantSubscription', 'adminTenantSubscription'])
  assert.deepEqual([...new Set([...notice.matchAll(/client\(ctx\)\.(\w+)/g)].map((m) => m[1]))].sort(),
    ['adminAnnouncements', 'adminCancelAnnouncement', 'adminCreateAnnouncement'])
  for (const code of [billing, notice]) {
    assert.doesNotMatch(code.replace(/^\s*\/\/.*$/gm, ''), /suspendTenant|tenant_suspension|INSERT INTO dooldoo_service\.admin_request|UPDATE dooldoo\./, 'ไม่ระงับ/ไม่เขียนตาราง Core เอง')
  }
  for (const file of ['../ui/src/billing.tsx', '../ui/src/notice.tsx']) {
    const ui = read(file)
    assert.doesNotMatch(screenText(ui), /dangerouslySetInnerHTML|innerHTML|marked|markdown/i, `${file} แสดงข้อความล้วน`)
    assert.doesNotMatch(screenText(ui), /RBAC|SVC-OPS|OPS-1229|แพ็ก \d/, `${file} จอห้ามแสดงรหัสงาน`)
  }
  // ปุ่มสร้างคำขอระงับส่งเข้าคิวสองคนเดิมเท่านั้น
  const ui = read('../ui/src/billing.tsx')
  assert.match(ui, /api\('\/console\/admin-requests', \{ tenantId: company\.tenantId, action: 'suspend', reason \}/)
})

type Sub = Json & { version: number }
async function startStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const subs = new Map<string, Sub>()
  const payments: Json[] = []
  const replays = new Map<string, Json>()
  const notices = new Map<string, Json>()
  const control = { status: 200 }
  const seen: { method: string, path: string, staff: string | undefined, body: Json | null }[] = []
  const reply = (res: ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const stateOf = (expiresOn: string | null) => {
    if (!expiresOn) return { status: 'none', daysLeft: null, daysOverdue: null, suggestSuspension: false }
    const diff = Math.round((Date.parse(expiresOn) - Date.parse(today)) / DAY)
    if (diff < 0) return { status: 'overdue', daysLeft: null, daysOverdue: -diff, suggestSuspension: -diff > 30 }
    return { status: diff <= 7 ? 'expiring' : 'active', daysLeft: diff, daysOverdue: null, suggestSuspension: false }
  }
  const total = (s: Sub) => (Number(s.baseFee) + s.addons.reduce((n: number, a: Json) => n + Number(a.fee), 0)).toFixed(2)
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const url = new URL(req.url ?? '/', 'https://core.test')
      const path = url.pathname.replace('/internal/v1', '')
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Json : null
      seen.push({ method: req.method ?? '', path: path + url.search, staff, body })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      if (control.status !== 200 && path.startsWith('/admin/') && !path.startsWith('/admin/system')) {
        return reply(res, control.status, { error: control.status === 409 ? 'ข้อมูลถูกแก้โดยคนอื่น' : 'Core ปฏิเสธ', code: control.status === 409 ? 'VERSION_CONFLICT' : 'FORBIDDEN' })
      }
      let m: RegExpExecArray | null
      if ((m = /^\/admin\/tenants\/([0-9a-f-]{36})\/subscription$/.exec(path))) {
        const tenantId = m[1]
        if (req.method === 'POST') {
          const before = subs.get(tenantId)
          const sub: Sub = { ...body, addons: body!.addons ?? [], version: (before?.version ?? 0) + 1, updatedBy: staff, updatedAt: new Date().toISOString() }
          delete sub.reason
          delete sub.expectedVersion
          subs.set(tenantId, sub)
          return reply(res, 200, { tenantCode: 'C000555', subscription: { ...sub, totalFee: total(sub), bankAccount: leak.bank }, state: stateOf(sub.expiresOn) })
        }
        const sub = subs.get(tenantId)
        return reply(res, 200, {
          tenantId, tenantCode: 'C000555', companyName: 'บริษัท แพ็กเกจ ทดสอบ จำกัด', suspended: false, today, bankAccount: leak.bank,
          subscription: sub ? { ...sub, totalFee: total(sub) } : null, state: stateOf(sub?.expiresOn ?? null),
          usage: { activeUsers: 7, maxUsers: sub?.maxUsers ?? null, overLimit: !!sub && 7 > sub.maxUsers },
          entitlements: { hr: true, transportation: false },
          payments: payments.filter((p) => p.tenantId === tenantId).map((p) => ({ ...p, bankAccount: leak.bank })),
          history: [
            ...payments.filter((p) => p.tenantId === tenantId).map((p) => ({ action: 'billing.payment_record', staffId: p.recordedBy, reason: '', at: p.recordedAt,
              detail: { amount: p.amount, coversFrom: p.coversFrom, coversTo: p.coversTo, expiresBefore: p.expiresBefore, expiresAfter: p.expiresAfter, note: leak.secretNote } })),
            { action: 'admin.denied', staffId: staff, reason: 'x', at: new Date().toISOString(), detail: {} },
          ],
        })
      }
      if ((m = /^\/admin\/tenants\/([0-9a-f-]{36})\/payments$/.exec(path)) && req.method === 'POST') {
        const tenantId = m[1]
        const done = replays.get(body!.serviceRequestId)
        if (done) return reply(res, 200, { ...done, replay: true })
        const sub = subs.get(tenantId)
        if (!sub) return reply(res, 409, { error: 'บริษัทนี้ยังไม่ได้ตั้งแพ็กเกจ', code: 'NO_SUBSCRIPTION' })
        const expiresBefore = sub.expiresOn
        const expiresAfter = body!.coversTo > sub.expiresOn ? body!.coversTo : sub.expiresOn
        sub.expiresOn = expiresAfter
        const payment = { id: String(payments.length + 1), tenantId, paidOn: body!.paidOn, amount: Number(body!.amount).toFixed(2), coversFrom: body!.coversFrom, coversTo: body!.coversTo,
          note: body!.note ?? null, recordedBy: staff, recordedAt: new Date().toISOString(), expiresBefore, expiresAfter }
        payments.unshift(payment)
        const answer = { paymentId: payment.id, expiresBefore, expiresAfter }
        replays.set(body!.serviceRequestId, answer)
        return reply(res, 200, answer)
      }
      if (path === '/admin/billing/attention' && req.method === 'GET') {
        const items = [...subs.entries()].filter(([, s]) => s.expiresOn <= shift(7)).map(([tenantId, s]) => ({
          tenantId, tenantCode: 'C000555', companyName: 'บริษัท แพ็กเกจ ทดสอบ จำกัด', planName: s.planName, expiresOn: s.expiresOn, suspended: false,
          activeUsers: 7, maxUsers: s.maxUsers, ...stateOf(s.expiresOn), bankAccount: leak.bank,
        }))
        return reply(res, 200, { items, truncated: false, today })
      }
      if (path === '/admin/announcements' && req.method === 'GET') {
        const state = url.searchParams.get('state')
        return reply(res, 200, { items: [...notices.values()].filter((n) => state !== 'current' || n.state === 'active' || n.state === 'scheduled') })
      }
      if (path === '/admin/announcements' && req.method === 'POST') {
        const done = replays.get(body!.serviceRequestId)
        if (done) return reply(res, 200, { announcement: done, replay: true })
        const id = randomUUID()
        const notice = { id, title: body!.title, body: body!.body, level: body!.level, startsAt: body!.startsAt, endsAt: body!.endsAt, audience: body!.audience,
          tenants: (body!.tenantIds ?? []).map((tenantId: string) => ({ tenantId, tenantCode: 'C000555', companyName: 'บริษัท แพ็กเกจ ทดสอบ จำกัด' })),
          state: 'active', createdBy: staff, createdAt: new Date().toISOString(), reason: body!.reason, cancelledAt: null, cancelledBy: null, cancelReason: null }
        notices.set(id, notice)
        replays.set(body!.serviceRequestId, notice)
        return reply(res, 200, { announcement: notice })
      }
      if ((m = /^\/admin\/announcements\/([0-9a-f-]{36})\/cancel$/.exec(path)) && req.method === 'POST') {
        const notice = notices.get(m[1])
        if (!notice) return reply(res, 404, { error: 'ไม่พบประกาศ', code: 'NOT_FOUND' })
        if (notice.cancelledAt) return reply(res, 409, { error: 'ประกาศนี้ถูกยกเลิกแล้ว', code: 'ALREADY_CANCELLED' })
        Object.assign(notice, { state: 'cancelled', cancelledAt: new Date().toISOString(), cancelledBy: staff, cancelReason: body!.reason })
        return reply(res, 200, { announcement: notice })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, subs, control, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ/ประกาศ บน PostgreSQL test', async (t) => {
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
      client.release()
      await pool.end()
      await stub.close()
      pki.cleanup()
      clearBillingCache()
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
  const tenant = (await db.query<{ id: string }>('SELECT id FROM dooldoo.tenant ORDER BY tenant_code LIMIT 1')).rows[0]
  assert.ok(tenant, 'ฐานทดสอบต้องมีบริษัทอย่างน้อยหนึ่งบริษัท')
  const tenantId = tenant.id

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
  async function call(path: string, status: number, body?: Json, session?: Session) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) })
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
  const setup = await call('/setup', 200, { username: 'billing-owner', displayName: 'เจ้าของ ทดสอบแพ็กเกจ', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  const ownerId = (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'billing-owner'`)).rows[0].id as string
  tokens.set(owner.token, ownerId)
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, created.payload.id)
    return { ...session, id: created.payload.id as string }
  }
  const admin = await addStaff('billing-admin', ['customer_admin'])
  const approver = await addStaff('billing-approver', ['customer_approver'])
  const support = await addStaff('billing-support', ['support'])
  const plain = await addStaff('billing-plain', [])
  const audits = async (action: string) => (await client.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = $1 ORDER BY id`, [action])).rows
  const todo = async (session: Session) => {
    clearBillingCache()
    return ((await call('/console/overview', 200, undefined, session)).payload.todo as Json[]).filter((i) => String(i.key).startsWith('billing_'))
  }
  const plan = (expiresOn: string, version: number | null) => ({
    planName: 'มาตรฐาน', billingCycle: 'monthly', baseFee: '1500.00', addons: [{ module: 'hr', fee: '500.00' }], maxUsers: 5,
    startsOn: shift(-60), expiresOn, note: leak.secretNote, reason: 'ตั้งแพ็กเกจตามสัญญา', expectedVersion: version,
  })

  await t.test('สิทธิ์: อ่าน = เจ้าของ/customer_admin/customer_approver · เขียน = เจ้าของ/customer_admin · อื่น ๆ 403 ก่อนถึง Core + audit', async () => {
    const before = stub.seen.length
    for (const session of [support, plain]) {
      await call('/billing/attention', 403, undefined, session)
      await call(`/billing/companies/${tenantId}`, 403, undefined, session)
    }
    await call(`/billing/companies/${tenantId}/subscription`, 403, plan(shift(30), null), approver)
    await call(`/billing/companies/${tenantId}/payments`, 403, { paidOn: today, amount: '1.00', coversFrom: today, coversTo: today, requestKey: randomUUID() }, support)
    await call('/notice/announcements', 403, undefined, plain)
    await call('/notice/announcements', 403, undefined, approver)
    await call('/notice/companies', 403, undefined, support)
    await call('/notice/announcements', 403, { title: 'x', body: 'x', level: 'info', startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + DAY).toISOString(), audience: 'all', reason: 'x', requestKey: randomUUID() }, support)
    await call('/billing/attention', 401)
    assert.equal(stub.seen.length, before, 'ไม่ส่งคำขอถึง Core')
    assert.deepEqual((await audits('billing.subscription_set_denied')).map((r) => [r.staff_id, r.detail.tenantId]), [[approver.id, tenantId]])
    assert.deepEqual((await audits('billing.payment_record_denied')).map((r) => r.staff_id), [support.id])
    assert.deepEqual((await audits('notice.create_denied')).map((r) => r.staff_id), [support.id])
    // ผู้อนุมัติอ่านได้ · support อ่านประกาศได้ (ไม่มีปุ่มสร้าง)
    const view = await call(`/billing/companies/${tenantId}`, 200, undefined, approver)
    assert.deepEqual(view.payload.can, { edit: false, requestSuspension: false })
    assert.equal(view.payload.subscription, null)
    assert.equal(view.payload.state.status, 'none')
    const list = await call('/notice/announcements?state=current', 200, undefined, support)
    assert.deepEqual(list.payload.can, { edit: false })
  })

  await t.test('ตั้งแพ็กเกจใกล้หมดอายุ (อีก 5 วัน) → ขึ้นใน สิ่งที่ต้องทำ · audit ไม่เก็บหมายเหตุ', async () => {
    const set = await call(`/billing/companies/${tenantId}/subscription`, 200, plan(shift(5), null), admin)
    assert.equal(set.payload.subscription.totalFee, '2000.00')
    assert.equal(set.payload.state.status, 'expiring')
    const sent = stub.seen.at(-1)!
    assert.deepEqual([sent.method, sent.path, sent.staff], ['POST', `/admin/tenants/${tenantId}/subscription`, admin.id])
    assert.equal(sent.body!.expectedVersion, null)
    assert.equal(sent.body!.note, leak.secretNote, 'หมายเหตุส่งให้ Core เก็บ')
    const rows = await audits('billing.subscription_set')
    assert.equal(rows.length, 1)
    assert.deepEqual({ ...rows[0].detail, coreRequestId: undefined }, {
      tenantId, tenantCode: 'C000555', planName: 'มาตรฐาน', maxUsers: 5, startsOn: shift(-60), expiresOn: shift(5), totalFee: '2000.00', version: 1,
      reason: 'ตั้งแพ็กเกจตามสัญญา', coreRequestId: undefined,
    })
    assert.equal(JSON.stringify(rows).includes(leak.secretNote), false)
    const items = await todo(owner)
    assert.deepEqual(items.map((i) => [i.key, i.count, i.href, i.level]), [['billing_expiring', 1, '#/billing', 'warn']])
    const attention = await call('/billing/attention', 200, undefined, approver)
    assert.deepEqual(attention.payload.items.map((i: Json) => [i.tenantId, i.status, i.daysLeft, i.activeUsers, i.maxUsers]), [[tenantId, 'expiring', 5, 7, 5]])
    // ผู้ไม่มีสิทธิ์อ่านแพ็กเกจไม่เห็นรายการนี้ใน สิ่งที่ต้องทำ
    assert.deepEqual(await todo(support), [])
  })

  await t.test('ค้างเกิน 30 วัน → ชวนสร้างคำขอระงับ · ระบบไม่ระงับเอง · มีคำขอค้างแล้วไม่ชวนซ้ำ', async () => {
    await call(`/billing/companies/${tenantId}/subscription`, 200, plan(shift(-31), 1), owner)
    const items = await todo(owner)
    assert.deepEqual(items.map((i) => [i.key, i.count, i.level]), [['billing_suspend', 1, 'error']])
    assert.match(items[0].label, /ไม่ระงับเอง/)
    const view = await call(`/billing/companies/${tenantId}`, 200, undefined, admin)
    assert.deepEqual(view.payload.state, { status: 'overdue', daysLeft: null, daysOverdue: 31, suggestSuspension: true })
    assert.deepEqual(view.payload.can, { edit: true, requestSuspension: true })
    assert.equal(view.payload.openSuspensionRequest, false)
    assert.equal(view.payload.usage.overLimit, true, 'ผู้ใช้ 7 เกินสูงสุด 5')
    // ไม่มีคำขอใดถึง Core นอกจากเส้นทางอ่าน/แพ็กเกจ (ไม่มีการระงับ/ตัด session)
    const writes = stub.seen.filter((s) => s.method === 'POST').map((s) => s.path)
    assert.ok(writes.every((p) => /\/subscription$/.test(p)), JSON.stringify(writes))
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM dooldoo_service.admin_request WHERE tenant_id = $1`, [tenantId])).rows[0].n, 0, 'ไม่สร้างคำขอเอง')
    // มีคำขอระงับรออนุมัติ (สร้างโดยคน) → ไม่ชวนซ้ำ · คำขอที่หมดอายุแล้วไม่นับ
    const t0 = await db.query<{ tenant_code: string, tenant_name: string }>('SELECT tenant_code, tenant_name FROM dooldoo.tenant WHERE id = $1', [tenantId])
    const insert = (createdAt: string) => db.query(`INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status, created_at)
      VALUES ('tenant_suspend', $1, $2, $3, 'ค้างชำระ', $4, 'เจ้าหน้าที่', 'pending', $5) RETURNING id`, [tenantId, t0.rows[0].tenant_code, t0.rows[0].tenant_name, admin.id, createdAt])
    const stale = await insert(new Date(Date.now() - 80 * 3_600_000).toISOString())
    assert.equal((await todo(owner))[0]?.key, 'billing_suspend', 'คำขอหมดอายุ (เกิน 72 ชม.) ไม่ซ่อนปุ่ม')
    await db.query(`UPDATE dooldoo_service.admin_request SET status = 'expired' WHERE id = $1`, [stale.rows[0].id])
    await insert(new Date().toISOString())
    assert.deepEqual(await todo(owner), [])
    const after = await call(`/billing/companies/${tenantId}`, 200, undefined, admin)
    assert.equal(after.payload.openSuspensionRequest, true)
    const attention = await call('/billing/attention', 200, undefined, admin)
    assert.equal(attention.payload.items[0].openSuspensionRequest, true)
  })

  await t.test('บันทึกการชำระ → วันหมดอายุเลื่อน · ส่งซ้ำไม่บันทึกซ้ำ · ประวัติ/การชำระกรองด้วย allowlist', async () => {
    const requestKey = randomUUID()
    const body = { paidOn: today, amount: '2000', coversFrom: shift(-30), coversTo: shift(30), note: leak.secretNote, requestKey }
    const paid = await call(`/billing/companies/${tenantId}/payments`, 200, body, admin)
    assert.deepEqual(paid.payload, { paymentId: '1', expiresBefore: shift(-31), expiresAfter: shift(30), replay: false })
    const sent = stub.seen.at(-1)!
    assert.equal(sent.body!.serviceRequestId, requestKey)
    assert.equal('requestKey' in sent.body!, false)
    const again = await call(`/billing/companies/${tenantId}/payments`, 200, body, admin)
    assert.equal(again.payload.replay, true)
    const rows = await audits('billing.payment_record')
    assert.equal(rows.length, 1, 'ส่งซ้ำไม่บันทึก audit ซ้ำ')
    assert.deepEqual({ ...rows[0].detail, coreRequestId: undefined }, {
      tenantId, requestKey, paymentId: '1', amount: '2000', paidOn: today, coversFrom: shift(-30), coversTo: shift(30), expiresBefore: shift(-31), expiresAfter: shift(30),
      coreRequestId: undefined, coreCode: null,
    })
    assert.equal(JSON.stringify(rows).includes(leak.secretNote), false)
    const view = await call(`/billing/companies/${tenantId}`, 200, undefined, approver)
    assert.equal(view.payload.state.status, 'active')
    assert.equal(view.payload.subscription.expiresOn, shift(30))
    assert.deepEqual(Object.keys(view.payload.payments[0]).sort(), ['amount', 'coversFrom', 'coversTo', 'expiresAfter', 'expiresBefore', 'id', 'note', 'paidOn', 'recordedAt', 'recordedBy'])
    assert.equal(view.payload.payments[0].recordedBy, 'เจ้าหน้าที่ billing-admin')
    assert.equal(view.payload.payments[0].amount, '2000.00')
    assert.deepEqual(view.payload.history.map((h: Json) => h.action), ['billing.payment_record'], 'ตัดเหตุการณ์อื่นทิ้ง')
    assert.equal(JSON.stringify(view.payload.history).includes(leak.secretNote), false, 'ประวัติไม่แสดงหมายเหตุจาก detail')
    assert.deepEqual(await todo(owner), [], 'ชำระแล้วหายจาก สิ่งที่ต้องทำ')
  })

  await t.test('ข้อมูลเกิน/ผิด → 400 ไม่ถึง Core · Core 409 → ส่งต่อ + audit _failed', async () => {
    const before = stub.seen.length
    await call(`/billing/companies/${tenantId}/subscription`, 400, { ...plan(shift(10), 2), extra: 1 }, owner)
    await call(`/billing/companies/${tenantId}/payments`, 404, { paidOn: today, amount: '1', coversFrom: today, coversTo: today, requestKey: 'not-uuid' }, owner) // รหัสคำขอผิดรูป = 404 ตามแบบ uuid() เดิม
    await call(`/billing/companies/not-a-uuid`, 404, undefined, owner)
    await call(`/billing/attention?x=1`, 400, undefined, owner)
    await call('/notice/announcements', 400, { title: 'x', requestKey: randomUUID(), html: '<b>' }, owner)
    assert.equal(stub.seen.length, before)
    stub.control.status = 409
    await call(`/billing/companies/${tenantId}/subscription`, 409, plan(shift(10), 1), owner)
    stub.control.status = 200
    assert.deepEqual((await audits('billing.subscription_set_failed')).map((r) => [r.staff_id, r.detail.status]), [[ownerId, 409]])
  })

  await t.test('ประกาศ: สร้าง (ข้อความล้วน ส่งตามที่พิมพ์) · audit ไม่เก็บเนื้อความ · ยกเลิก · ยกเลิกซ้ำ 409', async () => {
    const xss = `<script>alert(1)</script>\n${leak.body}`
    const requestKey = randomUUID()
    const input = { title: 'ปิดปรับปรุงระบบคืนนี้', body: xss, level: 'maintenance', startsAt: new Date().toISOString(), endsAt: new Date(Date.now() + DAY).toISOString(),
      audience: 'tenants', tenantIds: [tenantId], reason: 'แจ้งลูกค้าล่วงหน้า', requestKey }
    const created = await call('/notice/announcements', 200, input, admin)
    assert.equal(created.payload.announcement.body, xss, 'ส่งกลับตามตัวอักษร (หน้าจอแสดงเป็น text)')
    assert.equal(stub.seen.at(-1)!.body!.serviceRequestId, requestKey)
    assert.deepEqual(stub.seen.at(-1)!.body!.tenantIds, [tenantId])
    const replay = await call('/notice/announcements', 200, input, admin)
    assert.equal(replay.payload.replay, true)
    const rows = await audits('notice.create')
    assert.equal(rows.length, 1)
    assert.equal(rows[0].detail.level, 'maintenance')
    assert.equal(rows[0].detail.tenantCount, 1)
    assert.equal(rows[0].detail.bodyLength, xss.length)
    assert.equal(JSON.stringify(rows).includes(leak.body), false)
    assert.equal(JSON.stringify(rows).includes('<script>'), false)
    const list = await call('/notice/announcements?state=current', 200, undefined, support)
    assert.deepEqual(list.payload.items.map((n: Json) => [n.title, n.state, n.createdBy]), [['ปิดปรับปรุงระบบคืนนี้', 'active', 'เจ้าหน้าที่ billing-admin']])
    const companies = await call('/notice/companies', 200, undefined, admin)
    assert.ok(companies.payload.companies.some((c: Json) => c.tenantId === tenantId))
    const id = created.payload.announcement.id
    await call(`/notice/announcements/${id}/cancel`, 403, { reason: 'x' }, support)
    await call(`/notice/announcements/${id}/cancel`, 200, { reason: 'ปรับปรุงเสร็จก่อนกำหนด' }, owner)
    await call(`/notice/announcements/${id}/cancel`, 409, { reason: 'ซ้ำ' }, owner)
    assert.deepEqual((await audits('notice.cancel')).map((r) => [r.staff_id, r.detail.announcementId]), [[ownerId, id]])
    assert.deepEqual((await audits('notice.cancel_denied')).map((r) => r.staff_id), [support.id])
    assert.deepEqual((await audits('notice.cancel_failed')).map((r) => r.detail.status), [409])
    const current = await call('/notice/announcements?state=current', 200, undefined, owner)
    assert.deepEqual(current.payload.items, [], 'ยกเลิกแล้วหายจากรายการที่กำลังแสดง')
  })

  await t.test('ไม่มี token เลขบัญชี หรือข้อมูลเกินในคำตอบ/log', () => {
    const everything = JSON.stringify(responses) + logLines.join('\n')
    for (const token of tokens.keys()) assert.equal(everything.includes(token), false, 'พบ session token')
    assert.equal(everything.includes(leak.bank), false, 'พบเลขบัญชีที่ Core ส่งเกินมา')
    assert.equal(logLines.join('\n').includes(leak.secretNote), false, 'log ไม่มีเนื้อหา')
  })
})
