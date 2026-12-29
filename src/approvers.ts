import { audit, hasPermission, type Staff } from './auth.ts'
import { safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, safeText, viaCore } from './support.ts'
import { approverLinked, linkedMessage } from './linked.ts'

// SVC-OPS-APPROVER ปิด/เปิดคืนผู้อนุมัติของหน้าอนุมัติใน Core (แพ็ก 1) จากคอนโซล (PACK-APPROVER.md ใน repo หลัก)
// ทะเบียนเป็นของทีมปฏิบัติการ (RBAC-10 §4 · SEC-APPROVER H-1): ผู้อนุมัติใหม่ การผูกบัญชี และรหัสผ่านที่ลืม ทำนอกคอนโซลตามคู่มือ
// - รายชื่อ: อ่านจาก Core (ทะเบียนบุคคล provision_person) · เจ้าของ / customer_admin / customer_approver
//   บอกด้วยว่าบัญชีเจ้าหน้าที่ที่ผูกถูกปิดใน Service แล้วหรือยัง (L-2) ให้หน้าจอเตือนขอปิดผู้อนุมัติ
// - ปิด: เจ้าของหรือ customer_admin ขอ (approver_disable) → customer_approver คนละคนอนุมัติ → Core ปิดสิทธิ์ + ปิด session หน้าอนุมัติ
// - เปิดคืน: เจ้าของขอ (approver_enable) เฉพาะแถวที่ Core บอกว่าเปิดคืนได้ (คอนโซลเคยปิด) → customer_approver คนละคน → Core ตรวจซ้ำ
// กลไกสองคนเดิม (admin_request + approveAdminRequest ของ console.ts) ผู้อนุมัติต้องไม่ใช่ผู้ขอ (Core กันบุคคลเป้าหมายใต้ล็อก) ไม่ผูกกันใน 72 ชม.
// Service ไม่เขียนทะเบียนเอง ทุกการเปลี่ยนไปทาง Core internal API (mTLS) · ไม่มี token/รหัสผ่านในคำขอ/คำตอบ/audit

export const APPROVER_KINDS = ['approver_enable', 'approver_disable'] as const
export type ApproverKind = (typeof APPROVER_KINDS)[number]
export const isApproverKind = (kind: string): kind is ApproverKind => (APPROVER_KINDS as readonly string[]).includes(kind)
const kindsSql = APPROVER_KINDS.map((kind) => `'${kind}'`).join(', ')
const actionOf = (kind: string) => kind === 'approver_enable' ? 'enable' as const : 'disable' as const

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })
const codeOf = (err: unknown) => err instanceof HttpError ? safeCode(/\(([A-Z0-9_]+)\)$/.exec(err.message)?.[1]) ?? 'REJECTED' : 'ERROR'
const opsOnly = 'การเพิ่มผู้อนุมัติใหม่ทำโดยทีมปฏิบัติการ คอนโซลเปิดคืนได้เฉพาะผู้อนุมัติที่ถูกปิดจากคอนโซล'

export const canSeeApprovers = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin') || hasPermission(staff, 'customer_approver')
const canRequestEnable = (staff: Staff) => staff.role === 'owner'
const canRequestDisable = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin')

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

type CoreApprover = { userId: string, username: string, displayName: string, status: 'active' | 'inactive' | 'disabled', linkedStaffId: string | null,
  scriptAccount: boolean, suspended: boolean, openSessions: number, canEnable: boolean,
  lastChange: { action: 'approver.enable' | 'approver.disable', at: string | null, requestId: string | null } | null }

function approverItem(item: Record<string, any>): CoreApprover | null {
  const userId = idOf(item.userId)
  if (!userId) return null
  const status = item.status === 'active' ? 'active' : item.status === 'disabled' ? 'disabled' : 'inactive'
  return {
    userId, username: safeText(item.username, 64), displayName: safeText(item.displayName, 120), status,
    linkedStaffId: idOf(item.linkedStaffId), scriptAccount: item.scriptAccount === true, suspended: item.suspended === true,
    openSessions: num(item.openSessions) ?? 0, canEnable: status === 'inactive' && item.canEnable === true,
    lastChange: item.lastChange && typeof item.lastChange === 'object' ? {
      action: item.lastChange.action === 'approver.disable' ? 'approver.disable' : 'approver.enable',
      at: when(item.lastChange.at), requestId: safeRequestId(item.lastChange.requestId) ?? null,
    } : null,
  }
}

