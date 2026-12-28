import { audit, hasPermission, type Staff } from './auth.ts'
import { safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, safeText, viaCore } from './support.ts'
import { adminRequestLimits } from './console.ts'

// SVC-OPS-1229 แพ็ก 5 (P1-H) แพ็กเกจ วันหมดอายุ และการชำระของบริษัทลูกค้า (docs/plan/artifact/SVC-OPS-1229/PACK-5.md ใน repo หลัก)
// - ข้อมูลอยู่ที่ Core (dooldoo.tenant_subscription / tenant_payment) Service อ่าน/เขียนผ่าน Core internal API (mTLS) เท่านั้น ไม่มีตารางของตัวเอง
// - มติเจ้าของ: คิดต่อบริษัท + โมดูลเสริม · ผู้ใช้สูงสุดตามแพ็กเกจ · บันทึกการชำระด้วยมือ · เตือนก่อนหมดอายุ 7 วัน
//   เกินวันหมดอายุ 30 วัน = ขึ้นใน "สิ่งที่ต้องทำ" และชวนสร้างคำขอระงับ (คำขอสองคนเดิม /api/console/admin-requests) · ไม่ระงับเองเด็ดขาด
// - สิทธิ์: ดู = เจ้าของ / customer_admin / customer_approver · แก้แพ็กเกจและบันทึกการชำระ = เจ้าของ / customer_admin (Core ตรวจซ้ำสด)
// - audit ฝั่ง Service: billing.subscription_set / billing.payment_record (+ _denied / _failed) ไม่เก็บหมายเหตุหรือเลขบัญชี
// - คำตอบของ Core กรองด้วย allowlist ก่อนส่งให้หน้าจอ ไม่ log คำตอบดิบ

export const canReadBilling = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin') || hasPermission(staff, 'customer_approver')
export const canEditBilling = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin')

const DATE = /^\d{4}-\d{2}-\d{2}$/
const MONEY = /^\d{1,12}\.\d{2}$/
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const STATUSES = ['none', 'active', 'expiring', 'overdue'] as const
const MODULES = ['hr', 'transportation'] as const
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null
const date = (value: unknown) => typeof value === 'string' && DATE.test(value) ? value : null
const money = (value: unknown) => typeof value === 'string' && MONEY.test(value) ? value : null
const int = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null
const id = (value: unknown) => typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })

function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
}

// ชื่อเจ้าหน้าที่จากทะเบียน Service (Core เก็บแค่รหัส)
async function staffNames(ctx: Context, ids: (string | null)[]) {
  const list = [...new Set(ids.filter((v): v is string => !!v))]
  if (!list.length) return new Map<string, string>()
  const { rows } = await ctx.db.query<{ id: string, display_name: string }>('SELECT id, display_name FROM dooldoo_service.staff WHERE id = ANY($1::uuid[])', [list])
  return new Map(rows.map((row) => [row.id, row.display_name]))
}

export function stateView(raw: any) {
  const status = STATUSES.includes(raw?.status) ? raw.status as (typeof STATUSES)[number] : 'none'
  return { status, daysLeft: int(raw?.daysLeft), daysOverdue: int(raw?.daysOverdue), suggestSuspension: raw?.suggestSuspension === true }
}

function subscriptionView(raw: any) {
  if (!raw || typeof raw !== 'object') return null
  return {
    planName: safeText(raw.planName, 80), billingCycle: raw.billingCycle === 'yearly' ? 'yearly' : 'monthly', baseFee: money(raw.baseFee),
    addons: (Array.isArray(raw.addons) ? raw.addons : []).filter((a: any) => MODULES.includes(a?.module) && money(a?.fee))
      .map((a: any) => ({ module: a.module as (typeof MODULES)[number], fee: a.fee as string })),
    totalFee: money(raw.totalFee), maxUsers: int(raw.maxUsers), startsOn: date(raw.startsOn), expiresOn: date(raw.expiresOn),
    note: safeText(raw.note, 500) || null, version: int(raw.version), updatedAt: when(raw.updatedAt), updatedBy: id(raw.updatedBy),
  }
}

