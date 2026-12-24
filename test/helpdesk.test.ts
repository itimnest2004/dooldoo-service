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

// HELP-CONTACT เรื่องที่ลูกค้าแจ้ง + ช่องทางติดต่อ (/api/helpdesk/*) ผ่าน Core จำลองแบบ mTLS
// Core จริงทดสอบแยกที่ Core test/full/menus/help-contact.ts (สัญญาเดียวกัน: /internal/v1/helpdesk/*)

type Json = Record<string, any>
type Session = { cookie: string, csrf: string, token: string }

// ค่าที่ห้ามหลุดถึงหน้าจอ/DB/log แม้ Core (จำลอง) ส่งเกินสัญญามา
const leak = { schemaName: 'tenant_secret_schema', passwordHash: 'scrypt$leak', sessionToken: 'tok_' + 'b'.repeat(40) }
const secretBody = 'ลูกค้าแจ้งรหัสลับในข้อความ-' + randomBytes(6).toString('hex')

type Ticket = { id: string, tenantId: string, number: string, subject: string, category: string, status: string, messages: Json[] }

async function startHelpdeskStub(tls: { key: string, cert: string, ca: string }, staffOf: (token: string) => { id: string, owner: boolean, support: boolean } | undefined) {
  const tickets = new Map<string, Ticket>()
  let contact: Json = { channels: [], hours: '', note: '' }
  const seen: { method: string, path: string, body: Json | undefined }[] = []
  // FIX2-1224-B (HELP-6) Core เก็บ requestKey กับข้อความ ส่งซ้ำ = คืนข้อความเดิม · dropReply = Core บันทึกแล้วแต่คำตอบหาย
  // (HELP-5) staffBlocked = Core ปฏิเสธ session ต้นทาง (เช่น ยังต้องเปลี่ยนรหัสผ่าน) 401
  // FIX3-1224-B (HELP-6 รอบ 3) Core คืนเลขอ้างอิงของการเขียนครั้งแรกเมื่อ replay
  const keys = new Map<string, { ticket: string, staff: string, body: string, message: Json, requestId: string }>()
  const control = { dropReply: false, staffBlocked: new Set<string>() }
  const reply = (res: import('node:http').ServerResponse, status: number, body: Json) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ requestId: randomUUID(), ...body }))
  }
  const view = (t: Ticket) => ({
    id: t.id, number: t.number, subject: t.subject + '\u0007', category: t.category, status: t.status,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), createdByName: 'สมหญิง ทดสอบ',
    tenantId: t.tenantId, tenantCode: 'C100001', companyName: 'บริษัททดลอง แจ้งเรื่อง จำกัด',
    waiting: t.status === 'open', lastCustomerMessageAt: new Date().toISOString(), lastStaffReplyAt: null, ...leak,
  })
  const server: HttpsServer = createHttpsServer({ ...tls, requestCert: true, rejectUnauthorized: true }, (req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const cn = (req.socket as TLSSocket).getPeerCertificate().subject?.CN
      if (cn !== 'dooldoo-service') return reply(res, 403, { error: 'ไม่อนุญาต', code: 'FORBIDDEN' })
      const staff = staffOf(String(req.headers['x-service-session'] ?? ''))
      const raw = Buffer.concat(chunks).toString()
      const body = raw ? JSON.parse(raw) as Json : undefined
      const url = new URL(req.url ?? '/', 'https://core.test')
      const path = url.pathname.replace('/internal/v1', '')
      seen.push({ method: req.method ?? '', path: path + url.search, body })
      if (!staff || (path.startsWith('/helpdesk/') && control.staffBlocked.has(staff.id))) return reply(res, 401, { error: 'session ใช้ไม่ได้', code: 'STAFF_SESSION_INVALID' })
      if (req.method === 'GET' && path === '/admin/overview') {
        return reply(res, 200, { tenants: { total: 1, active: 1, suspended: 0, new30d: 0 }, users: { total: 1, suspended: 0, online: 0 }, activeSupportSessions: 0 })
      }
      if (!path.startsWith('/helpdesk/')) return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
      // Core ตรวจสิทธิ์ซ้ำ: ช่องทางติดต่อ = เจ้าของ · เรื่อง = เจ้าของหรือ support
      if (path === '/helpdesk/contact' ? !staff.owner : !(staff.owner || staff.support)) return reply(res, 403, { error: 'ไม่มีสิทธิ์', code: 'STAFF_FORBIDDEN' })
      if (req.method === 'GET' && path === '/helpdesk/summary') {
        const all = [...tickets.values()]
        return reply(res, 200, { open: all.filter((t) => t.status === 'open').length, waiting: all.filter((t) => t.status === 'open').length })
      }
      if (req.method === 'GET' && path === '/helpdesk/tickets') {
        const status = url.searchParams.get('status')
        const items = [...tickets.values()].filter((t) => !status || (status === 'active' ? t.status !== 'closed' : t.status === status)).map(view)
        return reply(res, 200, { items, nextCursor: items.length ? 'bad cursor!' : null })
      }
      if (path === '/helpdesk/contact') {
        if (req.method === 'POST') contact = { ...body, updatedByName: 'เจ้าของ\u0000', updatedAt: new Date().toISOString() }
        return reply(res, 200, { contact: { ...contact, channels: (contact.channels as Json[]).map((c) => ({ ...c, href: c.kind === 'web' ? 'javascript:alert(1)' : `tel:${String(c.value).replace(/\D/g, '')}` })) }, ...leak })
      }
      const one = /^\/helpdesk\/tickets\/([0-9a-f-]{36})(?:\/(messages|status))?$/.exec(path)
      const ticket = one ? tickets.get(one[1]) : undefined
      if (!one || !ticket) return reply(res, 404, { error: 'ไม่พบเรื่องที่แจ้ง', code: 'NOT_FOUND' })
      if (req.method === 'GET' && !one[2]) {
        // FIX2-1224-B (HELP-3) หน้าล่าสุด 2 ข้อความ + olderCursor เมื่อมีมากกว่านั้น · before = หน้าเก่ากว่า
        const before = url.searchParams.get('before')
        const all = ticket.messages
        const messages = before === 'older_page-1' ? all.slice(0, -2) : all.length > 2 ? all.slice(-2) : all
        const olderCursor = !before && all.length > 2 ? 'older_page-1' : before ? '<bad cursor>' : null
        return reply(res, 200, { ticket: { ...view(ticket), screen: '/sales\u001b[31m', createdBy: randomUUID(), closedAt: null, closedBy: null }, messages, olderCursor })
      }
      if (req.method === 'POST' && one[2] === 'messages') {
        const key = body!.requestKey as string | undefined
        const done = key ? keys.get(key) : undefined
        if (done) {
          if (done.ticket !== ticket.id || done.staff !== staff.id || done.body !== body!.body) return reply(res, 409, { error: 'รหัสคำขอนี้ถูกใช้กับคำตอบอื่นแล้ว', code: 'REQUEST_KEY_REUSED' })
          return reply(res, 200, { message: done.message, ticket: view(ticket), replay: true, requestId: done.requestId })
        }
        if (ticket.status === 'closed') return reply(res, 409, { error: 'เรื่องนี้ปิดแล้ว', code: 'TICKET_CLOSED' })
        const message = { id: randomUUID(), from: 'staff', authorName: 'เจ้าหน้าที่', body: body!.body, createdAt: new Date().toISOString(), staffId: staff.id }
        ticket.messages.push(message)
        ticket.status = 'answered'
        const firstRequestId = randomUUID()
        if (key) keys.set(key, { ticket: ticket.id, staff: staff.id, body: body!.body as string, message, requestId: firstRequestId })
        if (control.dropReply) return res.destroy()
        return reply(res, 200, { message, ticket: view(ticket), requestId: firstRequestId })
      }
      if (req.method === 'POST' && one[2] === 'status') {
        const changed = ticket.status !== body!.status && !(body!.status === 'open' && ticket.status !== 'closed')
        if (changed) ticket.status = body!.status
        return reply(res, 200, { ticket: view(ticket), changed })
      }
      return reply(res, 404, { error: 'ไม่พบเส้นทาง', code: 'NOT_FOUND' })
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    url: `https://127.0.0.1:${port}`, tickets, seen, control, keys,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

test('HELP-CONTACT เรื่องที่ลูกค้าแจ้งและช่องทางติดต่อบน PostgreSQL test', async (t) => {
  const pool = await openDatabase('test')
  const client = await pool.connect()
  const pki = testPki()
  const tokens = new Map<string, { id: string, owner: boolean, support: boolean }>()
  const stub = await startHelpdeskStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => tokens.get(token))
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
  async function call(path: string, status: number, body?: Json, session?: Session, extra: Record<string, string> = {}) {
    const headers: Record<string, string> = session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}
    if (body !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1' })
    const res = await fetch(origin + '/api' + path, { method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra }, body: body === undefined ? undefined : JSON.stringify(body) })
    const payload = await res.json() as Json
    responses.push(payload)
    assert.equal(res.status, status, `${path}: ${JSON.stringify(payload).slice(0, 300)}`)
    if (status >= 400) assert.match(payload.error, /[ก-๙]/)
    return { res, payload }
  }
  const sessionOf = (res: Response, csrf: string): Session => {
    const cookie = res.headers.get('set-cookie')!.split(';')[0]
    return { cookie, csrf, token: cookie.split('=')[1] }
  }
  const password = () => randomBytes(18).toString('hex')
  const setup = await call('/setup', 200, { username: 'help-owner', displayName: 'เจ้าของ ทดสอบเรื่องแจ้ง', password: password(), token: setupToken })
  const owner = sessionOf(setup.res, setup.payload.csrf)
  tokens.set(owner.token, { id: (await client.query(`SELECT id FROM dooldoo_service.staff WHERE username = 'help-owner'`)).rows[0].id, owner: true, support: false })
  async function addStaff(username: string, permissions: string[]) {
    const pw = password()
    const created = await call('/staff', 200, { username, displayName: `เจ้าหน้าที่ ${username}`, password: pw }, owner)
    await client.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [created.payload.id, permissions])
    const login = await call('/login', 200, { username, password: pw })
    const session = sessionOf(login.res, login.payload.csrf)
    tokens.set(session.token, { id: created.payload.id, owner: false, support: permissions.includes('support') })
    return { ...session, id: created.payload.id as string }
  }
  const support = await addStaff('help-support', ['support'])
  const plain = await addStaff('help-plain', [])

  const tenantId = randomUUID()
  const ticketA = randomUUID()
  const ticketB = randomUUID()
  stub.tickets.set(ticketA, { id: ticketA, tenantId, number: 'HD-000101', subject: 'พิมพ์ใบกำกับภาษีไม่ได้', category: 'accounting', status: 'open',
    messages: [{ id: randomUUID(), from: 'customer', authorName: 'สมหญิง\u0007 ทดสอบ', body: `บรรทัดแรก\nบรรทัดสอง\u0000 ${secretBody}`, createdAt: new Date().toISOString(), userId: randomUUID(), ...leak }] })
  stub.tickets.set(ticketB, { id: ticketB, tenantId, number: 'HD-000102', subject: 'เพิ่มผู้ใช้ใหม่', category: 'users', status: 'closed', messages: [] })
  const auditsOf = async (prefix: string) => (await client.query(`SELECT action, staff_id, detail FROM dooldoo_service.audit WHERE action LIKE $1 ORDER BY id`, [prefix])).rows

  await t.test('ต้องเข้าสู่ระบบ, CSRF/Origin ถูกตรวจ', async () => {
    await call('/helpdesk/tickets', 401)
    await call('/helpdesk/badge', 401)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 401, { body: 'ทดสอบ' })
    // FIX6-1224-B (R6-02) CSRF ไม่ตรง (เช่นเข้าสู่ระบบใหม่ในแท็บอื่น) มีรหัส CSRF_INVALID ให้หน้าจอแยกจากผลปฏิเสธถาวร
    const stale = await call(`/helpdesk/tickets/${ticketA}/reply`, 403, { body: 'ทดสอบ' }, { ...support, csrf: 'x'.repeat(64) })
    assert.equal(stale.payload.code, 'CSRF_INVALID')
    await call(`/helpdesk/tickets/${ticketA}/reply`, 403, { body: 'ทดสอบ' }, support, { Origin: 'http://evil.example' })
    await call('/helpdesk/nope', 404, undefined, support)
  })

  await t.test('เจ้าหน้าที่ไม่มีสิทธิ์ช่วยเหลือลูกค้า: 403 และไม่มีคำขอถึง Core, ตัวนับเป็น 0', async () => {
    const before = stub.seen.length
    await call('/helpdesk/tickets', 403, undefined, plain)
    await call(`/helpdesk/tickets/${ticketA}`, 403, undefined, plain)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 403, { body: 'ตอบแทน' }, plain)
    await call(`/helpdesk/tickets/${ticketA}/status`, 403, { status: 'closed' }, plain)
    await call('/helpdesk/contact', 403, undefined, plain)
    await call('/helpdesk/contact', 403, { channels: [], hours: '', note: '' }, plain)
    assert.deepEqual((await call('/helpdesk/badge', 200, undefined, plain)).payload, { open: 0, waiting: 0 })
    assert.equal(stub.seen.length, before, 'ต้องไม่เรียก Core เมื่อไม่มีสิทธิ์')
    const overview = await call('/console/overview', 200, undefined, plain)
    assert.equal(overview.payload.todo.some((item: Json) => item.key === 'helpdesk'), false)
  })

  await t.test('กล่องเรื่องและหน้าเรื่อง: ส่งเฉพาะฟิลด์ตามสัญญา ตัดอักขระควบคุม', async () => {
    assert.deepEqual((await call('/helpdesk/badge', 200, undefined, support)).payload, { open: 1, waiting: 1 })
    const list = await call('/helpdesk/tickets?status=active', 200, undefined, support)
    assert.equal(list.payload.items.length, 1)
    assert.equal(list.payload.nextCursor, null, 'cursor ที่ไม่ตรงรูปแบบต้องถูกทิ้ง')
    assert.equal(list.payload.canEditContact, false)
    const item = list.payload.items[0]
    assert.deepEqual(Object.keys(item).sort(), ['category', 'companyName', 'createdAt', 'createdByName', 'id', 'lastCustomerMessageAt', 'lastStaffReplyAt',
      'number', 'status', 'subject', 'tenantCode', 'tenantId', 'updatedAt', 'waiting'])
    assert.equal(item.subject, 'พิมพ์ใบกำกับภาษีไม่ได้')
    assert.equal(stub.seen.at(-1)!.path, '/helpdesk/tickets?status=active')
    assert.equal((await call('/helpdesk/tickets?status=closed', 200, undefined, support)).payload.items[0].number, 'HD-000102')
    await call('/helpdesk/tickets?status=deleted', 400, undefined, support)
    await call('/helpdesk/tickets?category=secret', 400, undefined, support)
    await call('/helpdesk/tickets?tenant=abc', 400, undefined, support)
    await call('/helpdesk/tickets?q=' + encodeURIComponent('a\u0001'), 400, undefined, support)
    await call('/helpdesk/tickets?q=' + 'ก'.repeat(101), 400, undefined, support)
    await call('/helpdesk/tickets/not-a-uuid', 404, undefined, support)
    await call(`/helpdesk/tickets/${randomUUID()}`, 404, undefined, support)

    const thread = await call(`/helpdesk/tickets/${ticketA}`, 200, undefined, support)
    assert.equal(thread.payload.ticket.screen, '/sales [31m')
    assert.equal(thread.payload.messages.length, 1)
    const message = thread.payload.messages[0]
    assert.deepEqual(Object.keys(message).sort(), ['authorName', 'body', 'createdAt', 'from', 'id'])
    assert.equal(message.authorName, 'สมหญิง  ทดสอบ')
    assert.match(message.body, /^บรรทัดแรก\nบรรทัดสอง /, 'ขึ้นบรรทัดใหม่คงไว้ อักขระควบคุมอื่นถูกแทนที่')
  })

  await t.test('ตอบลูกค้า: audit ไม่มีเนื้อความ, 4000 ตัวอักษรภาษาไทยผ่าน, เกินถูกปฏิเสธ, เรื่องปิดแล้วได้ 409', async () => {
    const answer = 'ตอบ ' + secretBody
    const replied = await call(`/helpdesk/tickets/${ticketA}/reply`, 200, { body: answer }, support)
    assert.equal(replied.payload.message.from, 'staff')
    assert.equal(replied.payload.ticket.status, 'answered')
    assert.equal(stub.seen.at(-1)!.path, `/helpdesk/tickets/${ticketA}/messages`)
    assert.equal(stub.seen.at(-1)!.body!.body, answer)
    assert.match(String(stub.seen.at(-1)!.body!.requestKey), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'ไม่ส่งรหัสมา = Service สร้างรหัสให้')
    const audits = await auditsOf('helpdesk.reply')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].staff_id, support.id)
    assert.equal(audits[0].detail.ticket, ticketA)
    assert.equal(audits[0].detail.number, 'HD-000101')
    assert.equal(JSON.stringify(audits).includes(secretBody), false, 'audit ต้องไม่มีเนื้อความ')

    await call(`/helpdesk/tickets/${ticketA}/reply`, 200, { body: 'ก'.repeat(4000) }, support)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 400, { body: 'ก'.repeat(4001) }, support)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 400, { body: '   ' }, support)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 400, { body: 'ตอบ', extra: 1 }, support)
    const closed = await call(`/helpdesk/tickets/${ticketB}/reply`, 409, { body: 'ตอบเรื่องที่ปิดแล้ว' }, support)
    assert.equal(closed.payload.error, 'เรื่องนี้ปิดแล้ว', 'ข้อความจาก Core ส่งต่อโดยไม่มีรหัสภายใน')
    // FIX6-1224-B (R6-02) รหัสของ Core ส่งแยกใน code (หน้าจอใช้แยกเหตุ ไม่แสดงบนจอ)
    assert.equal(closed.payload.code, 'TICKET_CLOSED')
    assert.equal((await auditsOf('helpdesk.reply')).length, 2)
  })

  await t.test('FIX2-1224-B HELP-6: คำตอบหายแล้วส่งซ้ำด้วยรหัสเดิม = ข้อความเดียว audit เดียว · รหัสเดิมคนละเนื้อความ = 409', async () => {
    const key = randomUUID()
    const count = stub.tickets.get(ticketA)!.messages.length
    const auditCount = (await auditsOf('helpdesk.reply')).length
    stub.control.dropReply = true
    try {
      await call(`/helpdesk/tickets/${ticketA}/reply`, 504, { body: 'ตอบครั้งเดียว', requestKey: key }, support)
    } finally {
      stub.control.dropReply = false
    }
    assert.equal(stub.tickets.get(ticketA)!.messages.length, count + 1, 'Core บันทึกแล้วแม้คำตอบหาย')
    const again = await call(`/helpdesk/tickets/${ticketA}/reply`, 200, { body: 'ตอบครั้งเดียว', requestKey: key.toUpperCase() }, support)
    assert.equal(again.payload.replay, true)
    assert.equal(stub.seen.at(-1)!.body!.requestKey, key)
    const third = await call(`/helpdesk/tickets/${ticketA}/reply`, 200, { body: 'ตอบครั้งเดียว', requestKey: key }, support)
    assert.equal(third.payload.message.id, again.payload.message.id)
    assert.equal(stub.tickets.get(ticketA)!.messages.length, count + 1, 'ส่งซ้ำไม่เพิ่มข้อความ')
    const audits = (await auditsOf('helpdesk.reply')).filter((a) => a.detail.requestKey === key)
    assert.equal(audits.length, 1, 'audit ฝั่ง Service ครั้งเดียวต่อรหัส')
    assert.equal(audits[0].detail.replay, true)
    // FIX3-1224-B (HELP-6 รอบ 3) เลขอ้างอิงใน audit ชี้การเขียนครั้งแรกที่ Core (ไม่ใช่คำขอ replay)
    assert.equal(audits[0].detail.requestId, stub.keys.get(key)!.requestId)
    assert.equal((await auditsOf('helpdesk.reply')).length, auditCount + 1)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 409, { body: 'เนื้อความอื่น', requestKey: key }, support)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 400, { body: 'ตอบ', requestKey: 'not-a-uuid' }, support)
    await call(`/helpdesk/tickets/${ticketA}/reply`, 400, { body: 'ตอบ', requestKey: 12 }, support)
    assert.equal((await auditsOf('helpdesk.reply')).length, auditCount + 1)
  })

  await t.test('FIX2-1224-B HELP-3: หน้าข้อความล่าสุด + olderCursor, before ส่งต่อ Core, cursor เสียรูปถูกทิ้ง/ปฏิเสธ', async () => {
    const latest = await call(`/helpdesk/tickets/${ticketA}`, 200, undefined, support)
    assert.equal(latest.payload.messages.length, 2)
    assert.equal(latest.payload.olderCursor, 'older_page-1')
    const older = await call(`/helpdesk/tickets/${ticketA}?before=${latest.payload.olderCursor}`, 200, undefined, support)
    assert.equal(stub.seen.at(-1)!.path, `/helpdesk/tickets/${ticketA}?before=older_page-1`)
    assert.ok(older.payload.messages.length >= 1)
    assert.equal(older.payload.olderCursor, null, 'cursor ที่ไม่ตรงรูปแบบจาก Core ถูกทิ้ง')
    const before = stub.seen.length
    await call(`/helpdesk/tickets/${ticketA}?before=${encodeURIComponent('bad cursor!')}`, 400, undefined, support)
    await call(`/helpdesk/tickets/${ticketA}?other=1`, 400, undefined, support)
    assert.equal(stub.seen.length, before, 'พารามิเตอร์ผิดไม่ถึง Core')
  })

  await t.test('FIX2-1224-B HELP-5: Core ปฏิเสธ session ต้นทาง (ต้องเปลี่ยนรหัสผ่าน) = 403 ทั้งอ่านและเขียน ไม่มี audit', async () => {
    const auditCount = (await auditsOf('helpdesk.%')).length
    stub.control.staffBlocked.add(support.id)
    try {
      await call(`/helpdesk/tickets/${ticketA}`, 403, undefined, support)
      await call('/helpdesk/tickets', 403, undefined, support)
      // FIX6-1224-B (R6-02) Core ปฏิเสธ session ต้นทาง = รหัส CORE_SESSION (ไม่ใช่ผลถาวรของคำตอบ)
      assert.equal((await call(`/helpdesk/tickets/${ticketA}/reply`, 403, { body: 'ตอบก่อนเปลี่ยนรหัส' }, support)).payload.code, 'CORE_SESSION')
      await call(`/helpdesk/tickets/${ticketA}/status`, 403, { status: 'closed' }, support)
    } finally {
      stub.control.staffBlocked.delete(support.id)
    }
    assert.equal((await auditsOf('helpdesk.%')).length, auditCount)
  })

  await t.test('ปิด/เปิดเรื่องอีกครั้ง: บันทึกเฉพาะเมื่อสถานะเปลี่ยนจริง', async () => {
    await call(`/helpdesk/tickets/${ticketA}/status`, 400, { status: 'deleted' }, support)
    assert.equal((await call(`/helpdesk/tickets/${ticketA}/status`, 200, { status: 'closed' }, support)).payload.ticket.status, 'closed')
    await call(`/helpdesk/tickets/${ticketA}/status`, 200, { status: 'closed' }, support)
    assert.equal((await auditsOf('helpdesk.close')).length, 1)
    assert.equal((await call(`/helpdesk/tickets/${ticketA}/status`, 200, { status: 'open' }, owner)).payload.ticket.status, 'open')
    const reopen = await auditsOf('helpdesk.reopen')
    assert.equal(reopen.length, 1)
    assert.equal(reopen[0].detail.number, 'HD-000101')
  })

  await t.test('ช่องทางติดต่อ: เฉพาะเจ้าของ, บันทึกและ audit, ข้อมูลเกินถูกปฏิเสธ, ลิงก์อันตรายถูกตัด', async () => {
    const before = stub.seen.length
    await call('/helpdesk/contact', 403, undefined, support)
    await call('/helpdesk/contact', 403, { channels: [], hours: '', note: '' }, support)
    assert.equal(stub.seen.length, before)
    await call('/helpdesk/contact', 400, { channels: [], hours: '', note: '', extra: true }, owner)
    await call('/helpdesk/contact', 400, { channels: [{ kind: 'phone', label: 'โทร', value: '0000', secret: 1 }], hours: '', note: '' }, owner)
    await call('/helpdesk/contact', 400, { channels: Array.from({ length: 11 }, () => ({ kind: 'phone', label: 'โทร', value: '0000' })), hours: '', note: '' }, owner)
    const saved = await call('/helpdesk/contact', 200, {
      channels: [{ kind: 'phone', label: 'โทรศัพท์', value: '00-000-0000' }, { kind: 'web', label: 'เว็บไซต์', value: 'https://help.example.invalid' }],
      hours: 'จันทร์–ศุกร์ 09:00–17:00', note: 'ตอบภายในหนึ่งวันทำการ',
    }, owner)
    assert.equal(saved.payload.channels.length, 2)
    assert.equal(saved.payload.channels[0].href, 'tel:000000000')
    assert.equal(saved.payload.channels[1].href, null, 'ลิงก์ javascript: ต้องถูกตัด')
    assert.equal(saved.payload.updatedByName, 'เจ้าของ')
    const read = await call('/helpdesk/contact', 200, undefined, owner)
    assert.equal(read.payload.hours, 'จันทร์–ศุกร์ 09:00–17:00')
    assert.deepEqual(Object.keys(read.payload).sort(), ['channels', 'hours', 'note', 'updatedAt', 'updatedByName'])
    const audits = await auditsOf('helpdesk.contact')
    assert.equal(audits.length, 1)
    assert.equal(audits[0].detail.channels, 2)
    assert.deepEqual(audits[0].detail.kinds, ['phone', 'web'])
    assert.equal(JSON.stringify(audits).includes('00-000-0000'), false, 'audit ไม่เก็บเลขโทรศัพท์')
    assert.equal((await call('/helpdesk/tickets', 200, undefined, owner)).payload.canEditContact, true)
  })

  await t.test('ภาพรวม: มีงาน “เรื่องที่ลูกค้าแจ้งรอเจ้าหน้าที่ตอบ” สำหรับผู้มีสิทธิ์', async () => {
    const overview = await call('/console/overview', 200, undefined, support)
    const item = overview.payload.todo.find((entry: Json) => entry.key === 'helpdesk')
    assert.deepEqual(item, { key: 'helpdesk', count: 1, label: 'เรื่องที่ลูกค้าแจ้งรอเจ้าหน้าที่ตอบ', href: '#/helpdesk' })
  })

  await t.test('ไม่มีค่าลับหรือเนื้อความใน response ที่ไม่ควรมี, DB ของ Service หรือ log', async () => {
    const stored = JSON.stringify([logLines, (await client.query('SELECT * FROM dooldoo_service.audit')).rows])
    assert.equal(stored.includes(secretBody), false, 'log/audit ต้องไม่มีเนื้อความ')
    const everything = JSON.stringify([responses, stored])
    for (const value of Object.values(leak)) assert.equal(everything.includes(value), false, `พบค่าลับ ${value.slice(0, 6)}…`)
    for (const token of tokens.keys()) assert.equal(everything.includes(token), false, 'พบ session token')
  })
})
