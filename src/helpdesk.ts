import { randomUUID } from 'node:crypto'
import { audit, hasPermission, type Staff } from './auth.ts'
import { CoreTransportError, notConnectedMessage, safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'

// HELP-CONTACT (24 ธ.ค. 2569 · HELP-1224) เรื่องที่ลูกค้าแจ้ง + ช่องทางติดต่อที่ลูกค้าเห็น
// ข้อมูลอยู่ใน Core (dooldoo.help_ticket*, provider_contact_setting) Service อ่าน/เขียนผ่าน Core internal API (mTLS) เท่านั้น Core ตรวจสิทธิ์ซ้ำสด
// สิทธิ์: กล่องเรื่อง/ตอบ/ปิด/เปิดอีกครั้ง = เจ้าของ หรือเจ้าหน้าที่ที่มีสิทธิ์ช่วยเหลือลูกค้า (support) · ช่องทางติดต่อ = เจ้าของ
// audit ของ Service เก็บเลขเรื่อง/บริษัท/รหัสคำขอ ไม่เก็บเนื้อความ · ค่าจาก Core ผ่าน allowlist และตัดอักขระควบคุมก่อนถึงหน้าจอ

export const canHelpdesk = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'support')
const needHelpdesk = (staff: Staff) => {
  if (!canHelpdesk(staff)) throw new HttpError('ต้องมีสิทธิ์ช่วยเหลือลูกค้าจึงดูและตอบเรื่องที่ลูกค้าแจ้งได้', 403)
}
const needOwner = (staff: Staff) => {
  if (staff.role !== 'owner') throw new HttpError('เฉพาะเจ้าของแก้ช่องทางติดต่อได้', 403)
}

const CATEGORIES = ['usage', 'accounting', 'data', 'users', 'modules', 'other'] as const
const STATUSES = ['open', 'answered', 'closed'] as const
const KINDS = ['phone', 'email', 'line', 'web'] as const
const bodyMax = 4000
const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const control = /[\u0000-\u001f\u007f]/

const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
const line = (value: unknown, max: number) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, max) : ''
const multiline = (value: unknown, max: number) =>
  typeof value === 'string' ? value.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, ' ').slice(0, max) : ''
const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T) => allowed.includes(value as T) ? value as T : fallback
const call = (ctx: Context) => ({ sessionToken: ctx.token })

function client(ctx: Context) {
  if (!ctx.core.client) throw new HttpError(notConnectedMessage, 503)
  return ctx.core.client
}

// เรียก Core: ข้อความจาก Core ส่งต่อแบบสั้น (ไม่ต่อรหัสภายในท้ายข้อความ) สถานะ 400/403/404/409/429 ตามเดิม อย่างอื่น 502
async function viaCore(work: () => Promise<CoreResult>) {
  let result: CoreResult
  try {
    result = await work()
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err instanceof CoreTransportError) throw new HttpError(err.code === 'TIMEOUT' ? 'Core ตอบช้าเกินกำหนด กรุณาลองใหม่' : 'เชื่อมต่อ Core ไม่ได้ กรุณาลองใหม่', 504)
    throw err
  }
  if (result.status >= 400) {
    // FIX2-1224-B (HELP-5) Core ปฏิเสธ session ต้นทาง (เช่น ยังต้องเปลี่ยนรหัสผ่าน) = 403 ไม่ใช่ 502
    const status = [400, 403, 404, 409, 429].includes(result.status) ? result.status : result.status === 401 ? 403 : 502
    // FIX6-1224-B (R6-02) ส่งรหัสของ Core ต่อให้หน้าจอแยกเหตุ · Core ปฏิเสธ session ต้นทาง (401) = CORE_SESSION (ไม่ใช่ผลถาวรของคำขอ)
    const code = result.status === 401 ? 'CORE_SESSION' : safeCode(result.body.code) ?? undefined
    throw new HttpError(line(result.body.error, 300) || 'Core ปฏิเสธคำขอ', status, code)
  }
  return result
}

