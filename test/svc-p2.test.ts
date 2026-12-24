import assert from 'node:assert/strict'
import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import type { Server } from 'node:http'
import { createServer, type AddressInfo } from 'node:net'
import test from 'node:test'
import type { Database } from '../src/db.ts'
import { openDatabase } from '../src/db-target.ts'
import { HttpError } from '../src/input.ts'
import { csvCell, EXPORT_MAX_ROWS, exportFilters } from '../src/report-export.ts'
import { createService } from '../src/server.ts'

// SVC-P2 ส่งออกรายงานบันทึกการทำงานเป็น CSV: สิทธิ์เดิมของหน้า (เจ้าของ) ตัวกรองเดียวกับหน้าจอ ไม่มีข้อมูลลับ บันทึก audit ผู้ส่งออก
// ธุรกรรมเดียว rollback เมื่อจบ (แบบเดียวกับ con-admin.test.ts) รหัสผ่าน/ค่าลับสุ่มตอนรัน

test('SVC-P2 หน่วย: ตัวกรองส่งออกและการกันสูตรใน CSV', () => {
  assert.equal(csvCell('ปกติ'), '"ปกติ"')
  assert.equal(csvCell('มี "คำพูด"'), '"มี ""คำพูด"""')
  for (const bad of ['=1+1', '+SUM(A1)', '-2', '@cmd', '\tx', '\rx']) assert.equal(csvCell(bad), `"'${bad.replace(/"/g, '""')}"`)
  assert.equal(csvCell(null), '""')
  assert.equal(exportFilters({ action: ' grant ', q: '', source: undefined }).toString(), 'action=grant')
  for (const bad of [{ limit: '5' }, { cursor: 'x' }, { action: 1 }, { q: 'x'.repeat(201) }]) {
    assert.throws(() => exportFilters(bad as Record<string, unknown>), (err: unknown) => err instanceof HttpError && err.status === 400)
  }
})

