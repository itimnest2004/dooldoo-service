import { audit, hasPermission, type Staff } from './auth.ts'
import { safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, safeText, viaCore } from './support.ts'

// SVC-OPS-1229 แพ็ก 5 (P1-I) ประกาศ/แจ้งปิดปรับปรุงถึงลูกค้า (ข้อเสนอ SVC-P2 §4) docs/plan/artifact/SVC-OPS-1229/PACK-5.md ใน repo หลัก
// - ประกาศเก็บที่ Core (dooldoo.system_announcement) Service สร้าง/ยกเลิก/ดูผ่าน Core internal API เท่านั้น แอปลูกค้าอ่านจาก auth/me ของ Core
// - ข้อความล้วน: Service ส่งต่อตามที่พิมพ์ (Core ตรวจรูปแบบ) หน้าจอทุกที่แสดงเป็นตัวอักษร ไม่ render HTML/Markdown/ลิงก์
// - สิทธิ์: ดู = เจ้าของ / customer_admin / support · สร้าง/ยกเลิก = เจ้าของ / customer_admin (Core ตรวจซ้ำสด) ต้องมีเหตุผลทุกครั้ง
// - audit ฝั่ง Service: notice.create / notice.cancel (+ _denied / _failed) เก็บรหัสประกาศ ระดับ ช่วงเวลา จำนวนบริษัท ไม่เก็บเนื้อความ

export const canReadNotice = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin') || hasPermission(staff, 'support')
export const canEditNotice = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin')

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const LEVELS = ['info', 'warning', 'maintenance'] as const
const STATES = ['scheduled', 'active', 'ended', 'cancelled'] as const
const id = (value: unknown) => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })
// เนื้อความ: เก็บการขึ้นบรรทัด (\n) ตัดอักขระควบคุมอื่น (ค่าจาก Core ผ่านการตรวจแล้ว ชั้นนี้กันซ้ำ)
const bodyText = (value: unknown) => typeof value === 'string' ? value.replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, ' ').slice(0, 1000) : ''

function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
}

async function staffNames(ctx: Context, ids: (string | null)[]) {
  const list = [...new Set(ids.filter((v): v is string => !!v))]
  if (!list.length) return new Map<string, string>()
  const { rows } = await ctx.db.query<{ id: string, display_name: string }>('SELECT id, display_name FROM dooldoo_service.staff WHERE id = ANY($1::uuid[])', [list])
  return new Map(rows.map((row) => [row.id, row.display_name]))
}

function view(raw: any, names: Map<string, string>) {
  const name = (value: unknown) => (id(value) && names.get(id(value)!)) || (id(value) ? 'เจ้าหน้าที่ (ไม่พบชื่อ)' : null)
  return {
    id: id(raw?.id), title: safeText(raw?.title, 120), body: bodyText(raw?.body),
    level: LEVELS.includes(raw?.level) ? raw.level as (typeof LEVELS)[number] : 'info',
    state: STATES.includes(raw?.state) ? raw.state as (typeof STATES)[number] : 'ended',
    startsAt: when(raw?.startsAt), endsAt: when(raw?.endsAt), audience: raw?.audience === 'tenants' ? 'tenants' : 'all',
    tenants: (Array.isArray(raw?.tenants) ? raw.tenants : []).slice(0, 200).map((t: any) => ({
      tenantId: id(t?.tenantId), tenantCode: typeof t?.tenantCode === 'string' && /^C[0-9]{6}$/.test(t.tenantCode) ? t.tenantCode : null,
      companyName: safeText(t?.companyName, 200) || null,
    })),
    createdBy: name(raw?.createdBy), createdAt: when(raw?.createdAt), reason: safeText(raw?.reason, 500),
    cancelledAt: when(raw?.cancelledAt), cancelledBy: name(raw?.cancelledBy), cancelReason: safeText(raw?.cancelReason, 500) || null,
  }
}