function ticketView(item: Record<string, unknown>) {
  return {
    id: idOf(item.id), number: typeof item.number === 'string' && /^HD-\d{6,12}$/.test(item.number) ? item.number : '',
    subject: line(item.subject, 200), category: pick(item.category, CATEGORIES, 'other'), status: pick(item.status, STATUSES, 'open'),
    createdAt: when(item.createdAt), updatedAt: when(item.updatedAt), createdByName: line(item.createdByName, 200),
    tenantId: idOf(item.tenantId), tenantCode: line(item.tenantCode, 32), companyName: line(item.companyName, 200),
    waiting: item.waiting === true, lastCustomerMessageAt: when(item.lastCustomerMessageAt), lastStaffReplyAt: when(item.lastStaffReplyAt),
  }
}

function threadTicket(item: Record<string, unknown>) {
  return {
    ...ticketView(item), screen: line(item.screen, 200) || null, createdBy: idOf(item.createdBy), closedAt: when(item.closedAt),
    closedBy: item.closedBy === 'staff' || item.closedBy === 'customer' ? item.closedBy : null,
  }
}

function messageView(item: Record<string, unknown>) {
  return {
    id: idOf(item.id), from: item.from === 'staff' ? 'staff' as const : 'customer' as const, authorName: line(item.authorName, 200),
    body: multiline(item.body, bodyMax), createdAt: when(item.createdAt),
  }
}