// คำขอระงับที่ค้างอยู่ของบริษัท (คิวสองคนเดิม) ใช้ซ่อนปุ่ม "สร้างคำขอระงับ" เมื่อมีคำขอแล้ว
async function openSuspensionRequests(ctx: Context, tenantIds: string[]) {
  if (!tenantIds.length) return new Set<string>()
  const { rows } = await ctx.db.query<{ tenant_id: string }>(`SELECT DISTINCT tenant_id FROM dooldoo_service.admin_request
    WHERE tenant_id = ANY($1::uuid[]) AND kind = 'tenant_suspend'
      AND (status IN ('approving', 'verifying') OR (status = 'pending' AND created_at > now() - make_interval(hours => $2::int)))`, [tenantIds, adminRequestLimits.ttlHours])
  return new Set(rows.map((row) => row.tenant_id))
}

export async function companyBilling(ctx: Context, tenantId: string) {
  if (!canReadBilling(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ดูแพ็กเกจและการชำระของบริษัท', 403)
  const result = await viaCore(() => client(ctx).adminTenantSubscription(call(ctx), tenantId))
  const body = result.body as Record<string, any>
  const payments = (Array.isArray(body.payments) ? body.payments : []).slice(0, 100)
  const history = (Array.isArray(body.history) ? body.history : []).slice(0, 100)
  const subscription = subscriptionView(body.subscription)
  const names = await staffNames(ctx, [subscription?.updatedBy ?? null, ...payments.map((p: any) => id(p.recordedBy)), ...history.map((h: any) => id(h.staffId))])
  const name = (value: unknown) => (id(value) && names.get(id(value)!)) || 'เจ้าหน้าที่ (ไม่พบชื่อ)'
  const open = await openSuspensionRequests(ctx, [tenantId])
  return {
    tenantId: id(body.tenantId), tenantCode: typeof body.tenantCode === 'string' && /^C[0-9]{6}$/.test(body.tenantCode) ? body.tenantCode : null,
    companyName: safeText(body.companyName, 200), suspended: body.suspended === true, today: date(body.today),
    subscription: subscription && { ...subscription, updatedByName: subscription.updatedBy ? name(subscription.updatedBy) : null },
    state: stateView(body.state),
    usage: { activeUsers: int(body.usage?.activeUsers), maxUsers: int(body.usage?.maxUsers), overLimit: body.usage?.overLimit === true },
    entitlements: { hr: body.entitlements?.hr === true, transportation: body.entitlements?.transportation === true },
    payments: payments.map((p: any) => ({
      id: typeof p.id === 'string' && /^\d{1,18}$/.test(p.id) ? p.id : null, paidOn: date(p.paidOn), amount: money(p.amount),
      coversFrom: date(p.coversFrom), coversTo: date(p.coversTo), note: safeText(p.note, 500) || null,
      recordedBy: name(p.recordedBy), recordedAt: when(p.recordedAt), expiresBefore: date(p.expiresBefore), expiresAfter: date(p.expiresAfter),
    })),
    history: history.filter((h: any) => h.action === 'billing.subscription_set' || h.action === 'billing.payment_record').map((h: any) => ({
      action: h.action as string, staffName: name(h.staffId), reason: safeText(h.reason, 500), at: when(h.at),
      amount: money(h.detail?.amount), coversFrom: date(h.detail?.coversFrom), coversTo: date(h.detail?.coversTo),
      expiresBefore: date(h.detail?.expiresBefore), expiresAfter: date(h.detail?.expiresAfter) ?? date(h.detail?.expiresOn),
      planName: safeText(h.detail?.planName, 80) || null, maxUsers: int(h.detail?.maxUsers),
    })),
    openSuspensionRequest: open.has(tenantId),
    can: { edit: canEditBilling(ctx.staff), requestSuspension: hasPermission(ctx.staff, 'customer_admin') },
  }
}

// รายการที่ต้องดูแล (หน้าแพ็กเกจ + สิ่งที่ต้องทำ) · แคช 60 วินาทีต่อ session ไม่ให้ภาพรวมกินโควตาถัง admin ของ Core
let attentionCache: { at: number, token: string, value: Promise<CoreResult> } | null = null
const ATTENTION_CACHE_MS = 60_000
export function clearBillingCache() {
  attentionCache = null
}

async function fetchAttention(ctx: Context) {
  const now = Date.now()
  if (!attentionCache || attentionCache.token !== ctx.token || now - attentionCache.at > ATTENTION_CACHE_MS) {
    const value = viaCore(() => client(ctx).adminBillingAttention(call(ctx)))
    attentionCache = { at: now, token: ctx.token, value }
    value.catch(() => { if (attentionCache?.value === value) attentionCache = null })
  }
  return attentionCache.value
}

export async function attentionList(ctx: Context) {
  if (!canReadBilling(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ดูแพ็กเกจและการชำระของบริษัท', 403)
  const result = await fetchAttention(ctx)
  const body = result.body as Record<string, any>
  const raw = (Array.isArray(body.items) ? body.items : []).slice(0, 200)
  const open = await openSuspensionRequests(ctx, raw.map((item: any) => id(item.tenantId)).filter((v: string | null): v is string => !!v))
  const items = raw.filter((item: any) => id(item.tenantId)).map((item: any) => {
    const tenantId = id(item.tenantId)!
    return {
      tenantId, tenantCode: typeof item.tenantCode === 'string' && /^C[0-9]{6}$/.test(item.tenantCode) ? item.tenantCode : null,
      companyName: safeText(item.companyName, 200), planName: safeText(item.planName, 80), expiresOn: date(item.expiresOn),
      suspended: item.suspended === true, activeUsers: int(item.activeUsers), maxUsers: int(item.maxUsers), ...stateView(item),
      openSuspensionRequest: open.has(tenantId),
    }
  })
  return { items, truncated: body.truncated === true, today: date(body.today), can: { edit: canEditBilling(ctx.staff), requestSuspension: hasPermission(ctx.staff, 'customer_admin') } }
}

// "สิ่งที่ต้องทำ" ของภาพรวม: ค้างชำระเกิน 30 วัน (ยังไม่ระงับ ไม่มีคำขอค้าง) · ค้างชำระ · ใกล้หมดอายุ 7 วัน · Core ไม่ตอบ/ไม่มีสิทธิ์ = ไม่แสดง
export async function billingTodo(ctx: Context) {
  if (!ctx.core.client || !canReadBilling(ctx.staff)) return []
  try {
    const { items } = await attentionList(ctx)
    const suggest = items.filter((i: any) => i.suggestSuspension && !i.suspended && !i.openSuspensionRequest).length
    const overdue = items.filter((i: any) => i.status === 'overdue' && !i.suggestSuspension).length
    const expiring = items.filter((i: any) => i.status === 'expiring').length
    return [
      { key: 'billing_suspend', count: suggest, label: 'บริษัทค้างชำระเกิน 30 วัน พิจารณาสร้างคำขอระงับ (ระบบไม่ระงับเอง)', href: '#/billing', level: 'error' },
      { key: 'billing_overdue', count: overdue, label: 'บริษัทเลยวันหมดอายุแพ็กเกจ (ค้างชำระ)', href: '#/billing', level: 'warn' },
      { key: 'billing_expiring', count: expiring, label: 'บริษัทที่แพ็กเกจจะหมดอายุภายใน 7 วัน', href: '#/billing', level: 'warn' },
    ].filter((item) => item.count > 0)
  } catch {
    return []
  }
}

// เรียก Core แบบเขียน: สำเร็จ/ถูกปฏิเสธ/ไม่สำเร็จ บันทึก audit ฝั่ง Service ทุกกรณี (ยกเว้นข้อมูลไม่ถูกต้อง 400) เก็บแค่สถานะ ไม่เก็บข้อความ
async function write(ctx: Context, action: string, detail: Record<string, unknown>, work: () => Promise<CoreResult>) {
  try {
    return await viaCore(work)
  } catch (err) {
    const status = err instanceof HttpError ? err.status : null
    if (status !== 400) await audit(ctx.db, ctx.staff, status === 403 ? `${action}_denied` : `${action}_failed`, { ...detail, status }).catch(() => undefined)
    throw err
  }
}

async function deny(ctx: Context, action: string, detail: Record<string, unknown>, message: string): Promise<never> {
  await audit(ctx.db, ctx.staff, `${action}_denied`, { ...detail, code: 'FORBIDDEN' })
  throw new HttpError(message, 403)
}

export async function setSubscription(ctx: Context, tenantId: string, body: Record<string, unknown>) {
  if (!canEditBilling(ctx.staff)) await deny(ctx, 'billing.subscription_set', { tenantId }, 'ไม่มีสิทธิ์แก้แพ็กเกจของบริษัท')
  only(body, ['planName', 'billingCycle', 'baseFee', 'addons', 'maxUsers', 'startsOn', 'expiresOn', 'note', 'reason', 'expectedVersion'])
  const payload: Record<string, unknown> = {
    planName: body.planName, billingCycle: body.billingCycle, baseFee: body.baseFee, addons: body.addons, maxUsers: body.maxUsers,
    startsOn: body.startsOn, expiresOn: body.expiresOn, reason: body.reason, expectedVersion: body.expectedVersion ?? null,
    ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note } : {}),
  }
  const result = await write(ctx, 'billing.subscription_set', { tenantId }, () => client(ctx).adminSetTenantSubscription(call(ctx), tenantId, payload))
  const answer = result.body as Record<string, any>
  const subscription = subscriptionView(answer.subscription)
  clearBillingCache()
  await audit(ctx.db, ctx.staff, 'billing.subscription_set', {
    tenantId, tenantCode: answer.tenantCode ?? null, planName: subscription?.planName ?? null, maxUsers: subscription?.maxUsers ?? null,
    startsOn: subscription?.startsOn ?? null, expiresOn: subscription?.expiresOn ?? null, totalFee: subscription?.totalFee ?? null,
    version: subscription?.version ?? null, reason: safeText(body.reason, 500), coreRequestId: safeRequestId(result.requestId) ?? null,
  })
  return { subscription, state: stateView(answer.state) }
}

export async function recordPayment(ctx: Context, tenantId: string, body: Record<string, unknown>) {
  if (!canEditBilling(ctx.staff)) await deny(ctx, 'billing.payment_record', { tenantId }, 'ไม่มีสิทธิ์บันทึกการชำระ')
  only(body, ['paidOn', 'amount', 'coversFrom', 'coversTo', 'note', 'requestKey'])
  const requestKey = uuid(body.requestKey, 'รหัสคำขอ').toLowerCase()
  const payload: Record<string, unknown> = {
    paidOn: body.paidOn, amount: body.amount, coversFrom: body.coversFrom, coversTo: body.coversTo, serviceRequestId: requestKey,
    ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note } : {}),
  }
  const result = await write(ctx, 'billing.payment_record', { tenantId, requestKey }, () => client(ctx).adminRecordTenantPayment(call(ctx), tenantId, payload))
  const answer = result.body as Record<string, any>
  clearBillingCache()
  // ส่งซ้ำ (Core ตอบ replay) ไม่บันทึกซ้ำ
  if (answer.replay !== true) {
    await audit(ctx.db, ctx.staff, 'billing.payment_record', {
      tenantId, requestKey, paymentId: typeof answer.paymentId === 'string' ? answer.paymentId.slice(0, 20) : null,
      amount: typeof body.amount === 'string' && /^\d{1,12}(?:\.\d{1,2})?$/.test(body.amount) ? body.amount : null,
      paidOn: date(body.paidOn), coversFrom: date(body.coversFrom), coversTo: date(body.coversTo),
      expiresBefore: date(answer.expiresBefore), expiresAfter: date(answer.expiresAfter), coreRequestId: safeRequestId(result.requestId) ?? null,
      coreCode: safeCode(answer.code) ?? null,
    })
  }
  return { paymentId: answer.paymentId ?? null, expiresBefore: date(answer.expiresBefore), expiresAfter: date(answer.expiresAfter), replay: answer.replay === true }
}

export async function billingGet(ctx: Context, path: string, params: URLSearchParams) {
  if ([...params.keys()].length) throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
  if (path === '/api/billing/attention') return attentionList(ctx)
  const match = /^\/api\/billing\/companies\/([^/]+)$/.exec(path)
  if (match) return companyBilling(ctx, uuid(match[1], 'บริษัท').toLowerCase())
  return undefined
}

export async function billingPost(ctx: Context, path: string, body: Record<string, unknown>) {
  const match = /^\/api\/billing\/companies\/([^/]+)\/(subscription|payments)$/.exec(path)
  if (!match) return undefined
  const tenantId = uuid(match[1], 'บริษัท').toLowerCase()
  return match[2] === 'subscription' ? setSubscription(ctx, tenantId, body) : recordPayment(ctx, tenantId, body)
}
