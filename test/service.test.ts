import assert from 'node:assert/strict'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer } from 'node:net'
import test from 'node:test'
import type { AddressInfo } from 'node:net'
import type { Database } from '../src/db.ts'
import { openDatabase, resolveDatabaseUrl } from '../src/db-target.ts'
import { createService } from '../src/server.ts'

test('ตัวเลือกฐานข้อมูลใช้ URL ทดสอบเท่านั้นและปฏิเสธฐานเดียวกับ production', () => {
  const production = 'postgresql://prod:prodpass@db.project.supabase.co/postgres'
  assert.throws(() => resolveDatabaseUrl('test', { DATABASE_URL: production }), /DATABASE_URL_TEST/)
  assert.throws(() => resolveDatabaseUrl('test', {
    DATABASE_URL: production,
    DATABASE_URL_TEST: 'postgresql://staff.project:testpass@pooler.supabase.com/postgres',
  }), /ฐานทดสอบต้องแยก/)
  assert.throws(() => resolveDatabaseUrl('production', { DATABASE_URL: production, NODE_ENV: 'development' }), /ฐานจริง/)
  const testUrl = 'postgresql://staff:testpass@localhost/dooldoo_test'
  assert.equal(resolveDatabaseUrl('test', { DATABASE_URL: production, DATABASE_URL_TEST: testUrl }), testUrl)
})

