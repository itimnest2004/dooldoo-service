import { audit, hasPermission, type Staff } from './auth.ts'
import { safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import type { Queryable } from './db.ts'
import { client, coreAppUrl, safeText, viaCore } from './support.ts'
import { approverLinked, linkedMessage } from './linked.ts'

// SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ของผู้ใช้ลูกค้า (P0-C · SVC-P2 §3 · มติ ANALYSIS §6)
// Core เป็นเจ้าของ token (สุ่ม เก็บ hash ใช้ครั้งเดียว 24 ชม. ออกใหม่ = ลิงก์เก่าตาย) Service แค่ประกอบลิงก์จาก token ที่ได้ครั้งเดียว
// ห้ามเก็บ token/ลิงก์ในตาราง/audit/log ของ Service · ไม่ส่งอีเมล (เจ้าหน้าที่คัดลอกจากกล่องครั้งเดียว)
// ทางตรง: customer_admin · เป้าหมายเป็น Super User: คำขอ admin_request (user_password_reset) แล้ว customer_approver คนละคนอนุมัติ
//   (กลไกสองคนเดิมของการระงับบริษัท Core ตรวจผู้ขอ ≠ ผู้อนุมัติ ผู้ขอมีสิทธิ์ ความเชื่อมโยง 72 ชม. และรหัสคำขอใช้ครั้งเดียวซ้ำ)

export const RESET_KIND = 'user_password_reset'
const tokenPattern = /^[0-9a-f]{64}$/
const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })
const codeOf = (err: unknown) => err instanceof HttpError ? safeCode(/\(([A-Z0-9_]+)\)$/.exec(err.message)?.[1]) ?? 'REJECTED' : 'ERROR'
const canManage = (staff: Staff) => hasPermission(staff, 'customer_admin')
const canApprove = (staff: Staff) => hasPermission(staff, 'customer_approver')

function reasonOf(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError('กรุณาระบุเหตุผล')
  const reason = value.trim()
  if (reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) throw new HttpError('เหตุผลยาวเกิน 500 ตัวอักษรหรือมีอักขระที่ไม่อนุญาต')
  return reason
}
function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
}
async function deny(ctx: Context, action: string, detail: Record<string, unknown>, message: string, status = 403): Promise<never> {
  await audit(ctx.db, ctx.staff, action, detail)
  throw new HttpError(message, status)
}

// ลิงก์จาก token ที่ Core ส่งครั้งเดียว: ตรวจรูปแบบก่อนประกอบ (token ผิดรูปแบบ = ไม่แสดงลิงก์)
function linkOf(base: URL, token: unknown) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) return null
  const link = new URL(base)
  link.hash = `reset-password=${token}`
  return link.toString()
}

const issueFailure = (err: unknown) => err instanceof HttpError ? err.status : 500

// ทางตรง (เป้าหมายไม่ใช่ Super User) · Core ตอบ 403 APPROVAL_REQUIRED ถ้าเป้าหมายเป็น Super User ของบริษัทใด
export async function issueResetLink(ctx: Context, rawId: string, body: Record<string, unknown>) {
  if (!canManage(ctx.staff)) await deny(ctx, 'user.password_reset_link_denied', { user: idOf(rawId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์จัดการบัญชีลูกค้า')
  const userId = uuid(rawId, 'ผู้ใช้').toLowerCase()
  only(body, ['reason'])
  const reason = reasonOf(body.reason)
  // ตรวจที่อยู่หน้าจอ Core ก่อนขอ token (ตั้งค่าผิด = ไม่ออกลิงก์ที่ใช้ไม่ได้ และไม่ทำให้ลิงก์เดิมตาย)
  const base = coreAppUrl()
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).adminUserPasswordResetLink(call(ctx), userId, { reason }))
  } catch (err) {
    const status = issueFailure(err)
    await audit(ctx.db, ctx.staff, status === 403 || status === 409 ? 'user.password_reset_link_denied' : 'user.password_reset_link_failed',
      { user: userId, code: codeOf(err), status })
    throw err
  }
  return answer(ctx, base, result, { userId, reason, requester: ctx.staff.id, twoPerson: false })
}

