import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { createServer, type AddressInfo } from 'node:net'
import type { TLSSocket } from 'node:tls'
import test from 'node:test'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { healthView } from '../src/health.ts'
import { createService } from '../src/server.ts'
import { testPki } from './helpers/certs.ts'

// SVC-OPS-1229 แพ็ก 4 แท็บความพร้อม/ตรวจข้อมูลรายบริษัท (Core จำลองแบบ mTLS)
// Core จริงทดสอบแยกที่ Core test/full/menus/svc-ops-1229-pack4.ts (สัญญาเดียวกัน: GET /internal/v1/admin/tenants/{id}/diagnostics)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }
// ข้อมูลที่ Core ห้ามส่ง/หากส่งมา Service ต้องตัดทิ้ง
const leak = { taxId: '0105512345678', partyName: 'ห้างหุ้นส่วนลูกค้าลับ', docNo: 'INV2612-0001', address: '99 ถนนลับ แขวงลับ', schema: 'tenant000001' }

const diagnostics = (tenantId: string, ready = true): Json => ({
  tenantId, tenantCode: 'C000123', tenantName: 'บริษัท ตัวอย่าง จำกัด',
  profile: { companyName: 'บริษัท ตัวอย่าง จำกัด', taxIdMasked: '•••••••••5678', province: 'เชียงใหม่', taxId: leak.taxId, address: leak.address },
  ready, healthy: true, period: { code: '2612', startDate: '2026-12-01', endDate: '2026-12-31', locked: false, schema: leak.schema }, asOf: '2026-12-29',
  items: [
    { key: 'periods', group: 'onboarding', label: 'x', status: 'pass', difference: null, count: 13, value: 13 },
    { key: 'opening_clearing', group: 'onboarding', label: 'x', status: ready ? 'pass' : 'fail', difference: ready ? '0.00' : '1234.56', count: null, value: null, partyName: leak.partyName },
    { key: 'opening_locked', group: 'onboarding', label: 'x', status: ready ? 'pass' : 'fail', difference: null, count: null, value: ready ? 1 : 0 },
    { key: 'trial_balance', group: 'data', label: 'x', status: 'pass', difference: '0.00', count: null, value: null },
    { key: 'stock_issue_cost', group: 'data', label: 'x', status: 'fail', difference: '2.58', count: 1, value: null, docNo: leak.docNo, details: [{ docNo: leak.docNo }] },
    { key: 'close', group: 'close', label: 'x', status: 'warn', difference: null, count: 1, value: null },
    { key: 'close.untagged_bank_statements', group: 'close', label: 'รายการเดินบัญชีธนาคารที่ยังไม่จับคู่', status: 'warn', difference: null, count: 2, value: null, severity: 'warn', drilldown: `/api/x?doc=${leak.docNo}` },
    // ข้อที่ไม่รู้จัก/ผิดรูป ต้องถูกตัดทิ้ง
    { key: 'customer_list', group: 'data', label: leak.partyName, status: 'fail' },
    { key: 'trial_balance', status: 'hacked' },
    { key: 'close.UPPER', status: 'pass' },
  ],
  summary: { pass: 99 }, checkedAt: new Date().toISOString(), durationMs: 321, rows: [{ partyName: leak.partyName }],
})