test('คอนโซลผู้ให้บริการบน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  let app: Server | undefined
  // ประวัติของ core ห้ามลบ ใช้ rollback เก็บกวาดทั้งบริษัท บัญชี และประวัติทดสอบ
  t.after(async () => {
    try {
      if (app?.listening) await new Promise<void>((resolve) => app!.close(() => resolve()))
      await client.query('ROLLBACK')
    } finally {
      client.release()
      await pool.end()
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
  assert.equal((await db.query('SELECT 1 FROM dooldoo_service.staff LIMIT 1')).rowCount, 0, 'ทดสอบ first-run บนฐานที่ยังไม่มีบัญชี')

  const available = createServer().listen(0, '127.0.0.1')
  await once(available, 'listening')
  const { port } = available.address() as AddressInfo
  await new Promise<void>((resolve) => available.close(() => resolve()))
  const origin = `http://127.0.0.1:${port}`
  const setupToken = randomBytes(32).toString('hex')
  app = createService(db, { origin, setupToken }).listen(port, '127.0.0.1')
  await once(app, 'listening')

  const digits = randomInt(900000, 999999)
  const tenant = (await client.query(
    'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
    [`C${digits}`, 'บริษัททดสอบ SVC-01', `tenant${digits}`],
  )).rows[0].id as string
  const ownerDetails = { username: 'test-owner', displayName: 'เจ้าของทดสอบ', password: randomBytes(18).toString('hex') }
  const staffDetails = { username: 'test-staff', displayName: 'เจ้าหน้าที่ทดสอบ', password: randomBytes(18).toString('hex') }
  type BrowserSession = { cookie: string, csrf: string }
  let owner: BrowserSession
  let employee: BrowserSession
  let employeeId: string

  async function request(path: string, status: number, body?: unknown, session?: BrowserSession, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await res.json()
    assert.equal(res.status, status, payload.error)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }

  await t.test('ตั้งค่าได้ครั้งเดียวด้วยโทเคนและเก็บ hash กับ session cookie', async () => {
    assert.equal((await request('/session', 200)).payload.setup, true)
    await request('/dashboard', 401)
    await request('/setup', 403, { ...ownerDetails, token: 'wrong' })
    const { res, payload } = await request('/setup', 200, { ...ownerDetails, token: setupToken })
    const setCookie = res.headers.get('set-cookie') ?? ''
    assert.match(setCookie, /HttpOnly; SameSite=Strict/)
    assert.equal(res.headers.get('x-frame-options'), 'DENY')
    assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/)
    assert.equal(payload.staff.role, 'owner')
    assert.ok(!('password_hash' in payload.staff))
    owner = { cookie: setCookie.split(';')[0], csrf: payload.csrf }
    assert.equal((await request('/session', 200, undefined, owner)).payload.staff.username, ownerDetails.username)
    const saved = (await db.query('SELECT password_hash FROM dooldoo_service.staff WHERE username = $1', [ownerDetails.username])).rows[0].password_hash
    assert.match(saved, /^[0-9a-f]{32}:[0-9a-f]{128}$/)
    assert.notEqual(saved, ownerDetails.password)
    assert.equal((await request('/session', 200)).payload.setup, false)
    await request('/setup', 409, { ...ownerDetails, username: 'other-owner', token: setupToken })
  })

  await t.test('ตรวจ CSRF จำกัดสิทธิ์เจ้าของและออก session แยกให้เจ้าหน้าที่', async () => {
    await request('/staff', 403, staffDetails, owner, { Origin: 'https://example.invalid' })
    await request('/staff', 403, staffDetails, owner, { 'X-CSRF-Token': '' })
    const { payload } = await request('/staff', 200, staffDetails, owner)
    employeeId = payload.id
    const login = await request('/login', 200, staffDetails)
    employee = { cookie: login.res.headers.get('set-cookie')!.split(';')[0], csrf: login.payload.csrf }
    await request('/staff', 403, undefined, employee)
    await request('/staff', 403, staffDetails, employee)
    const { companies } = (await request('/dashboard', 200, undefined, employee)).payload
    assert.deepEqual(companies.find((company: { id: string }) => company.id === tenant).modules, {})
  })

  // MOD-HR-1224 HR กับเงินเดือนเป็นโมดูลเสริมเดียว: อนุญาต/ถอนครั้งเดียวเขียนทั้ง hr และ payroll
  const grantedCodes = async () => (await db.query(
    'SELECT module_code FROM dooldoo.tenant_module_entitlement WHERE tenant_id = $1 AND granted ORDER BY module_code', [tenant],
  )).rows.map((r) => r.module_code)

  await t.test('อนุญาต HR ครั้งเดียวได้ทั้ง HR และเงินเดือน ถอนแล้วถอนทั้งคู่ รับรหัสเงินเดือนเดิมเป็นโมดูล HR', async () => {
    const change = (module: string, action: string, note: string, expected: number) =>
      request('/entitlements', expected, { companyId: tenant, module, action, note }, employee)
    await change('hr', 'grant', ' ', 400)
    await change('unknown', 'grant', 'ทดสอบโมดูล', 404)
    await change('hr', 'grant', 'สัญญาบุคคล', 200)
    assert.deepEqual(await grantedCodes(), ['hr', 'payroll'])
    await change('payroll', 'revoke', 'ถอนผ่านรหัสเดิม', 200)
    assert.deepEqual(await grantedCodes(), [])
    await change('payroll', 'grant', 'อนุญาตผ่านรหัสเดิม', 200)
    assert.deepEqual(await grantedCodes(), ['hr', 'payroll'])
    await change('hr', 'revoke', 'ครบสัญญา', 200)
    assert.deepEqual(await grantedCodes(), [])
    const rows = (await request(`/companies/${tenant}/history`, 200, undefined, employee)).payload
    assert.deepEqual(rows.map((row: { module_code: string, action: string }) => [row.module_code, row.action]), [
      ['payroll', 'revoke'], ['hr', 'revoke'], ['payroll', 'grant'], ['hr', 'grant'],
      ['payroll', 'revoke'], ['hr', 'revoke'], ['payroll', 'grant'], ['hr', 'grant'],
    ])
    assert.equal(rows[0].note, 'ครบสัญญา')
    assert.equal(rows[1].note, 'ครบสัญญา')
    assert.equal(rows[1].actor, staffDetails.displayName)
    const audits = await db.query(
      'SELECT action, detail FROM dooldoo_service.audit WHERE detail->>\'tenant\' = $1 ORDER BY id', [tenant],
    )
    assert.deepEqual(audits.rows.map((r) => r.action), ['grant', 'revoke', 'grant', 'revoke'], 'audit เหตุการณ์เดียวต่อการกดหนึ่งครั้ง')
    for (const row of audits.rows) {
      assert.equal(row.detail.module, 'hr')
      assert.deepEqual(row.detail.includes, ['hr', 'payroll'])
    }
    const { companies } = (await request('/dashboard', 200, undefined, employee)).payload
    assert.deepEqual(companies.find((company: { id: string }) => company.id === tenant).modules, { hr: false })
    const company = (await request(`/companies/${tenant}`, 200, undefined, employee)).payload
    assert.deepEqual(company.modules.map((m: { module_code: string }) => m.module_code), ['hr'], 'หน้าบริษัทแสดงโมดูล HR แถวเดียว')
  })

  await t.test('อนุมัติคำขอเงินเดือนได้ทั้ง HR และเงินเดือน ปิดคำขอทั้งสองรหัส และปฏิเสธคำขอเก็บหมายเหตุใน audit', async () => {
    const insert = (module: string) => db.query(
      'INSERT INTO dooldoo.module_access_request (tenant_id, module_code) VALUES ($1, $2) RETURNING id', [tenant, module],
    )
    const pending = (await insert('transportation')).rows[0].id
    const payrollRequest = (await insert('payroll')).rows[0].id
    const hrRequest = (await insert('hr')).rows[0].id
    const { requests } = (await request('/dashboard', 200, undefined, employee)).payload
    const mine = requests.filter((entry: { tenant_id: string }) => entry.tenant_id === tenant)
    assert.deepEqual(mine.map((entry: { module_code: string }) => entry.module_code).sort(), ['hr', 'transportation'], 'คำขอ hr/payroll แสดงเป็นโมดูล HR รายการเดียว')
    // ในธุรกรรมเดียว requested_at เท่ากัน รายการที่แสดงเป็นคำขอใดคำขอหนึ่งของโมดูล HR
    assert.ok([payrollRequest, hrRequest].includes(mine.find((entry: { module_code: string }) => entry.module_code === 'hr').id))
    const detail = (await request(`/companies/${tenant}`, 200, undefined, employee)).payload
    assert.deepEqual(detail.requests.map((entry: { module_code: string }) => entry.module_code).sort(), ['hr', 'transportation'])
    await request('/requests/' + payrollRequest, 200, { decision: 'approve', note: 'ตรวจสัญญาแล้ว' }, employee)
    assert.deepEqual(await grantedCodes(), ['hr', 'payroll'])
    await request('/requests/' + hrRequest, 409, { decision: 'approve', note: 'กดซ้ำ' }, employee)
    await request('/requests/' + pending, 200, { decision: 'reject', note: 'รอสัญญาขนส่ง' }, employee)
    await request('/requests/' + pending, 409, { decision: 'approve', note: 'กดซ้ำ' }, employee)
    const states = await db.query(
      'SELECT module_code, status, decided_by FROM dooldoo.module_access_request WHERE tenant_id = $1 ORDER BY module_code', [tenant],
    )
    assert.deepEqual(states.rows.map((r) => [r.module_code, r.status, r.decided_by]), [
      ['hr', 'approved', staffDetails.displayName], ['payroll', 'approved', staffDetails.displayName],
      ['transportation', 'rejected', staffDetails.displayName],
    ])
    const audits = await db.query(
      'SELECT action, staff_name, detail FROM dooldoo_service.audit WHERE detail->>\'tenant\' = $1 ORDER BY id', [tenant],
    )
    assert.deepEqual(audits.rows.map((r) => r.action), ['grant', 'revoke', 'grant', 'revoke', 'grant', 'approve', 'approve', 'reject'])
    assert.ok(audits.rows.every((r) => r.staff_name === staffDetails.displayName))
    assert.deepEqual(audits.rows[4].detail.includes, ['hr', 'payroll'])
    assert.ok(audits.rows.slice(5, 7).every((r) => r.detail.module === 'hr'))
    assert.deepEqual(audits.rows.slice(5, 7).map((r) => r.detail.request).sort(), [hrRequest, payrollRequest].sort())
    assert.equal(audits.rows[7].detail.note, 'รอสัญญาขนส่ง')
    assert.equal((await request('/dashboard', 200, undefined, employee)).payload.requests
      .filter((entry: { tenant_id: string }) => entry.tenant_id === tenant).length, 0)
  })

  await t.test('เจ้าของปิดบัญชีแล้ว session ใช้ไม่ได้ และ logout ยกเลิก cookie', async () => {
    await request('/staff/' + employeeId + '/disable', 200, {}, owner)
    await request('/dashboard', 401, undefined, employee)
    await request('/login', 401, staffDetails)
    const { res } = await request('/logout', 200, {}, owner)
    assert.match(res.headers.get('set-cookie') ?? '', /Max-Age=0/)
    await request('/dashboard', 401, undefined, owner)
  })

  await t.test('จำกัดจำนวนครั้งที่ลองเข้าสู่ระบบ', async () => {
    const body = { username: 'unknown', password: 'incorrect' }
    for (let attempt = 0; attempt < 15; attempt++) await request('/login', 401, body)
    const { res } = await request('/login', 429, body)
    assert.ok(res.headers.has('retry-after'))
  })
})