async function answer(ctx: Context, base: URL, result: CoreResult, at: { userId: string, reason: string, requester: string, twoPerson: boolean, request?: string },
  db: Queryable = ctx.db) {
  const body = result.body as Record<string, unknown>
  const requestId = safeRequestId(body.requestId) ?? null
  const link = idOf(body.userId) === at.userId ? linkOf(base, body.resetToken) : null
  const expiresAt = when(body.expiresAt)
  if (!link) {
    // Core ออกแล้วแต่คำตอบไม่ใช่ของผู้ใช้นี้/รหัสผิดรูปแบบ: ไม่แสดงลิงก์ (ลิงก์นั้นไม่มีใครถือ หมดอายุเอง) ออกใหม่ได้
    await audit(db, ctx.staff, 'user.password_reset_link_failed', { user: at.userId, request: at.request, code: 'BAD_RESPONSE', requestId })
    throw new HttpError('Core ตอบกลับไม่ถูกต้อง ยังไม่มีลิงก์ให้ใช้ กรุณาออกลิงก์ใหม่', 502)
  }
  // audit: เหตุผล เลขอ้างอิงของ Core เวลาหมดอายุ (ไม่มี token/ลิงก์)
  await audit(db, ctx.staff, 'user.password_reset_link', {
    user: at.userId, reason: at.reason, requestId, expiresAt, replacedLiveLink: body.replacedLiveLink === true,
    superUser: body.superUser === true, twoPerson: at.twoPerson, ...(at.twoPerson ? { request: at.request, requester: at.requester } : {}),
  })
  return { link, expiresAt, requestId, replacedLiveLink: body.replacedLiveLink === true }
}

const approverAccountMessage = 'บัญชีนี้เป็นบัญชีผู้อนุมัติ คอนโซลออกลิงก์ตั้งรหัสผ่านให้ไม่ได้ ถ้าผู้อนุมัติลืมรหัสผ่านให้แจ้งทีมปฏิบัติการ'