async function coreApprovers(ctx: Context) {
  const body = (await viaCore(() => client(ctx).adminApprovers(call(ctx)))).body as Record<string, unknown>
  const items = (Array.isArray(body.items) ? body.items as Record<string, any>[] : []).slice(0, 200).map(approverItem).filter(Boolean) as CoreApprover[]
  return { items, scriptOnlyApprovers: num(body.scriptOnlyApprovers) ?? 0 }
}

// หน้าผู้อนุมัติ: รายชื่อจาก Core + ชื่อ/สถานะบัญชีเจ้าหน้าที่ที่ผูก (ตาราง staff ของ Service) + คำขอที่ค้าง
export async function approversPage(ctx: Context) {
  if (!canSeeApprovers(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ดูทะเบียนผู้อนุมัติ', 403)
  const core = await coreApprovers(ctx)
  const staffIds = core.items.map((item) => item.linkedStaffId).filter(Boolean) as string[]
  type StaffRow = { id: string, display_name: string, username: string, disabled: boolean }
  const { rows: linked } = staffIds.length
    ? await ctx.db.query<StaffRow>('SELECT id, display_name, username, disabled_at IS NOT NULL AS disabled FROM dooldoo_service.staff WHERE id = ANY($1::uuid[])', [staffIds])
    : { rows: [] as StaffRow[] }
  const staffOf = new Map(linked.map((row) => [row.id, row]))
  const { rows: open } = await ctx.db.query<{ id: string, kind: string, user_id: string, user_label: string | null, reason: string,
    requester_id: string, requester_name: string, status: string, created_at: string }>(
    `SELECT id, kind, user_id, user_label, reason, requester_id, requester_name, status, created_at FROM dooldoo_service.admin_request
     WHERE kind IN (${kindsSql}) AND status IN ('pending', 'approving', 'verifying') ORDER BY created_at LIMIT 100`,
  )
  return {
    items: core.items.map((item) => {
      const bound = item.linkedStaffId ? staffOf.get(item.linkedStaffId) : undefined
      return {
        ...item,
        linkedStaffName: bound ? `${bound.display_name} (${bound.username})` : null,
        // L-2 บัญชีเจ้าหน้าที่ที่ผูกถูกปิดใน Service แต่สิทธิ์อนุมัติที่ Core ยังอยู่ (ไม่ปิดให้อัตโนมัติ หน้าจอเตือนให้ขอปิด)
        linkedStaffDisabled: bound?.disabled === true,
      }
    }),
    scriptOnlyApprovers: core.scriptOnlyApprovers,
    openRequests: open.map((row) => ({
      id: row.id, kind: row.kind, userId: row.user_id, userLabel: row.user_label,
      reason: row.reason, requesterName: row.requester_name, status: row.status, createdAt: row.created_at, mine: row.requester_id === ctx.staff.id,
    })),
    can: { enable: canRequestEnable(ctx.staff), disable: canRequestDisable(ctx.staff), approve: hasPermission(ctx.staff, 'customer_approver') },
  }
}

// สร้างคำขอ (กล่องรออนุมัติเดิม) · เป้าหมายต้องอยู่ในรายชื่อของ Core แล้ว (Core ตรวจซ้ำอีกครั้งตอนอนุมัติ) · บัญชีละหนึ่งคำขอค้าง
export async function createApproverRequest(ctx: Context, body: Record<string, unknown>) {
  only(body, ['action', 'userId', 'reason'])
  const action = body.action
  if (action !== 'enable' && action !== 'disable') throw new HttpError('เลือก เปิดคืน หรือ ปิดผู้อนุมัติ')
  const kind: ApproverKind = action === 'enable' ? 'approver_enable' : 'approver_disable'
  const allowed = action === 'enable' ? canRequestEnable(ctx.staff) : canRequestDisable(ctx.staff)
  if (!allowed) {
    await deny(ctx, `approver.${action}_request_denied`, { user: idOf(body.userId), code: 'FORBIDDEN' },
      action === 'enable' ? 'เฉพาะเจ้าของคอนโซลขอเปิดผู้อนุมัติคืนได้' : 'ต้องเป็นเจ้าของคอนโซลหรือมีสิทธิ์จัดการบัญชีลูกค้า')
  }
  const userId = uuid(body.userId, 'บัญชีผู้ใช้').toLowerCase()
  const reason = reasonOf(body.reason)
  const current = (await coreApprovers(ctx)).items.find((item) => item.userId === userId)
  if (!current) throw new HttpError(`บัญชีนี้ไม่อยู่ในทะเบียนผู้อนุมัติ ${opsOnly}`, 409)
  if (action === 'enable') {
    if (current.status === 'active') throw new HttpError('บัญชีนี้เป็นผู้อนุมัติที่ใช้งานอยู่แล้ว', 409)
    if (current.status === 'disabled') throw new HttpError('บุคคลนี้ถูกปิดในทะเบียนโดยทีมปฏิบัติการ เปิดคืนจากคอนโซลไม่ได้', 409)
    if (!current.canEnable) throw new HttpError(opsOnly, 409)
    if (current.suspended) throw new HttpError('บัญชีนี้ถูกระงับอยู่ เปิดคืนเป็นผู้อนุมัติไม่ได้', 409)
  } else if (current.status !== 'active') {
    throw new HttpError('บัญชีนี้ไม่ได้เป็นผู้อนุมัติที่ใช้งานอยู่', 409)
  }
  const label = [current.username, current.displayName].filter(Boolean).join(' · ').slice(0, 200) || userId
  const row = await ctx.db.transaction(async (tx) => {
    const { rows: [created] } = await tx.query<{ id: string }>(
      `INSERT INTO dooldoo_service.admin_request (kind, reason, requester_id, requester_name, status, user_id, user_label)
       VALUES ($1, $2, $3, $4, 'pending', $5, $6) ON CONFLICT DO NOTHING RETURNING *`,
      [kind, reason, ctx.staff.id, ctx.staff.display_name, userId, label],
    )
    if (created) await audit(tx, ctx.staff, `approver.${action}_request`, { user: userId, request: created.id, reason })
    return created
  })
  if (!row) throw new HttpError('บัญชีนี้มีคำขอเกี่ยวกับผู้อนุมัติค้างอยู่แล้ว รอผู้อนุมัติหรือยกเลิกคำขอเดิมก่อน', 409)
  return { request: row }
}

type ApproverRow = { id: string, kind: string, user_id?: string | null, user_label?: string | null, reason: string,
  requester_id: string, requester_name: string, status: string }

// อนุมัติ (เรียกจาก approveAdminRequest เมื่อ kind = approver_*) แบบเดียวกับลิงก์ตั้งรหัสผ่าน: จอง approving + เส้นตาย → Core → approved + audit
// บุคคลเป้าหมาย (บัญชีเจ้าหน้าที่ที่ทีมปฏิบัติการผูกไว้) อนุมัติเองไม่ได้: Core ตรวจใต้ล็อกแล้วตอบ 403 SAME_PERSON
// ผลไม่ทราบ (timeout/5xx) = failed UNKNOWN_RESULT (สถานะจริงดูได้จากรายชื่อที่อ่านจาก Core ซึ่งบอกคำขอล่าสุดที่เปลี่ยนแต่ละบัญชี)
export async function approveApproverRequest(ctx: Context, row: ApproverRow, limits: { ttlHours: number, settleMinutes: number }) {
  const action = actionOf(row.kind)
  const base = { user: row.user_id, request: row.id }
  if (row.requester_id === ctx.staff.id) await deny(ctx, `approver.${action}_approve_denied`, { ...base, code: 'SAME_PERSON' }, 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
  if (await approverLinked(ctx.db, row.requester_id, ctx.staff.id, 'customer_approver')) {
    await deny(ctx, `approver.${action}_approve_denied`, { ...base, code: 'APPROVER_LINKED' }, linkedMessage)
  }
  const { rows: [claimed] } = await ctx.db.query<{ not_after: string }>(
    `UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = $3, updated_at = now(),
       core_not_after = now() + make_interval(mins => ${limits.settleMinutes})
     WHERE id = $1 AND kind = $4 AND status = 'pending' AND created_at > now() - make_interval(hours => ${limits.ttlHours})
     RETURNING to_char(core_not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS not_after`, [row.id, ctx.staff.id, ctx.staff.display_name, row.kind],
  )
  if (!claimed) throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว (หมดอายุหรือมีผู้ดำเนินการแล้ว) กรุณาโหลดใหม่', 409)
  const close = async (status: 'pending' | 'failed', code: string, retry = false) => ctx.db.transaction(async (tx) => {
    const changed = status === 'pending'
      ? await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'pending', approver_id = NULL, approver_name = NULL, updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id])
      : await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = $2, decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id, code])
    if (changed.rowCount) await audit(tx, ctx.staff, `approver.${action}_failed`, { ...base, code, ...(retry ? { retry: true } : {}) })
  })
  const payload = { reason: row.reason, requesterStaffId: row.requester_id, serviceRequestId: row.id, notAfter: claimed.not_after }
  let result: CoreResult
  try {
    result = await viaCore(() => action === 'enable'
      ? client(ctx).adminApproverEnable(call(ctx), row.user_id!, payload)
      : client(ctx).adminApproverDisable(call(ctx), row.user_id!, payload))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    // ไม่ถึง Core แน่นอน (503 ยังไม่เชื่อม / 429 จำกัดอัตรา): คืนเป็นรออนุมัติ ลองใหม่ด้วยคำขอเดิมได้
    if (status === 503 || status === 429) await close('pending', codeOf(err), true)
    else await close('failed', status >= 400 && status < 500 ? codeOf(err) : 'UNKNOWN_RESULT')
    throw err
  }
  const body = result.body as Record<string, unknown>
  const tied = idOf(body.serviceRequestId) === row.id && idOf(body.userId) === row.user_id
    && idOf(body.approverStaffId) === ctx.staff.id && idOf(body.requesterStaffId) === row.requester_id
  if (!tied) {
    await close('failed', 'BAD_RESPONSE')
    throw new HttpError('Core ตอบกลับไม่ตรงกับคำขอ ตรวจสถานะจริงในหน้าผู้อนุมัติ แล้วสร้างคำขอใหม่ถ้ายังจำเป็น', 502)
  }
  const requestId = safeRequestId(body.requestId) ?? null
  return ctx.db.transaction(async (tx) => {
    const done = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'approved', decided_at = now(), core_request_id = $2, updated_at = now()
       WHERE id = $1 AND status = 'approving'`, [row.id, requestId],
    )
    if (!done.rowCount) throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างอนุมัติ กรุณาโหลดใหม่', 409)
    await audit(tx, ctx.staff, `approver.${action}`, {
      ...base, requester: row.requester_id, reason: row.reason, requestId, sessionsRevoked: num(body.sessionsRevoked),
    })
    return { request: { id: row.id, kind: row.kind, status: 'approved' }, status: action === 'enable' ? 'active' : 'inactive', requestId }
  })
}

// คำขอที่ค้าง approving เกินเวลา settle (กระบวนการหยุดกลางทาง): ปิดเป็น failed UNKNOWN_RESULT ให้ตรวจรายชื่อจาก Core แล้วขอใหม่ถ้าจำเป็น
export async function settleStuckApproverRequests(ctx: Context, settleMinutes: number) {
  await ctx.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string, kind: string, user_id: string, approver_id: string | null, approver_name: string | null }>(
      `UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'UNKNOWN_RESULT', decided_at = now(), updated_at = now()
       WHERE kind IN (${kindsSql}) AND status IN ('approving', 'verifying') AND updated_at <= now() - make_interval(mins => ${settleMinutes})
       RETURNING id, kind, user_id, approver_id, approver_name`,
    )
    for (const row of rows) {
      await audit(tx, { id: row.approver_id ?? ctx.staff.id, display_name: row.approver_name ?? ctx.staff.display_name } as Staff,
        `approver.${actionOf(row.kind)}_failed`, { user: row.user_id, request: row.id, code: 'UNKNOWN_RESULT', observedBy: ctx.staff.id })
    }
  })
}

export async function approversGet(ctx: Context, path: string) {
  if (path === '/api/console/approvers') return approversPage(ctx)
  return undefined
}

export async function approversPost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/console/approvers/requests') return createApproverRequest(ctx, body)
  return undefined
}