export async function listNotices(ctx: Context, params: URLSearchParams) {
  if (!canReadNotice(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ดูประกาศถึงลูกค้า', 403)
  for (const key of params.keys()) if (key !== 'state') throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
  const state = params.get('state') === 'current' ? 'current' : 'all'
  const result = await viaCore(() => client(ctx).adminAnnouncements(call(ctx), state))
  const raw = (Array.isArray(result.body.items) ? result.body.items : []).slice(0, 100) as any[]
  const names = await staffNames(ctx, raw.flatMap((item) => [id(item?.createdBy), id(item?.cancelledBy)]))
  return { items: raw.map((item) => view(item, names)).filter((item) => item.id), can: { edit: canEditNotice(ctx.staff) } }
}

// รายชื่อบริษัทสำหรับเลือกกลุ่มเป้าหมาย (รหัส/ชื่อจาก dooldoo.tenant ที่ Service อ่านได้อยู่แล้ว)
export async function noticeCompanies(ctx: Context) {
  if (!canEditNotice(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์จัดการประกาศถึงลูกค้า', 403)
  const { rows } = await ctx.db.query<{ id: string, tenant_code: string, tenant_name: string }>(
    'SELECT id, tenant_code, tenant_name FROM dooldoo.tenant ORDER BY tenant_code LIMIT 2000')
  return { companies: rows.map((row) => ({ tenantId: row.id, tenantCode: row.tenant_code, companyName: row.tenant_name })) }
}

async function write(ctx: Context, action: string, detail: Record<string, unknown>, work: () => Promise<CoreResult>) {
  try {
    return await viaCore(work)
  } catch (err) {
    const status = err instanceof HttpError ? err.status : null
    if (status !== 400) await audit(ctx.db, ctx.staff, status === 403 ? `${action}_denied` : `${action}_failed`, { ...detail, status }).catch(() => undefined)
    throw err
  }
}

async function deny(ctx: Context, action: string, detail: Record<string, unknown>): Promise<never> {
  await audit(ctx.db, ctx.staff, `${action}_denied`, { ...detail, code: 'FORBIDDEN' })
  throw new HttpError('ไม่มีสิทธิ์จัดการประกาศถึงลูกค้า', 403)
}

export async function createNotice(ctx: Context, body: Record<string, unknown>) {
  if (!canEditNotice(ctx.staff)) await deny(ctx, 'notice.create', {})
  only(body, ['title', 'body', 'level', 'startsAt', 'endsAt', 'audience', 'tenantIds', 'reason', 'requestKey'])
  const requestKey = uuid(body.requestKey, 'รหัสคำขอ').toLowerCase()
  const payload: Record<string, unknown> = {
    title: body.title, body: body.body, level: body.level, startsAt: body.startsAt, endsAt: body.endsAt, audience: body.audience, reason: body.reason,
    serviceRequestId: requestKey, ...(body.audience === 'tenants' ? { tenantIds: body.tenantIds } : {}),
  }
  const result = await write(ctx, 'notice.create', { requestKey }, () => client(ctx).adminCreateAnnouncement(call(ctx), payload))
  const names = await staffNames(ctx, [ctx.staff.id])
  const created = view(result.body.announcement, names)
  if (result.body.replay !== true) {
    await audit(ctx.db, ctx.staff, 'notice.create', {
      announcementId: created.id, level: created.level, audience: created.audience, tenantCount: created.tenants.length,
      tenants: created.tenants.map((t: { tenantCode: string | null }) => t.tenantCode).filter(Boolean).slice(0, 50),
      startsAt: created.startsAt, endsAt: created.endsAt, titleLength: created.title.length, bodyLength: created.body.length,
      reason: safeText(body.reason, 500), coreRequestId: safeRequestId(result.requestId) ?? null,
    })
  }
  return { announcement: created, replay: result.body.replay === true }
}

export async function cancelNotice(ctx: Context, announcementId: string, body: Record<string, unknown>) {
  if (!canEditNotice(ctx.staff)) await deny(ctx, 'notice.cancel', { announcementId })
  only(body, ['reason'])
  const result = await write(ctx, 'notice.cancel', { announcementId }, () => client(ctx).adminCancelAnnouncement(call(ctx), announcementId, { reason: body.reason }))
  const names = await staffNames(ctx, [ctx.staff.id])
  const cancelled = view(result.body.announcement, names)
  await audit(ctx.db, ctx.staff, 'notice.cancel', {
    announcementId, level: cancelled.level, reason: safeText(body.reason, 500), coreRequestId: safeRequestId(result.requestId) ?? null,
  })
  return { announcement: cancelled }
}

export async function noticeGet(ctx: Context, path: string, params: URLSearchParams) {
  if (path === '/api/notice/announcements') return listNotices(ctx, params)
  if (path === '/api/notice/companies') {
    if ([...params.keys()].length) throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
    return noticeCompanies(ctx)
  }
  return undefined
}

export async function noticePost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/notice/announcements') return createNotice(ctx, body)
  const match = /^\/api\/notice\/announcements\/([^/]+)\/cancel$/.exec(path)
  if (match) return cancelNotice(ctx, uuid(match[1], 'ประกาศ').toLowerCase(), body)
  return undefined
}
