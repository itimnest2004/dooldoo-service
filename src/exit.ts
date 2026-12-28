import { audit, hasPermission, type Staff } from './auth.ts'
import { safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, coreAppUrl, safeText, viaCore } from './support.ts'
import { approverLinked, linkedMessage } from './linked.ts'

// SVC-OPS-1229 แพ็ก 6 ส่งออกข้อมูลบริษัททั้งชุด + บริษัทที่ปิดแล้วครบกำหนดเก็บข้อมูล (ANALYSIS §3 P1-J §4 P2-K มติ §6 ข้อ 4)
// - ส่งออกตามคำขอเจ้าหน้าที่: admin_request (tenant_export) ผู้ขอ customer_admin → ผู้อนุมัติ customer_approver คนละคน (Core ตรวจซ้ำ SAME_PERSON/72 ชม.)
//   Core คืนรหัสลิงก์ครั้งเดียวในคำตอบการอนุมัติ Service ประกอบลิงก์ <หน้าแอปลูกค้า>/#export-download=<รหัส> แสดงให้ผู้อนุมัติครั้งเดียว
//   Service ไม่เก็บไฟล์ ลิงก์ หรือรหัส (ไม่มีตาราง/ไฟล์/log) ไฟล์สร้างที่ Core ตอนผู้ถือลิงก์ดาวน์โหลด หมดอายุ 24 ชม. ดาวน์โหลดได้จำกัดครั้ง
// - ปิดบริษัท/เปิดคืน: admin_request (tenant_close / tenant_reopen) ผ่าน createAdminRequest/approveAdminRequest เดิมใน console.ts
// - ครบกำหนดเก็บ (retain_until ≤ วันนี้): รายการ + checklist ตาม runbook เท่านั้น ไม่มีปุ่มลบบริษัท/ล้างข้อมูลใน Service (E11)

export const EXPORT_KIND = 'tenant_export'
const tokenPattern = /^[0-9a-f]{64}$/
const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const dateText = /^\d{4}-\d{2}-\d{2}$/
const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null
const day = (value: unknown) => typeof value === 'string' && dateText.test(value) ? value : null
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })
const codeOf = (err: unknown) => err instanceof HttpError ? safeCode(/\(([A-Z0-9_]+)\)$/.exec(err.message)?.[1]) ?? 'REJECTED' : 'ERROR'
const canManage = (staff: Staff) => hasPermission(staff, 'customer_admin')
const canApprove = (staff: Staff) => hasPermission(staff, 'customer_approver')
export const canSeeRetention = (staff: Staff) => staff.role === 'owner' || canManage(staff) || canApprove(staff)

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

// ลิงก์จากรหัสที่ Core ส่งครั้งเดียว: ตรวจรูปแบบก่อนประกอบ
function linkOf(base: URL, token: unknown) {
  if (typeof token !== 'string' || !tokenPattern.test(token)) return null
  const link = new URL(base)
  link.hash = `export-download=${token}`
  return link.toString()
}