// คำขอสำหรับเป้าหมายที่เป็น Super User (กล่องรออนุมัติเดิม) · บริษัทที่แสดง = บริษัทแรกที่ผู้ใช้เป็น Super User (Core ตรวจซ้ำทุกบริษัท)
export async function requestResetLink(ctx: Context, rawId: string, body: Record<string, unknown>) {
  if (!canManage(ctx.staff)) await deny(ctx, 'user.password_reset_request_denied', { user: idOf(rawId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์จัดการบัญชีลูกค้า')
  const userId = uuid(rawId, 'ผู้ใช้').toLowerCase()
  only(body, ['reason'])
  const reason = reasonOf(body.reason)
  const detail = (await viaCore(() => client(ctx).adminUser(call(ctx), userId))).body as Record<string, any>
  const memberships = Array.isArray(detail.memberships) ? detail.memberships : []
  const company = memberships.find((m: any) => m?.isSuperUser === true && idOf(m.tenantId) && m.status !== 'removed')
  // SVC-OPS-APPROVER (SEC-APPROVER H-1) บัญชีผู้อนุมัติของหน้าอนุมัติ: คอนโซลออกลิงก์ไม่ได้ทุกทาง (Core ปฏิเสธ APPROVER_ACCOUNT ด้วย) ทีมปฏิบัติการดูแล
  if (detail.approverAccount === true) throw new HttpError(approverAccountMessage, 409)
  if (!company) throw new HttpError('ผู้ใช้นี้ไม่ได้เป็น Super User ออกลิงก์ได้ทันทีโดยไม่ต้องขออนุมัติ', 409)
  const label = [safeText(detail.user?.username, 64), safeText(detail.user?.displayName, 120)].filter(Boolean).join(' · ').slice(0, 200) || userId
  const row = await ctx.db.transaction(async (tx) => {
    const { rows: [created] } = await tx.query<{ id: string }>(
      `INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status, user_id, user_label)
       VALUES ('${RESET_KIND}', $1, $2, $3, $4, $5, $6, 'pending', $7, $8) ON CONFLICT DO NOTHING RETURNING *`,
      [idOf(company.tenantId), safeText(company.tenantCode, 32) || '-', safeText(company.companyName, 200) || '-', reason,
        ctx.staff.id, ctx.staff.display_name, userId, label],
    )
    if (created) await audit(tx, ctx.staff, 'user.password_reset_request', { user: userId, tenant: idOf(company.tenantId), request: created.id, reason })
    return created
  })
  if (!row) throw new HttpError('ผู้ใช้นี้มีคำขอลิงก์ตั้งรหัสผ่านค้างอยู่แล้ว รอผู้อนุมัติหรือยกเลิกคำขอเดิมก่อน', 409)
  return { request: row }
}

type ResetRow = { id: string, kind: string, user_id?: string | null, tenant_id: string, reason: string, requester_id: string, requester_name: string, status: string }

// อนุมัติคำขอลิงก์ (เรียกจาก approveAdminRequest เมื่อ kind = user_password_reset)
// จอง (approving + เส้นตาย) → Core ออกลิงก์ด้วยผู้ขอ/ผู้อนุมัติ/รหัสคำขอ → approved + audit ในธุรกรรมเดียว คืนลิงก์ครั้งเดียว
// ผลไม่ทราบ (timeout/5xx) ไม่ค้าง verifying: ลิงก์ที่อาจออกแล้วไม่มีใครถือ ปิดเป็น failed ให้ขอใหม่ (ลิงก์ใหม่ทำให้ลิงก์เดิมตาย)
export async function approveResetRequest(ctx: Context, row: ResetRow, limits: { ttlHours: number, settleMinutes: number }) {
  const base = { user: row.user_id, request: row.id }
  if (row.requester_id === ctx.staff.id) await deny(ctx, 'user.password_reset_approve_denied', { ...base, code: 'SAME_PERSON' }, 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
  if (await approverLinked(ctx.db, row.requester_id, ctx.staff.id, 'customer_approver')) {
    await deny(ctx, 'user.password_reset_approve_denied', { ...base, code: 'APPROVER_LINKED' }, linkedMessage)
  }
  const app = coreAppUrl()
  const { rows: [claimed] } = await ctx.db.query<{ not_after: string }>(
    `UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = $3, updated_at = now(),
       core_not_after = now() + make_interval(mins => ${limits.settleMinutes})
     WHERE id = $1 AND kind = '${RESET_KIND}' AND status = 'pending' AND created_at > now() - make_interval(hours => ${limits.ttlHours})
     RETURNING to_char(core_not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS not_after`, [row.id, ctx.staff.id, ctx.staff.display_name],
  )
  if (!claimed) throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว (หมดอายุหรือมีผู้ดำเนินการแล้ว) กรุณาโหลดใหม่', 409)
  const close = async (status: 'pending' | 'failed', code: string, retry = false) => ctx.db.transaction(async (tx) => {
    const changed = status === 'pending'
      ? await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'pending', approver_id = NULL, approver_name = NULL, updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id])
      : await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = $2, decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id, code])
    if (changed.rowCount) await audit(tx, ctx.staff, 'user.password_reset_failed', { ...base, code, ...(retry ? { retry: true } : {}) })
  })
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).adminUserPasswordResetLink(call(ctx), row.user_id!, {
      reason: row.reason, requesterStaffId: row.requester_id, serviceRequestId: row.id, notAfter: claimed.not_after,
    }))
  } catch (err) {
    const status = issueFailure(err)
    // ไม่ถึง Core แน่นอน (503 ยังไม่เชื่อม / 429 จำกัดอัตรา): คืนเป็นรออนุมัติ ลองใหม่ด้วยคำขอเดิมได้
    if (status === 503 || status === 429) await close('pending', codeOf(err), true)
    else await close('failed', status >= 400 && status < 500 ? codeOf(err) : 'UNKNOWN_RESULT')
    throw err
  }
  const body = result.body as Record<string, unknown>
  const tied = idOf(body.serviceRequestId) === row.id && idOf(body.userId) === row.user_id
    && idOf(body.approverStaffId) === ctx.staff.id && idOf(body.requesterStaffId) === row.requester_id
  if (!tied || !linkOf(app, body.resetToken)) {
    await close('failed', 'BAD_RESPONSE')
    throw new HttpError('Core ตอบกลับไม่ถูกต้อง ยังไม่มีลิงก์ให้ใช้ กรุณาสร้างคำขอใหม่', 502)
  }
  const requestId = safeRequestId(body.requestId) ?? null
  return ctx.db.transaction(async (tx) => {
    const done = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'approved', decided_at = now(), core_request_id = $2, updated_at = now()
       WHERE id = $1 AND status = 'approving'`, [row.id, requestId],
    )
    if (!done.rowCount) throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างอนุมัติ กรุณาโหลดใหม่', 409)
    const issued = await answer(ctx, app, result, { userId: row.user_id!, reason: row.reason, requester: row.requester_id, twoPerson: true, request: row.id }, tx)
    return { request: { id: row.id, kind: RESET_KIND, status: 'approved' }, ...issued }
  })
}

// คำขอลิงก์ที่ค้าง approving เกินเวลา settle (กระบวนการหยุดกลางทาง): ไม่มีผู้ใดถือลิงก์ ปิดเป็น failed ให้ขอใหม่
export async function settleStuckResetRequests(ctx: Context, settleMinutes: number) {
  await ctx.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string, user_id: string, approver_id: string | null, approver_name: string | null }>(
      `UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'UNKNOWN_RESULT', decided_at = now(), updated_at = now()
       WHERE kind = '${RESET_KIND}' AND status IN ('approving', 'verifying') AND updated_at <= now() - make_interval(mins => ${settleMinutes})
       RETURNING id, user_id, approver_id, approver_name`,
    )
    for (const row of rows) {
      await audit(tx, { id: row.approver_id ?? ctx.staff.id, display_name: row.approver_name ?? ctx.staff.display_name } as Staff,
        'user.password_reset_failed', { user: row.user_id, request: row.id, code: 'UNKNOWN_RESULT', observedBy: ctx.staff.id })
    }
  })
}

// ลิงก์ที่ยังใช้ได้ (จาก Core รายละเอียดผู้ใช้) สำหรับหน้าผู้ใช้: มี/ไม่มี ช่องทาง เวลาหมดอายุ (ไม่มี token)
export function resetLinkView(value: unknown) {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  return { pending: v.pending === true, channel: v.channel === 'tenant' ? 'tenant' : v.channel === 'provider' ? 'provider' : null, expiresAt: when(v.expiresAt) }
}

export const canIssueReset = canManage
export const canApproveReset = canApprove