test('SVC-P2 ส่งออกบันทึกการทำงานบน PostgreSQL test', async (t) => {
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
  const transactionSql: string[] = []
  const db: Database = {
    query: client.query.bind(client),
    async transaction(work) {
      await client.query('SAVEPOINT service_request')
      try {
        // รอบ 2 (P2-04) จด SQL ที่เส้นทางยิงในธุรกรรม เพื่อตรวจว่าอ่าน session แบบล็อกแถวบัญชี (FOR SHARE OF a) เหมือนคำขอเขียนอื่น
        const result = await work({ query: ((text: unknown, ...rest: unknown[]) => {
          if (typeof text === 'string') transactionSql.push(text)
          return (client.query as (...args: unknown[]) => unknown)(text, ...rest)
        }) as typeof client.query })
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

  type BrowserSession = { cookie: string, csrf: string }
  async function call(path: string, body?: unknown, session?: BrowserSession, csrf = session?.csrf) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    return fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  async function json(path: string, status: number, body?: unknown, session?: BrowserSession) {
    const res = await call(path, body, session)
    const payload = await res.json()
    assert.equal(res.status, status, `${path}: ${payload.error ?? ''}`)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const sessionOf = (res: Response, payload: { csrf: string }) => ({ cookie: res.headers.get('set-cookie')!.split(';')[0], csrf: payload.csrf })
  const parse = (csv: string) => csv.replace(/^\uFEFF/, '').trimEnd().split('\r\n')
  const exportCount = async () => (await db.query(`SELECT count(*)::int AS n FROM dooldoo_service.audit WHERE action = 'report.export'`)).rows[0].n as number

  const digits = randomInt(900000, 999999)
  const tenant = (await client.query(
    'INSERT INTO dooldoo.tenant (tenant_code, tenant_name, tenant_schema_name) VALUES ($1, $2, $3) RETURNING id',
    [`C${digits}`, 'บริษัททดสอบ SVC-P2', `tenant${digits}`],
  )).rows[0].id as string

  const setup = await json('/setup', 200, { username: 'p2-owner', displayName: '=เจ้าของ P2', password: randomBytes(18).toString('hex'), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload)
  const ownerId = setup.payload.staff.id as string
  const employeePassword = randomBytes(18).toString('hex')
  await json('/staff', 200, { username: 'p2-staff', displayName: 'เจ้าหน้าที่ P2', password: employeePassword }, owner)
  const login = await json('/login', 200, { username: 'p2-staff', password: employeePassword })
  const employee = sessionOf(login.res, login.payload)

  await json('/entitlements', 200, { companyId: tenant, module: 'hr', action: 'grant', note: 'เปิด HR ทดสอบส่งออก' }, owner)
  await json('/entitlements', 200, { companyId: tenant, module: 'hr', action: 'revoke', note: 'ถอน HR ทดสอบส่งออก' }, owner)
  // แถว audit ที่มีค่าลับใน detail ดิบ (จำลองข้อมูลผิดพลาดในอดีต) ต้องไม่หลุดไปในไฟล์
  const secretToken = randomBytes(24).toString('hex')
  const secretHash = randomBytes(32).toString('hex')
  await client.query(
    `INSERT INTO dooldoo_service.audit (staff_id, staff_name, action, detail) VALUES ($1, $2, 'grant', $3)`,
    [ownerId, '=เจ้าของ P2', JSON.stringify({ tenant, module: 'hr', token: secretToken, password_hash: secretHash, temporaryPassword: secretToken, note: 'มีค่าลับ' })],
  )

  await t.test('สิทธิ์เดิมของหน้า: ไม่ login 401 · เจ้าหน้าที่ทั่วไป 403 · CSRF ผิด 403 · ไม่บันทึกการส่งออก', async () => {
    const before = await exportCount()
    await json('/audit/export', 401, {})
    await json('/audit/export', 403, {}, employee)
    const badCsrf = await call('/audit/export', {}, owner, randomBytes(32).toString('hex'))
    assert.equal(badCsrf.status, 403)
    assert.equal((await badCsrf.json()).code, 'CSRF_INVALID')
    const noOrigin = await fetch(origin + '/api/audit/export', { method: 'POST', headers: { Cookie: owner.cookie, 'X-CSRF-Token': owner.csrf, 'Content-Type': 'application/json' }, body: '{}' })
    assert.equal(noOrigin.status, 403)
    await json('/audit/export', 400, { limit: '1' }, owner)
    await json('/audit/export', 400, { from: '2026-13-40' }, owner)
    assert.equal(await exportCount(), before)
  })

  await t.test('รอบ 2 (P2-04) ส่งออกอ่าน session แบบล็อกแถวบัญชีในธุรกรรมเดียวกับบันทึก audit', async () => {
    transactionSql.length = 0
    const res = await call('/audit/export', {}, owner)
    assert.equal(res.status, 200)
    await res.arrayBuffer()
    const sessionSql = transactionSql.filter((sql) => sql.includes('dooldoo_service.session s JOIN dooldoo_service.staff a'))
    assert.equal(sessionSql.length, 1)
    assert.match(sessionSql[0], /FOR SHARE OF a\s*$/)
    assert.ok(transactionSql.some((sql) => sql.includes('INSERT INTO dooldoo_service.audit')), 'บันทึก audit อยู่ในธุรกรรมเดียวกัน')
  })

  await t.test('CSV: BOM + CRLF หัวคอลัมน์ไทย ตัวกรองเดียวกับหน้าจอ ไม่มีค่าลับ กันสูตร และบันทึกผู้ส่งออก', async () => {
    const filters = { action: 'grant', tenant }
    const screen = (await json(`/audit?${new URLSearchParams(filters)}`, 200, undefined, owner)).payload.items as { id: string }[]
    assert.equal(screen.length, 2)
    const res = await call('/audit/export', filters, owner)
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/csv; charset=utf-8/)
    assert.match(res.headers.get('content-disposition') ?? '', /^attachment; filename="audit-\d{12}\.csv"$/)
    assert.equal(res.headers.get('x-export-rows'), '2')
    const bytes = new Uint8Array(await res.arrayBuffer())
    assert.deepEqual([...bytes.slice(0, 3)], [0xef, 0xbb, 0xbf], 'ต้องขึ้นต้นด้วย UTF-8 BOM ให้ Excel ไทยอ่านได้')
    const csv = new TextDecoder().decode(bytes)
    assert.ok(csv.endsWith('\r\n') && !/[^\r]\n/.test(csv), 'บรรทัดต้องเป็น CRLF')
    const lines = parse(csv)
    assert.equal(lines[0], '"วันเวลา (เวลาไทย)","แหล่ง","การกระทำ","เจ้าหน้าที่","รหัสบริษัท","บริษัท","ผล","รหัสอ้างอิง","รายละเอียด"')
    assert.equal(lines.length, 1 + screen.length, 'จำนวนแถวต้องเท่ากับที่หน้าจอแสดงด้วยตัวกรองเดียวกัน')
    for (const line of lines.slice(1)) {
      assert.match(line, /^"\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}","คอนโซล","อนุญาตโมดูล","'=เจ้าของ P2",/)
      assert.ok(line.includes(`"C${digits}","บริษัททดสอบ SVC-P2"`))
    }
    assert.ok(csv.includes('บุคคลและเงินเดือน (HR)'))
    assert.ok(csv.includes('หมายเหตุ “เปิด HR ทดสอบส่งออก”'))
    assert.ok(!csv.includes('ถอน HR'), 'แถว revoke ต้องถูกกรองออก')
    for (const secret of [secretToken, secretHash]) assert.ok(!csv.includes(secret), 'ห้ามมี token/hash/รหัสผ่านในไฟล์')
    assert.doesNotMatch(csv, /password|token|hash/i)

    const entry = (await db.query(`SELECT staff_id, staff_name, detail FROM dooldoo_service.audit WHERE action = 'report.export' ORDER BY id DESC LIMIT 1`)).rows[0]
    assert.equal(entry.staff_id, ownerId)
    assert.deepEqual(entry.detail, { report: 'audit', rows: 2, filters })
    // หน้าบันทึกตรวจสอบแสดงการส่งออกเป็นภาษาไทย ไม่มีตัวกรองดิบ
    const shown = (await json('/audit?action=report.export', 200, undefined, owner)).payload.items[0]
    assert.deepEqual(shown.facts, [{ label: 'รายงาน', value: 'บันทึกการทำงาน' }, { label: 'จำนวนแถวที่ส่งออก', value: '2' }])
    assert.deepEqual(shown.detail, {})
  })

  await t.test('คำค้น: ผลเท่าหน้าจอ และ audit เก็บแค่ความยาว ไม่เก็บคำค้น', async () => {
    const q = 'ทดสอบส่งออก'
    const screen = (await json(`/audit?q=${encodeURIComponent(q)}`, 200, undefined, owner)).payload.items as unknown[]
    const res = await call('/audit/export', { q }, owner)
    assert.equal(res.status, 200)
    assert.equal(parse(await res.text()).length, 1 + screen.length)
    const entry = (await db.query(`SELECT detail FROM dooldoo_service.audit WHERE action = 'report.export' ORDER BY id DESC LIMIT 1`)).rows[0]
    assert.deepEqual(entry.detail, { report: 'audit', rows: screen.length, filters: {}, queryLength: q.length })
    assert.ok(!JSON.stringify(entry.detail).includes(q))
  })

  await t.test(`เกิน ${EXPORT_MAX_ROWS} แถว = 422 ภาษาไทย ไม่ส่งไฟล์ ไม่บันทึกการส่งออก`, async () => {
    await client.query(
      `INSERT INTO dooldoo_service.audit (staff_id, staff_name, action, detail)
       SELECT $1, 'เจ้าของ P2', 'login', '{}'::jsonb FROM generate_series(1, $2)`, [ownerId, EXPORT_MAX_ROWS + 1],
    )
    const before = await exportCount()
    const { payload } = await json('/audit/export', 422, { action: 'login' }, owner)
    assert.match(payload.error, /จำกัดช่วงวันที่/)
    assert.equal(await exportCount(), before)
  })
})