// สร้างคำขอส่งออก (กล่องรออนุมัติเดิม) · บริษัทละหนึ่งคำขอค้าง (unique index service_admin_request_export_open)
export async function createExportRequest(ctx: Context, body: Record<string, unknown>) {
  if (!canManage(ctx.staff)) await deny(ctx, 'tenant.export_request_denied', { tenant: idOf(body.tenantId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์จัดการบัญชีลูกค้า')
  only(body, ['tenantId', 'reason'])
  const tenantId = uuid(body.tenantId, 'บริษัท').toLowerCase()
  const reason = reasonOf(body.reason)
  const { rows: [tenant] } = await ctx.db.query<{ tenant_code: string, tenant_name: string }>('SELECT tenant_code, tenant_name FROM dooldoo.tenant WHERE id = $1', [tenantId])
  if (!tenant) throw new HttpError('ไม่พบบริษัท', 404)
  const row = await ctx.db.transaction(async (tx) => {
    const { rows: [created] } = await tx.query<{ id: string }>(
      `INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status)
       VALUES ('${EXPORT_KIND}', $1, $2, $3, $4, $5, $6, 'pending') ON CONFLICT DO NOTHING RETURNING *`,
      [tenantId, tenant.tenant_code, tenant.tenant_name, reason, ctx.staff.id, ctx.staff.display_name],
    )
    if (created) await audit(tx, ctx.staff, 'tenant.export_request', { tenant: tenantId, request: created.id, reason })
    return created
  })
  if (!row) throw new HttpError('บริษัทนี้มีคำขอส่งออกข้อมูลค้างอยู่แล้ว รอผู้อนุมัติหรือยกเลิกคำขอเดิมก่อน', 409)
  return { request: row }
}

type ExportRow = { id: string, kind: string, tenant_id: string, reason: string, requester_id: string, requester_name: string, status: string }

// อนุมัติคำขอส่งออก (เรียกจาก approveAdminRequest เมื่อ kind = tenant_export) แบบเดียวกับลิงก์ตั้งรหัสผ่าน (แพ็ก 2)
// จอง (approving + เส้นตาย) → Core ออกลิงก์ → approved + audit ในธุรกรรมเดียว คืนลิงก์ครั้งเดียว
// ผลไม่ทราบ (timeout/5xx) ไม่ค้าง verifying: ลิงก์ที่อาจออกแล้วไม่มีใครถือ (หมดอายุเองใน 24 ชม.) ปิดเป็น failed ให้ขอใหม่
export async function approveExportRequest(ctx: Context, row: ExportRow, limits: { ttlHours: number, settleMinutes: number }) {
  const base = { tenant: row.tenant_id, request: row.id }
  if (row.requester_id === ctx.staff.id) await deny(ctx, 'tenant.export_approve_denied', { ...base, code: 'SAME_PERSON' }, 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
  if (await approverLinked(ctx.db, row.requester_id, ctx.staff.id, 'customer_approver')) {
    await deny(ctx, 'tenant.export_approve_denied', { ...base, code: 'APPROVER_LINKED' }, linkedMessage)
  }
  const app = coreAppUrl()
  const { rows: [claimed] } = await ctx.db.query<{ not_after: string }>(
    `UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = $3, updated_at = now(),
       core_not_after = now() + make_interval(mins => ${limits.settleMinutes})
     WHERE id = $1 AND kind = '${EXPORT_KIND}' AND status = 'pending' AND created_at > now() - make_interval(hours => ${limits.ttlHours})
     RETURNING to_char(core_not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS not_after`, [row.id, ctx.staff.id, ctx.staff.display_name],
  )
  if (!claimed) throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว (หมดอายุหรือมีผู้ดำเนินการแล้ว) กรุณาโหลดใหม่', 409)
  const close = async (status: 'pending' | 'failed', code: string, retry = false) => ctx.db.transaction(async (tx) => {
    const changed = status === 'pending'
      ? await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'pending', approver_id = NULL, approver_name = NULL, updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id])
      : await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = $2, decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id, code])
    if (changed.rowCount) await audit(tx, ctx.staff, 'tenant.export_failed', { ...base, code, ...(retry ? { retry: true } : {}) })
  })
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).adminTenantExport(call(ctx), row.tenant_id, {
      reason: row.reason, requesterStaffId: row.requester_id, serviceRequestId: row.id, notAfter: claimed.not_after,
    }))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    if (status === 503 || status === 429) await close('pending', codeOf(err), true)
    else await close('failed', status >= 400 && status < 500 ? codeOf(err) : 'UNKNOWN_RESULT')
    throw err
  }
  const body = result.body as Record<string, unknown>
  const tied = idOf(body.serviceRequestId) === row.id && idOf(body.tenantId) === row.tenant_id
    && idOf(body.approverStaffId) === ctx.staff.id && idOf(body.requesterStaffId) === row.requester_id
  const link = tied ? linkOf(app, body.exportToken) : null
  if (!link) {
    await close('failed', 'BAD_RESPONSE')
    throw new HttpError('Core ตอบกลับไม่ถูกต้อง ยังไม่มีลิงก์ให้ใช้ กรุณาสร้างคำขอใหม่', 502)
  }
  const requestId = safeRequestId(body.requestId) ?? null
  const expiresAt = when(body.expiresAt)
  const maxDownloads = num(body.maxDownloads)
  return ctx.db.transaction(async (tx) => {
    const done = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'approved', decided_at = now(), core_request_id = $2, updated_at = now()
       WHERE id = $1 AND status = 'approving'`, [row.id, requestId],
    )
    if (!done.rowCount) throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างอนุมัติ กรุณาโหลดใหม่', 409)
    // audit: เหตุผล ผู้ขอ เลขอ้างอิงของ Core เวลาหมดอายุ (ไม่มีรหัส/ลิงก์)
    await audit(tx, ctx.staff, 'tenant.export', { ...base, requester: row.requester_id, reason: row.reason, requestId, expiresAt, maxDownloads })
    return { request: { id: row.id, kind: EXPORT_KIND, status: 'approved' }, link, expiresAt, maxDownloads, requestId }
  })
}

// คำขอส่งออกที่ค้าง approving เกินเวลา settle: ไม่มีผู้ใดถือลิงก์ ปิดเป็น failed ให้ขอใหม่
export async function settleStuckExportRequests(ctx: Context, settleMinutes: number) {
  await ctx.db.transaction(async (tx) => {
    const { rows } = await tx.query<{ id: string, tenant_id: string, approver_id: string | null, approver_name: string | null }>(
      `UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'UNKNOWN_RESULT', decided_at = now(), updated_at = now()
       WHERE kind = '${EXPORT_KIND}' AND status IN ('approving', 'verifying') AND updated_at <= now() - make_interval(mins => ${settleMinutes})
       RETURNING id, tenant_id, approver_id, approver_name`,
    )
    for (const row of rows) {
      await audit(tx, { id: row.approver_id ?? ctx.staff.id, display_name: row.approver_name ?? ctx.staff.display_name } as Staff,
        'tenant.export_failed', { tenant: row.tenant_id, request: row.id, code: 'UNKNOWN_RESULT', observedBy: ctx.staff.id })
    }
  })
}

// ขั้นตอนเมื่อครบกำหนดเก็บ (ทำนอกคอนโซลตาม runbook โดยผู้มีสิทธิ์ฐานข้อมูล สองคน) แสดงเป็นรายการตรวจ ไม่มีปุ่มลงมือ
export const RETENTION_CHECKLIST = [
  'ยืนยันกับลูกค้า (ถ้ายังติดต่อได้) ว่าไม่มีคดีความ การตรวจสอบภาษี หรือคำสั่งให้เก็บข้อมูลต่อ หากมี ให้หยุดไว้ก่อนและบันทึกเหตุผลในบันทึกการติดต่อ (บริษัทยังขึ้นในรายการนี้จนกว่าจะดำเนินการ)',
  'ส่งออกข้อมูลทั้งชุดเก็บเป็นหลักฐานสุดท้ายตามนโยบาย (ถ้ากำหนด) และบันทึกเลขอ้างอิงคำขอ',
  'สำรองฐานล่าสุดแล้ว เริ่มขั้นตอนลบตาม runbook ข้อ 5.7 โดยสองคน (คนทำและคนตรวจ) ในธุรกรรมเดียวที่ระบุแค่บริษัท: ขั้นแรกลบข้อมูลส่วนบุคคลให้ระบุตัวไม่ได้ แถวบริษัทเก็บไว้เป็นหลักฐานโดยไม่มีข้อมูลระบุตัว',
  'ในธุรกรรมเดียวกันจึงลบสคีมาข้อมูลบริษัท บันทึกตรวจสอบในสคีมาหายไปพร้อมกันเพราะพ้นกำหนดเก็บ 5 ปีแล้ว ส่วนบันทึกตรวจสอบส่วนกลางห้ามลบหรือแก้ และต้องมีบันทึกการลบครั้งนี้',
  'บันทึกผลในบันทึกการติดต่อของบริษัท (วันที่ ผู้ดำเนินการ ผู้ตรวจ) เพื่อเป็นหลักฐาน',
]
export const RUNBOOK_REF = 'docs/plan/release/runbook.md ข้อ 5.7 "บริษัทที่ปิดครบกำหนดเก็บข้อมูล 5 ปี"'

// รายการบริษัทที่ปิดแล้วครบกำหนดเก็บ (Core ตัดสินวันตามเวลาไทย) · เจ้าของ/customer_admin/customer_approver
export async function retentionDue(ctx: Context) {
  if (!canSeeRetention(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ดูรายการบริษัทที่ครบกำหนดเก็บข้อมูล', 403)
  const result = await viaCore(() => client(ctx).adminTenantClosuresDue(call(ctx)))
  const body = result.body as Record<string, unknown>
  const items = Array.isArray(body.items) ? body.items as Record<string, unknown>[] : []
  return {
    today: day(body.today),
    items: items.slice(0, 200).map((item) => ({
      tenantId: idOf(item.tenantId), tenantCode: safeText(item.tenantCode, 32), companyName: safeText(item.companyName, 200),
      closedAt: when(item.closedAt), retainUntil: day(item.retainUntil), members: num(item.members),
    })).filter((item) => item.tenantId && item.retainUntil),
    checklist: RETENTION_CHECKLIST,
    runbook: RUNBOOK_REF,
  }
}

// รายการใน "สิ่งที่ต้องทำ" ของภาพรวม (Core ไม่ตอบ = ไม่แสดง ไม่ล้มทั้งหน้า)
export async function retentionTodo(ctx: Context) {
  if (!ctx.core.client || !canSeeRetention(ctx.staff)) return []
  try {
    const due = await retentionDue(ctx)
    return due.items.length ? [{ key: 'retention_due', count: due.items.length, label: 'บริษัทที่ปิดครบกำหนดเก็บข้อมูล 5 ปี รอดำเนินการตามขั้นตอน', href: '#/exit' }] : []
  } catch {
    return []
  }
}

// สถานะปิดบริษัทจากการใช้งานของ Core (ใช้ใน usageView ของ console.ts)
export function closureView(value: unknown) {
  if (!value || typeof value !== 'object') return null
  const v = value as Record<string, unknown>
  const retainUntil = day(v.retainUntil)
  if (!retainUntil) return null
  return { closedAt: when(v.closedAt), retainUntil, due: v.due === true }
}

export async function exitGet(ctx: Context, path: string) {
  if (path === '/api/exit/due') return retentionDue(ctx)
  return undefined
}

export async function exitPost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/exit/export-requests') return createExportRequest(ctx, body)
  return undefined
}