test('SVC-OPS-1229 แพ็ก 4 กรองคำตอบ Core ด้วย allowlist (ฟังก์ชันบริสุทธิ์)', () => {
  const tenantId = randomUUID()
  const view = healthView(diagnostics(tenantId, false))
  assert.deepEqual(view.items.map((item) => item.key), ['periods', 'opening_clearing', 'opening_locked', 'trial_balance', 'stock_issue_cost', 'close', 'close.untagged_bank_statements'])
  for (const item of view.items) assert.deepEqual(Object.keys(item).sort(), ['count', 'difference', 'group', 'key', 'label', 'severity', 'status', 'value'])
  assert.equal(view.items[1].difference, '1234.56')
  assert.equal(view.items[1].label, 'บัญชีพักยอดยกมาเป็นศูนย์', 'ข้อที่รู้จักใช้ชื่อฝั่ง Service')
  assert.equal(view.items[6].label, 'รายการเดินบัญชีธนาคารที่ยังไม่จับคู่')
  assert.deepEqual(view.summary, { pass: 2, warn: 2, fail: 3, skip: 0, timeout: 0, error: 0 }, 'นับใหม่ฝั่ง Service ไม่เชื่อ summary ของ Core')
  assert.deepEqual(view.profile, { companyName: 'บริษัท ตัวอย่าง จำกัด', taxIdMasked: '•••••••••5678', province: 'เชียงใหม่' })
  assert.deepEqual(view.period, { code: '2612', startDate: '2026-12-01', endDate: '2026-12-31', locked: false })
  const text = JSON.stringify(view)
  for (const value of Object.values(leak)) assert.equal(text.includes(value), false, `พบ ${value}`)
  // Core ส่งเลขภาษีเต็ม/รูปแบบอื่นมาโดยผิดพลาด → ไม่แสดง
  for (const bad of ['0105512345678', '•••5678x', '010551234•••', '•'.repeat(9) + '45678']) {
    assert.equal(healthView({ profile: { taxIdMasked: bad } }).profile!.taxIdMasked, null, bad)
  }
  // ยอดต่างต้องเป็นรูปเงิน · จำนวนต้องเป็นจำนวนเต็มไม่ติดลบ
  const odd = healthView({ items: [{ key: 'trial_balance', status: 'fail', difference: '1e9', count: -1, value: 1.5 }] }).items[0]
  assert.deepEqual([odd.difference, odd.count, odd.value], [null, null, null])
})

test('SVC-OPS-1229 แพ็ก 4 แท็บไม่มีปุ่มสั่งเขียน และเส้นทาง Service มีแต่ GET', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
  const ui = read('../ui/src/company-health.tsx')
  const buttons = [...ui.matchAll(/<button[\s\S]*?<\/button>/g)].map((m) => m[0])
  assert.deepEqual(buttons.map((b) => /ตรวจอีกครั้ง/.test(b) ? 'recheck' : /ลองอีกครั้ง/.test(b) ? 'retry' : b).sort(), ['recheck', 'retry'])
  assert.doesNotMatch(ui, /method:\s*'(POST|PUT|PATCH|DELETE)'|\bpost\(/)
  assert.doesNotMatch(ui.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/ \/\/ .*$/gm, ''), /RBAC|SVC-OPS|OPS-1229|แพ็ก/, 'จอห้ามแสดงรหัสงาน (ยกเว้นคอมเมนต์ในโค้ด)')
  assert.match(ui, /ขอเข้าช่วยเหลือ/)
  const health = read('../src/health.ts')
  const code = health.replace(/^\/\/.*$/gm, '')
  assert.doesNotMatch(code, /\b(POST|DELETE|PUT|PATCH)\b/, 'ไม่มีคำสั่งเขียน')
  assert.doesNotMatch(code, /tenant\d{6}|search_path|FROM\s+tenant|quoteSchema/i, 'Service ไม่อ่านสคีมาบริษัทเอง')
  const routes = [...health.matchAll(/client\(ctx\)\.(\w+)/g)].map((m) => m[1])
  assert.deepEqual([...new Set(routes)], ['adminTenantDiagnostics'])
  const server = read('../src/server.ts')
  const at = server.indexOf("startsWith('/api/health/')")
  assert.ok(at > 0)
  const methods = [...server.slice(0, at).matchAll(/req\.method === '([A-Z]+)'/g)].map((m) => m[1])
  assert.equal(methods.at(-1), 'GET', 'บล็อก /api/health/ ต้องอยู่ใต้ GET')
  assert.equal(server.split("startsWith('/api/health/')").length, 2)
})

