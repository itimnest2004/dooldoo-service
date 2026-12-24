import assert from 'node:assert/strict'
import { randomBytes, randomInt, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import { hasPermission } from '../src/auth.ts'
import { permissionList, requireActiveStaff } from '../src/admin.ts'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { HttpError } from '../src/input.ts'
import { createService } from '../src/server.ts'

// CON-ADMIN (CON-1223) คอนโซลผู้ให้บริการ: หน้าแรกสรุป รายละเอียดบริษัท ค้น audit จัดการเจ้าหน้าที่ (สิทธิ์/ระงับ/เปิดใหม่/รีเซ็ตรหัส)
// ทุกอย่างอยู่ในธุรกรรมเดียวที่ rollback เมื่อจบ (แบบเดียวกับ service.test.ts)

test('CON-ADMIN หน่วย: รายการสิทธิ์และ guard รหัสผ่าน', () => {
  assert.deepEqual(permissionList(['support_approver', 'support']), ['support', 'support_approver'])
  assert.deepEqual(permissionList([]), [])
  for (const bad of [['admin'], 'support', [1], ['support', 'support', 'support'], null]) {
    assert.throws(() => permissionList(bad), (err: unknown) => err instanceof HttpError && err.status === 400)
  }
  assert.equal(hasPermission({ permissions: ['support'] }, 'support'), true)
  assert.equal(hasPermission({ permissions: ['support'] }, 'support_approver'), false)
  assert.equal(hasPermission({}, 'support'), false)
  assert.doesNotThrow(() => requireActiveStaff({ password_must_change: false }, 'GET', '/api/audit'))
  assert.doesNotThrow(() => requireActiveStaff({ password_must_change: true }, 'POST', '/api/password'))
  assert.doesNotThrow(() => requireActiveStaff({ password_must_change: true }, 'POST', '/api/logout'))
  assert.throws(() => requireActiveStaff({ password_must_change: true }, 'GET', '/api/dashboard'), (err: unknown) => err instanceof HttpError && err.status === 403)
  assert.throws(() => requireActiveStaff({ password_must_change: true }, 'POST', '/api/entitlements'), (err: unknown) => err instanceof HttpError && err.status === 403)
})

test('CON-ADMIN คอนโซลผู้ให้บริการบน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  let app: Server | undefined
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
  assert.equal((await db.query('SELECT 1 FROM dooldoo_service.staff LIMIT 1')).rowCount, 0, 'ต้องใช้ฐานที่ยังไม่มีบัญชีคอนโซล')

  const available = createServer().listen(0, '127.0.0.1')
  await once(available, 'listening')
  const { port } = available.address() as AddressInfo
  await new Promise<void>((resolve) => available.close(() => resolve()))
  const origin = `http://127.0.0.1:${port}`
  const setupToken = randomBytes(32).toString('hex')
  app = createService(db, { origin, setupToken }).listen(port, '127.0.0.1')
  await once(app, 'listening')

  const digits = randomInt(900000, 999999)
  const tenantA = (await client.query(
    'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
    [`C${digits}`, 'บริษัททดสอบ CON-ADMIN เอ', `tenant${digits}`],
  )).rows[0].id as string
  const tenantB = (await client.query(
    'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
    [`C${digits + 1}`, 'บริษัททดสอบ CON-ADMIN บี', `tenant${digits + 1}`],
  )).rows[0].id as string

  type BrowserSession = { cookie: string, csrf: string }
  async function request(path: string, status: number, body?: unknown, session?: BrowserSession) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, {
      method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body),
    })
    const payload = await res.json()
    assert.equal(res.status, status, `${path}: ${payload.error ?? ''}`)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const sessionOf = (res: Response, payload: { csrf: string }) => ({ cookie: res.headers.get('set-cookie')!.split(';')[0], csrf: payload.csrf })
  async function login(username: string, password: string) {
    const { res, payload } = await request('/login', 200, { username, password })
    return { session: sessionOf(res, payload), staff: payload.staff }
  }

  const ownerPassword = randomBytes(18).toString('hex')
  // รหัสผิด/รหัสใหม่สุ่มทุกรอบ ไม่มีรหัสตายตัวในไฟล์ (gitleaks)
  const wrongPassword = randomBytes(12).toString('hex')
  const nextPassword = randomBytes(12).toString('hex')
  const setup = await request('/setup', 200, { username: 'con-owner', displayName: 'เจ้าของ CON', password: ownerPassword, token: setupToken })
  const owner = sessionOf(setup.res, setup.payload)
  const ownerId = setup.payload.staff.id as string
  assert.deepEqual(setup.payload.staff.permissions, [])
  assert.equal(setup.payload.staff.password_must_change, false)

  const employeePassword = randomBytes(18).toString('hex')
  const employeeId = (await request('/staff', 200, { username: 'con-staff', displayName: 'เจ้าหน้าที่ CON', password: employeePassword }, owner)).payload.id as string
  const secondId = (await request('/staff', 200, { username: 'con-staff2', displayName: 'เจ้าหน้าที่สอง', password: randomBytes(18).toString('hex') }, owner)).payload.id as string
  let employee = (await login('con-staff', employeePassword)).session

  await t.test('เจ้าหน้าที่ทั่วไปไม่มีสิทธิ์ส่วนของเจ้าของ = 403 และไม่เห็นข้อมูลเฉพาะเจ้าของ', async () => {
    await request('/audit', 403, undefined, employee)
    await request('/staff', 403, undefined, employee)
    await request(`/staff/${secondId}/permissions`, 403, { permissions: ['support'] }, employee)
    await request(`/staff/${secondId}/reset-password`, 403, {}, employee)
    await request(`/staff/${secondId}/enable`, 403, {}, employee)
    await request(`/staff/${secondId}/rename`, 403, { displayName: 'x' }, employee)
    await request(`/staff/${secondId}/disable`, 403, {}, employee)
    const overview = (await request('/overview', 200, undefined, employee)).payload
    assert.ok(overview.companies >= 2)
    assert.ok(!('staff' in overview) && !('drafts' in overview) && !('recent' in overview))
    const detail = (await request(`/companies/${tenantA}`, 200, undefined, employee)).payload
    assert.equal(detail.company.tenant_code, `C${digits}`)
    assert.ok(!('drafts' in detail))
    // ไม่ login = 401
    await request('/overview', 401)
    await request(`/companies/${tenantA}`, 401)
    await request('/audit', 401)
  })

  await t.test('หน้าแรกสรุปและรายละเอียดบริษัทอ่านจากทะเบียน/สิทธิ์โมดูล', async () => {
    await request('/entitlements', 200, { companyId: tenantA, module: 'hr', action: 'grant', note: 'เปิด HR ทดสอบ' }, owner)
    await client.query('INSERT INTO dooldoo.module_access_request (tenant_id, module_code, message) VALUES ($1, $2, $3)', [tenantB, 'transportation', 'ขอใช้ขนส่ง'])
    const overview = (await request('/overview', 200, undefined, owner)).payload
    assert.ok(overview.modules.hr >= 1)
    assert.ok(overview.openRequests >= 1)
    assert.ok(overview.createdAt[tenantA], 'มีวันที่สร้างบริษัท')
    assert.ok(overview.newCompanies30d >= 2)
    assert.equal(overview.staff.active, 3)
    assert.equal(overview.staff.support, 0)
    assert.ok(Array.isArray(overview.recent) && overview.recent.some((row: { action: string }) => row.action === 'grant'))

    const a = (await request(`/companies/${tenantA}`, 200, undefined, owner)).payload
    assert.equal(a.company.tenant_name, 'บริษัททดสอบ CON-ADMIN เอ')
    assert.ok(a.company.created_at)
    assert.deepEqual(a.modules.map((m: { module_code: string, granted: boolean }) => [m.module_code, m.granted]), [['hr', true]])
    assert.equal(a.modules[0].granted_by, 'เจ้าของ CON')
    assert.deepEqual(a.drafts, [])
    const b = (await request(`/companies/${tenantB}`, 200, undefined, owner)).payload
    assert.equal(b.requests.length, 1)
    assert.equal(b.requests[0].module_code, 'transportation')
    await request(`/companies/${randomUUID()}`, 404, undefined, owner)
    await request('/companies/not-a-uuid', 404, undefined, owner)
  })

  await t.test('สิทธิ์ support/support_approver: เจ้าของตั้งได้ ตรวจค่า และบันทึก audit', async () => {
    await request(`/staff/${employeeId}/permissions`, 400, { permissions: ['admin'] }, owner)
    await request(`/staff/${employeeId}/permissions`, 400, { permissions: 'support' }, owner)
    await request(`/staff/${randomUUID()}/permissions`, 404, { permissions: [] }, owner)
    const set = (await request(`/staff/${employeeId}/permissions`, 200, { permissions: ['support_approver', 'support'] }, owner)).payload
    assert.deepEqual(set.permissions, ['support', 'support_approver'])
    assert.deepEqual((await request('/session', 200, undefined, employee)).payload.staff.permissions, ['support', 'support_approver'])
    const list = (await request('/staff', 200, undefined, owner)).payload as { id: string, permissions: string[], password_hash?: string }[]
    assert.deepEqual(list.find((row) => row.id === employeeId)!.permissions, ['support', 'support_approver'])
    assert.ok(list.every((row) => !('password_hash' in row)))
    const entry = (await db.query(`SELECT detail FROM dooldoo_service.audit WHERE action = 'staff_permissions' ORDER BY id DESC LIMIT 1`)).rows[0].detail
    assert.deepEqual(entry.before, [])
    assert.deepEqual(entry.after, ['support', 'support_approver'])
    // DB กันค่าที่ไม่รู้จักแม้เขียนตรง
    await assert.rejects(db.transaction((tx) => tx.query(`UPDATE dooldoo_service.staff SET permissions = '{root}' WHERE id = $1`, [employeeId])), /staff_permissions_known/)
    assert.equal((await request('/overview', 200, undefined, owner)).payload.staff.support, 1)
  })

  await t.test('ระงับแล้วเปิดใหม่: session เดิมตาย เปิดใหม่ล็อกอินได้ แก้สิทธิ์ตอนระงับไม่ได้', async () => {
    await request(`/staff/${secondId}/disable`, 200, {}, owner)
    await request(`/staff/${secondId}/permissions`, 409, { permissions: ['support'] }, owner)
    await request('/login', 401, { username: 'con-staff2', password: wrongPassword })
    await request(`/staff/${secondId}/enable`, 200, {}, owner)
    await request(`/staff/${secondId}/enable`, 404, {}, owner)
    await request(`/staff/${ownerId}/enable`, 404, {}, owner)
    await request(`/staff/${secondId}/rename`, 200, { displayName: 'เจ้าหน้าที่สอง (แก้ชื่อ)' }, owner)
    await request(`/staff/${secondId}/rename`, 400, { displayName: '' }, owner)
    const list = (await request('/staff', 200, undefined, owner)).payload as { id: string, display_name: string, disabled_at: string | null }[]
    const row = list.find((item) => item.id === secondId)!
    assert.equal(row.disabled_at, null)
    assert.equal(row.display_name, 'เจ้าหน้าที่สอง (แก้ชื่อ)')
    const actions = (await db.query(`SELECT action FROM dooldoo_service.audit WHERE detail->>'staff' = $1 ORDER BY id`, [secondId])).rows.map((r) => r.action)
    assert.deepEqual(actions, ['add_staff', 'disable_staff', 'enable_staff', 'rename_staff'])
  })

  await t.test('รีเซ็ตรหัสผ่านแบบปลอดภัย: รหัสชั่วคราวครั้งเดียว ยกเลิก session บังคับตั้งรหัสใหม่', async () => {
    await request(`/staff/${ownerId}/reset-password`, 409, {}, owner)
    const { temporaryPassword } = (await request(`/staff/${employeeId}/reset-password`, 200, {}, owner)).payload
    assert.match(temporaryPassword, /^[A-Za-z0-9_-]{20}$/)
    // session เดิมตายทันที รหัสเดิมใช้ไม่ได้
    await request('/overview', 401, undefined, employee)
    await request('/login', 401, { username: 'con-staff', password: employeePassword })
    const temp = await login('con-staff', temporaryPassword)
    assert.equal(temp.staff.password_must_change, true)
    employee = temp.session
    assert.equal((await request('/session', 200, undefined, employee)).payload.staff.password_must_change, true)
    // ทุกเส้นทางอื่นถูกกันจนกว่าจะตั้งรหัสใหม่
    for (const path of ['/overview', '/dashboard', `/companies/${tenantA}`, `/provision/tenants/${tenantA}/members`]) {
      assert.match((await request(path, 403, undefined, employee)).payload.error, /ตั้งรหัสผ่านใหม่/)
    }
    await request('/entitlements', 403, { companyId: tenantA, module: 'transportation', action: 'grant', note: 'x' }, employee)
    await request('/provision/drafts', 403, { operation: 'create_tenant' }, employee)
    await request('/password', 403, { currentPassword: wrongPassword, newPassword: nextPassword }, employee)
    await request('/password', 400, { currentPassword: temporaryPassword, newPassword: temporaryPassword }, employee)
    await request('/password', 400, { currentPassword: temporaryPassword, newPassword: 'short' }, employee)
    const other = (await login('con-staff', temporaryPassword)).session
    const newPassword = randomBytes(18).toString('hex')
    await request('/password', 200, { currentPassword: temporaryPassword, newPassword }, employee)
    // session ปัจจุบันใช้ต่อได้ session อื่นของตัวเองถูกยกเลิก
    await request('/overview', 200, undefined, employee)
    await request('/overview', 401, undefined, other)
    await request('/login', 401, { username: 'con-staff', password: temporaryPassword })
    assert.equal((await login('con-staff', newPassword)).staff.password_must_change, false)
    // ไม่มีรหัสในบันทึก audit
    const audits = (await db.query(`SELECT detail::text AS d FROM dooldoo_service.audit`)).rows.map((r) => r.d).join('\n')
    assert.ok(!audits.includes(temporaryPassword) && !audits.includes(newPassword))
    // ระงับแล้วรีเซ็ตไม่ได้
    await request(`/staff/${secondId}/disable`, 200, {}, owner)
    await request(`/staff/${secondId}/reset-password`, 409, {}, owner)
    // เจ้าของเปลี่ยนรหัสตัวเองได้
    await request('/password', 200, { currentPassword: ownerPassword, newPassword: randomBytes(18).toString('hex') }, owner)
  })

  await t.test('ค้น audit รวมคอนโซลกับ provision: กรอง แบ่งหน้า และตรวจค่าป้อน', async () => {
    const draft = (await db.query(
      `INSERT INTO dooldoo_service.provision_draft (operation, tenant_id, tenant_label, approval_id, idempotency_key, confirmation_ref, reason, payload,
         status, requested_by, requested_by_name, expires_at)
       VALUES ('assign_super_user', $1, 'บริษัททดสอบ CON-ADMIN เอ', $2, $3, $4, 'ทดสอบ', '{}', 'drafted', $5, 'เจ้าของ CON', now() + interval '1 day') RETURNING id`,
      [tenantA, randomUUID(), randomUUID(), randomUUID(), ownerId],
    )).rows[0].id
    await db.query(
      `INSERT INTO dooldoo_service.provision_audit (draft_id, staff_id, staff_name, action, tenant_id, outcome, core_request_id, detail)
       VALUES ($1, $2, 'เจ้าของ CON', 'draft_created', $3, 'drafted', 'req-con-admin-1', '{}')`, [draft, ownerId, tenantA],
    )
    const byTenant = (await request(`/audit?tenant=${tenantA}`, 200, undefined, owner)).payload
    assert.ok(byTenant.items.some((i: { source: string, action: string }) => i.source === 'provision' && i.action === 'draft_created'))
    assert.ok(byTenant.items.some((i: { source: string, action: string }) => i.source === 'console' && i.action === 'grant'))
    assert.ok(byTenant.items.every((i: { tenant_id: string }) => i.tenant_id === tenantA))
    assert.equal(byTenant.items.find((i: { source: string }) => i.source === 'console').tenant_name, 'บริษัททดสอบ CON-ADMIN เอ')

    const provisionOnly = (await request('/audit?source=provision', 200, undefined, owner)).payload
    assert.ok(provisionOnly.items.length >= 1 && provisionOnly.items.every((i: { source: string }) => i.source === 'provision'))
    assert.equal((await request('/audit?q=req-con-admin-1', 200, undefined, owner)).payload.items.length, 1)
    const byAction = (await request('/audit?action=reset_password', 200, undefined, owner)).payload
    assert.equal(byAction.items.length, 1)
    assert.equal(byAction.items[0].detail.username, 'con-staff')
    const byStaff = (await request(`/audit?staff=${employeeId}`, 200, undefined, owner)).payload
    assert.ok(byStaff.items.length >= 2 && byStaff.items.every((i: { staff_id: string }) => i.staff_id === employeeId))
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Bangkok' }).format(new Date())
    assert.ok((await request(`/audit?from=${today}&to=${today}`, 200, undefined, owner)).payload.items.length >= 10)
    assert.equal((await request('/audit?from=2000-01-01&to=2000-01-02', 200, undefined, owner)).payload.items.length, 0)

    // แบ่งหน้าด้วย cursor ได้ครบไม่ซ้ำ
    const all = (await request('/audit?limit=100', 200, undefined, owner)).payload.items as { source: string, id: string }[]
    const seen: string[] = []
    let cursor: string | null = ''
    for (let guard = 0; guard < 100 && cursor !== null; guard++) {
      const page: { items: { source: string, id: string }[], nextCursor: string | null } = (await request(`/audit?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, 200, undefined, owner)).payload
      seen.push(...page.items.map((i) => `${i.source}:${i.id}`))
      cursor = page.nextCursor
    }
    assert.deepEqual(seen, all.map((i) => `${i.source}:${i.id}`))
    assert.equal(new Set(seen).size, seen.length)

    for (const bad of ['source=x', 'action=DROP', 'staff=1', 'tenant=abc', 'from=2026-13-40', 'from=2026-02-02&to=2026-01-01', 'cursor=bad', `q=${'ก'.repeat(101)}`]) {
      await request(`/audit?${bad}`, 400, undefined, owner)
    }
  })
})