function hrefOf(kind: string, value: unknown) {
  if (typeof value !== 'string') return null
  if (kind === 'phone' && /^tel:\+?[0-9]{2,30}$/.test(value)) return value
  if (kind === 'email' && /^mailto:[^\s<>"]{3,260}$/.test(value)) return value
  if ((kind === 'line' || kind === 'web') && /^https?:\/\/[^\s<>"]{3,300}$/.test(value)) return value
  return null
}

function contactView(body: Record<string, unknown>) {
  const contact = (body.contact ?? {}) as Record<string, unknown>
  const channels = Array.isArray(contact.channels) ? contact.channels.slice(0, 10) as Record<string, unknown>[] : []
  return {
    channels: channels.map((c) => {
      const kind = pick(c.kind, KINDS, 'web')
      return { kind, label: line(c.label, 60), value: line(c.value, 200), href: hrefOf(kind, c.href) }
    }),
    hours: line(contact.hours, 200), note: multiline(contact.note, 500).trim(),
    updatedAt: when(contact.updatedAt), updatedByName: line(contact.updatedByName, 200) || null,
  }
}

// ---------- อ่าน ----------

/** ตัวนับข้างเมนู: เรื่องที่รอเจ้าหน้าที่ตอบ (ไม่มีสิทธิ์/Core ไม่ตอบ = 0 ไม่ล้มหน้า) */
export async function helpdeskBadge(ctx: Context) {
  if (!canHelpdesk(ctx.staff) || !ctx.core.client) return { open: 0, waiting: 0 }
  try {
    const result = await viaCore(() => client(ctx).helpdeskSummary(call(ctx)))
    const n = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0
    return { open: n(result.body.open), waiting: n(result.body.waiting) }
  } catch (err) {
    if (err instanceof HttpError) return { open: 0, waiting: 0 }
    throw err
  }
}

/** รายการสิ่งที่ต้องทำในหน้าภาพรวม (null = ไม่แสดง) */
export async function helpdeskTodo(ctx: Context) {
  if (!canHelpdesk(ctx.staff)) return null
  const { open } = await helpdeskBadge(ctx)
  return open > 0 ? { key: 'helpdesk', count: open, label: 'เรื่องที่ลูกค้าแจ้งรอเจ้าหน้าที่ตอบ', href: '#/helpdesk' } : null
}

async function tickets(ctx: Context, params: URLSearchParams) {
  needHelpdesk(ctx.staff)
  const query: Record<string, string | undefined> = {}
  for (const key of ['status', 'tenant', 'category', 'q', 'cursor']) {
    const value = params.get(key)?.trim()
    if (!value) continue
    if (value.length > 300 || control.test(value)) throw new HttpError('ตัวกรองไม่ถูกต้อง')
    if (key === 'status' && value !== 'active' && !STATUSES.includes(value as never)) throw new HttpError('สถานะไม่ถูกต้อง')
    if (key === 'category' && !CATEGORIES.includes(value as never)) throw new HttpError('หมวดไม่ถูกต้อง')
    if (key === 'tenant' && !uuidText.test(value)) throw new HttpError('รหัสบริษัทไม่ถูกต้อง')
    if (key === 'q' && value.length > 100) throw new HttpError('คำค้นยาวเกิน 100 ตัวอักษร')
    query[key] = value
  }
  const result = await viaCore(() => client(ctx).helpdeskTickets(call(ctx), query))
  const items = Array.isArray(result.body.items) ? result.body.items as Record<string, unknown>[] : []
  const nextCursor = cursorOf(result.body.nextCursor)
  return { items: items.map(ticketView).filter((item) => item.id), nextCursor, canEditContact: ctx.staff.role === 'owner' }
}

// cursor จาก Core (ลายนิ้วมือขนาดคงที่ FIX2-1224-B HELP-4) ผ่านเฉพาะรูปแบบ base64url ไม่เกิน 300 ตัวอักษร
const cursorOf = (value: unknown) => typeof value === 'string' && /^[A-Za-z0-9_-]{1,300}$/.test(value) ? value : null

// FIX2-1224-B (HELP-3) Core ส่งหน้าข้อความล่าสุด (จำกัดจำนวน/ขนาด) + olderCursor · ?before=<olderCursor> = หน้าเก่ากว่า
async function thread(ctx: Context, rawId: string, params: URLSearchParams) {
  needHelpdesk(ctx.staff)
  const id = uuid(rawId, 'เรื่องที่แจ้ง').toLowerCase()
  for (const key of params.keys()) if (key !== 'before') throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
  const rawBefore = params.get('before')
  const before = rawBefore ? cursorOf(rawBefore) : null
  if (rawBefore && !before) throw new HttpError('ตำแหน่งข้อความก่อนหน้าไม่ถูกต้อง กรุณาโหลดเรื่องใหม่')
  const result = await viaCore(() => client(ctx).helpdeskTicket(call(ctx), id, before ?? undefined))
  const messages = Array.isArray(result.body.messages) ? result.body.messages as Record<string, unknown>[] : []
  return {
    ticket: threadTicket((result.body.ticket ?? {}) as Record<string, unknown>), messages: messages.map(messageView),
    olderCursor: cursorOf(result.body.olderCursor),
  }
}

async function contact(ctx: Context) {
  needOwner(ctx.staff)
  const result = await viaCore(() => client(ctx).helpdeskContact(call(ctx)))
  return contactView(result.body)
}

// ---------- เขียน ----------

function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
}

// FIX2-1224-B (HELP-6) requestKey = รหัสคำตอบหนึ่งครั้ง (หน้าจอสร้างต่อร่าง และส่งรหัสเดิมเมื่อกดส่งซ้ำหลังล้มเหลว)
// Core เก็บรหัสกับข้อความในธุรกรรมเดียวและคืนข้อความเดิมเมื่อส่งซ้ำ · audit ฝั่ง Service บันทึกครั้งเดียวต่อรหัส (unique index ส่วน 8)
async function reply(ctx: Context, rawId: string, body: Record<string, unknown>) {
  needHelpdesk(ctx.staff)
  only(body, ['body', 'requestKey'])
  const id = uuid(rawId, 'เรื่องที่แจ้ง').toLowerCase()
  if (typeof body.body !== 'string' || !body.body.trim()) throw new HttpError('กรุณาพิมพ์ข้อความตอบ')
  if (body.body.trim().length > bodyMax) throw new HttpError(`ข้อความยาวเกิน ${bodyMax} ตัวอักษร`)
  if (body.requestKey !== undefined && (typeof body.requestKey !== 'string' || !uuidText.test(body.requestKey))) throw new HttpError('รหัสคำขอตอบไม่ถูกต้อง')
  const requestKey = typeof body.requestKey === 'string' ? body.requestKey.toLowerCase() : randomUUID()
  const result = await viaCore(() => client(ctx).helpdeskReply(call(ctx), id, body.body as string, requestKey))
  const ticket = threadTicket((result.body.ticket ?? {}) as Record<string, unknown>)
  const requestId = safeRequestId(result.body.requestId) ?? null
  const replay = result.body.replay === true
  await ctx.db.query(`INSERT INTO dooldoo_service.audit (staff_id, staff_name, action, detail) VALUES ($1, $2, 'helpdesk.reply', $3)
    ON CONFLICT ((detail->>'requestKey')) WHERE action = 'helpdesk.reply' DO NOTHING`,
  [ctx.staff.id, ctx.staff.display_name, JSON.stringify({ ticket: id, number: ticket.number, tenant: ticket.tenantId, requestId, requestKey, ...(replay ? { replay: true } : {}) })])
  return { message: messageView((result.body.message ?? {}) as Record<string, unknown>), ticket, replay }
}

async function changeStatus(ctx: Context, rawId: string, body: Record<string, unknown>) {
  needHelpdesk(ctx.staff)
  only(body, ['status'])
  const id = uuid(rawId, 'เรื่องที่แจ้ง').toLowerCase()
  if (body.status !== 'open' && body.status !== 'closed') throw new HttpError('เลือกปิดเรื่อง หรือเปิดเรื่องอีกครั้ง')
  const result = await viaCore(() => client(ctx).helpdeskStatus(call(ctx), id, body.status as 'open' | 'closed'))
  const ticket = threadTicket((result.body.ticket ?? {}) as Record<string, unknown>)
  if (result.body.changed === true) {
    await audit(ctx.db, ctx.staff, body.status === 'closed' ? 'helpdesk.close' : 'helpdesk.reopen',
      { ticket: id, number: ticket.number, tenant: ticket.tenantId, requestId: safeRequestId(result.body.requestId) ?? null })
  }
  return { ticket }
}

async function saveContact(ctx: Context, body: Record<string, unknown>) {
  needOwner(ctx.staff)
  only(body, ['channels', 'hours', 'note'])
  if (!Array.isArray(body.channels) || body.channels.length > 10) throw new HttpError('ช่องทางติดต่อต้องไม่เกิน 10 ช่องทาง')
  const channels = body.channels.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new HttpError('ช่องทางติดต่อไม่ถูกต้อง')
    const entry = item as Record<string, unknown>
    only(entry, ['kind', 'label', 'value'])
    return { kind: entry.kind, label: entry.label, value: entry.value }
  })
  const payload = { channels, hours: typeof body.hours === 'string' ? body.hours : '', note: typeof body.note === 'string' ? body.note : '' }
  const result = await viaCore(() => client(ctx).helpdeskSaveContact(call(ctx), payload))
  const view = contactView(result.body)
  await audit(ctx.db, ctx.staff, 'helpdesk.contact', {
    channels: view.channels.length, kinds: [...new Set(view.channels.map((c) => c.kind))], requestId: safeRequestId(result.body.requestId) ?? null,
  })
  return view
}

// ---------- dispatch (/api/helpdesk/*) ----------

export async function helpdeskGet(ctx: Context, path: string, params: URLSearchParams) {
  if (path === '/api/helpdesk/badge') return helpdeskBadge(ctx)
  if (path === '/api/helpdesk/tickets') return tickets(ctx, params)
  if (path === '/api/helpdesk/contact') return contact(ctx)
  const one = /^\/api\/helpdesk\/tickets\/([^/]+)$/.exec(path)
  if (one) return thread(ctx, one[1], params)
  return undefined
}

export async function helpdeskPost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/helpdesk/contact') return saveContact(ctx, body)
  const action = /^\/api\/helpdesk\/tickets\/([^/]+)\/(reply|status)$/.exec(path)
  if (action?.[2] === 'reply') return reply(ctx, action[1], body)
  if (action?.[2] === 'status') return changeStatus(ctx, action[1], body)
  return undefined
}

// ข้อความตอบยาวได้ 4000 ตัวอักษร (ภาษาไทย 3 ไบต์/ตัว) จึงรับ body ได้ถึง 16 KiB เฉพาะเส้นทางของส่วนนี้
export const helpdeskBodyLimit = 16 * 1024