async function startDiagStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => string | undefined) {
  const control: { status: number, ready: boolean } = { status: 200, ready: true }
  const seen: { method: string, path: string, staff: string | undefined }[] = []
  const reply = (res: import('node:http').ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    req.resume()
    req.on('end', () => {
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const url = new URL(req.url ?? '/', 'https://core.test')
      const path = url.pathname.replace('/internal/v1', '')
      seen.push({ method: req.method ?? '', path: path + url.search, staff })
      if (!staff) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      const match = /^\/admin\/tenants\/([0-9a-f-]{36})\/diagnostics$/.exec(path)
      if (req.method === 'GET' && match) {
        if (control.status === 503) return reply(res, 503, { error: 'ระบบกำลังตรวจบริษัทอื่นอยู่ ลองใหม่อีกสักครู่', code: 'BUSY' })
        if (control.status !== 200) return reply(res, control.status, { error: 'Core ปฏิเสธ', code: control.status === 429 ? 'RATE_LIMITED' : 'FORBIDDEN' })
        return reply(res, 200, diagnostics(match[1], control.ready))
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return { url: `https://127.0.0.1:${port}`, control, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}

test('SVC-OPS-1229 แพ็ก 4 แท็บความพร้อม/ตรวจข้อมูล บน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, string>()
  const stub = await startDiagStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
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
  const setup = await call('/setup', 200, { username: 'health-owner', displayName: 'เจ้าของ ทดสอบความพร้อม', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  const ownerId = (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'health-owner'`)).rows[0].id as string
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
  const admin = await addStaff('health-admin', ['customer_admin'])
  const adminSupport = await addStaff('health-admin-support', ['customer_admin', 'support'])
  const support = await addStaff('health-support', ['support'])
  const approver = await addStaff('health-approver', ['customer_approver'])
  const plain = await addStaff('health-plain', [])
  const tenantId = randomUUID()
  const audits = async (action: string) => (await client.query(`SELECT staff_id, detail FROM dooldoo_service.audit WHERE action = $1 ORDER BY id`, [action])).rows

  await t.test('เจ้าของ/customer_admin เห็นผลตรวจ ข้อมูลกิจการแบบจำกัด และ audit', async () => {
    const before = stub.seen.length
    const ready = await call(`/health/companies/${tenantId}`, 200, undefined, owner)
    assert.equal(ready.payload.ready, true)
    assert.deepEqual(ready.payload.profile, { companyName: 'บริษัท ตัวอย่าง จำกัด', taxIdMasked: '•••••••••5678', province: 'เชียงใหม่' })
    assert.equal(ready.payload.canSupport, false, 'ปุ่มขอเข้าช่วยเหลือใช้สิทธิ์ support เหมือนแท็บช่วยเหลือ')
    assert.deepEqual(stub.seen.slice(before).map((s) => [s.method, s.path, s.staff]), [['GET', `/admin/tenants/${tenantId}/diagnostics`, ownerId]])
    stub.control.ready = false
    const notReady = await call(`/health/companies/${tenantId.toUpperCase()}`, 200, undefined, admin)
    assert.equal(notReady.payload.ready, false)
    assert.equal(notReady.payload.canSupport, false, 'customer_admin อย่างเดียวไม่เห็นปุ่มขอเข้าช่วยเหลือ')
    assert.deepEqual(notReady.payload.items.find((i: Json) => i.key === 'opening_clearing'), { key: 'opening_clearing', group: 'onboarding', label: 'บัญชีพักยอดยกมาเป็นศูนย์', status: 'fail', difference: '1234.56', count: null, value: null, severity: null })
    assert.equal(stub.seen.at(-1)!.path, `/admin/tenants/${tenantId}/diagnostics`, 'ส่ง uuid ตัวเล็กให้ Core')
    const both = await call(`/health/companies/${tenantId}`, 200, undefined, adminSupport)
    assert.equal(both.payload.canSupport, true)
    stub.control.ready = true
    const rows = await audits('health.check')
    assert.equal(rows.length, 3)
    assert.deepEqual(rows.map((r) => r.staff_id), [ownerId, admin.id, adminSupport.id])
    const detail = rows[1].detail
    assert.deepEqual({ ...detail, coreRequestId: undefined }, {
      tenantId, tenantCode: 'C000123', ready: false, healthy: true, pass: 2, warn: 2, fail: 3, skip: 0, timeout: 0, error: 0,
      failed: ['opening_clearing', 'opening_locked', 'stock_issue_cost', 'close', 'close.untagged_bank_statements'], coreRequestId: undefined, coreCode: null,
    })
    assert.match(detail.coreRequestId, /^[0-9a-f-]{36}$/)
    assert.doesNotMatch(JSON.stringify(rows), /1234\.56|5678|เชียงใหม่|ตัวอย่าง/, 'audit ไม่เก็บยอดเงิน/ข้อมูลกิจการ')
  })

  await t.test('สิทธิ์อื่นถูกปฏิเสธก่อนถึง Core และบันทึก audit', async () => {
    const before = stub.seen.length
    for (const session of [support, approver, plain]) await call(`/health/companies/${tenantId}`, 403, undefined, session)
    await call(`/health/companies/${tenantId}`, 401)
    assert.equal(stub.seen.length, before, 'ไม่ส่งคำขอถึง Core')
    const rows = await audits('health.check_denied')
    assert.deepEqual(rows.map((r) => [r.staff_id, r.detail.tenantId]), [[support.id, tenantId], [approver.id, tenantId], [plain.id, tenantId]])
  })

  await t.test('Core ปฏิเสธ/จำกัดอัตรา → ส่งต่อสถานะและบันทึก check_failed', async () => {
    stub.control.status = 403
    await call(`/health/companies/${tenantId}`, 403, undefined, owner)
    stub.control.status = 429
    await call(`/health/companies/${tenantId}`, 429, undefined, admin)
    // FIX-SEC4 M2: Core กำลังตรวจบริษัทอื่นเต็มจำนวน → 503 ข้อความไทยตรง ๆ (ไม่ใช่ "เชื่อมต่อไม่ได้" ไม่มีรหัสภาษาอังกฤษ)
    stub.control.status = 503
    const busy = await call(`/health/companies/${tenantId}`, 503, undefined, admin)
    assert.equal(busy.payload.error, 'ระบบกำลังตรวจบริษัทอื่นอยู่ ลองใหม่อีกสักครู่')
    stub.control.status = 200
    const rows = await audits('health.check_failed')
    assert.deepEqual(rows.map((r) => [r.staff_id, r.detail.status]), [[ownerId, 403], [admin.id, 429], [admin.id, 503]])
  })

  await t.test('ตรวจพารามิเตอร์ และไม่มีเส้นทางเขียน', async () => {
    const before = stub.seen.length
    await call('/health/companies/not-a-uuid', 404, undefined, owner)
    await call(`/health/companies/${tenantId}?x=1`, 400, undefined, owner)
    await call(`/health/companies/${tenantId}/extra`, 404, undefined, owner)
    await call('/health/companies', 404, undefined, owner)
    assert.equal(stub.seen.length, before)
    const post = await fetch(origin + `/api/health/companies/${tenantId}`, { method: 'POST', headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf, 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' }, body: '{}' })
    assert.ok(post.status === 404 || post.status === 405, `POST = ${post.status}`)
    assert.equal(stub.seen.length, before)
  })

  await t.test('ไม่มี token เลขภาษีเต็ม ชื่อคู่ค้า เลขเอกสาร หรือที่อยู่ ในคำตอบ/log', () => {
    const everything = JSON.stringify(responses) + logLines.join('\n')
    for (const token of tokens.keys()) assert.equal(everything.includes(token), false, 'พบ session token')
    for (const value of Object.values(leak)) assert.equal(everything.includes(value), false, `พบ ${value}`)
  })
})
