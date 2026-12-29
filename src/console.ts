import { readFileSync } from 'node:fs'
import { audit, hasPermission, type Staff, type StaffPermission } from './auth.ts'
import { safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import { companyDetail, searchAudit } from './admin.ts'
import { addonCodes, addonSql, moduleCodes } from './modules.ts'
import { DATABASE_NAME, type Context } from './provisioning.ts'
import { client, safeText, supportLimits, viaCore } from './support.ts'
import { approverLinked, linkedMessage } from './linked.ts'
import { afterLegacyDrain, legacyDrainedAt } from './legacy-drain.ts'
import { helpdeskTodo } from './helpdesk.ts' // HELP-CONTACT
import { coreSystem, opsStatus, opsTodo, refusalMessage, transportMessage } from './ops.ts' // SVC-OPS-1229 แพ็ก 3
import { billingTodo } from './billing.ts' // SVC-OPS-1229 แพ็ก 5
import { RESET_KIND, approveResetRequest, canIssueReset, issueResetLink, requestResetLink, resetLinkView, settleStuckResetRequests } from './password-reset.ts' // SVC-OPS-1229 แพ็ก 2
import { EXPORT_KIND, approveExportRequest, closureView, retentionTodo, settleStuckExportRequests } from './exit.ts' // SVC-OPS-1229 แพ็ก 6
import { APPROVER_KINDS, approveApproverRequest, approversGet, approversPost, isApproverKind, settleStuckApproverRequests } from './approvers.ts' // SVC-OPS-APPROVER

// SVC-REDESIGN คอนโซลผู้ให้บริการใหม่ (docs/plan/artifact/SVC-REDESIGN/README.md ใน repo หลัก)
// ภาพรวม · บริษัทลูกค้า (รายชื่อ/รายละเอียด/การใช้งาน/บันทึกการติดต่อ/ประวัติ/ระงับสองคน) · ผู้ใช้ทั้งระบบ · กล่องรออนุมัติ · สถานะระบบ
// กติกา: Service ไม่เขียนสคีมาบริษัทหรือตาราง Core การกระทำจริงไปทาง Core internal API (mTLS) ที่ตรวจสิทธิ์ซ้ำสด
// ตาราง Service ที่เขียน: dooldoo_service.admin_request, company_note, audit · ห้ามเก็บ/log token รหัสผ่าน หรือ launch code

const reasonMax = 500
const control = /[\u0000-\u001f\u007f]/

function reasonOf(value: unknown, label = 'เหตุผล') {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(`กรุณาระบุ${label}`)
  const text = value.trim()
  if (text.length > reasonMax || control.test(text)) throw new HttpError(`${label}ยาวเกิน ${reasonMax} ตัวอักษรหรือมีอักขระที่ไม่อนุญาต`)
  return text
}

function only(body: Record<string, unknown>, allowed: string[]) {
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
}

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : null
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null

const any = (staff: Staff, ...permissions: StaffPermission[]) => permissions.some((p) => hasPermission(staff, p))
const canReadUsers = (staff: Staff) => staff.role === 'owner' || any(staff, 'customer_admin', 'customer_approver', 'support')
const canManageCustomers = (staff: Staff) => hasPermission(staff, 'customer_admin')
const canApproveCustomers = (staff: Staff) => hasPermission(staff, 'customer_approver')

function need(ok: boolean, message: string) {
  if (!ok) throw new HttpError(message, 403)
}

// เรียก Core แบบไม่ล้มทั้งหน้า (ภาพรวม/รายละเอียดบริษัท): คืน null + ข้อความ เมื่อ Core ไม่เชื่อม/ปฏิเสธ
async function soft<T>(work: () => Promise<T>): Promise<{ value: T | null, error: string | null }> {
  try {
    return { value: await work(), error: null }
  } catch (err) {
    if (err instanceof HttpError) return { value: null, error: err.message }
    throw err
  }
}

const call = (ctx: Context) => ({ sessionToken: ctx.token })

// ---------- ตัวนับข้างเมนูและสิ่งที่ต้องทำ ----------

const activeDrafts = `status IN ('drafted', 'approved') AND NOT (NOT maybe_sent AND expires_at <= now())`
const pendingSupport = `status = 'pending' AND mode = 'break_glass' AND created_at > now() - make_interval(mins => ${supportLimits.pendingMinutes})`

export async function badges(ctx: Context) {
  const { staff, db } = ctx
  const { rows: [row] } = await db.query<{ admin: number, support: number, support_mine: number, drafts: number, unconfirmed: number }>(
    `SELECT (SELECT count(*) FROM dooldoo_service.admin_request WHERE status = 'pending' AND ${liveRequest} AND requester_id <> $1)::int AS admin,
            (SELECT count(*) FROM dooldoo_service.support_request WHERE ${pendingSupport} AND requester_id <> $1)::int AS support,
            (SELECT count(*) FROM dooldoo_service.support_request WHERE ${pendingSupport})::int AS support_mine,
            (SELECT count(*) FROM dooldoo_service.provision_draft WHERE ${activeDrafts})::int AS drafts,
            (SELECT count(*) FROM dooldoo_service.provision_draft WHERE status IN ('submitting', 'unconfirmed'))::int AS unconfirmed`,
    [staff.id],
  )
  const approvals = (canApproveCustomers(staff) ? row.admin : 0) + (hasPermission(staff, 'support_approver') ? row.support : 0)
    + (staff.role === 'owner' ? row.drafts + row.unconfirmed : 0)
  return {
    approvals,
    support: any(staff, 'support', 'support_approver') ? row.support_mine : 0,
  }
}

export async function overviewPage(ctx: Context) {
  const { db, staff } = ctx
  const core = ctx.core.client ? await soft(async () => (await viaCore(() => client(ctx).adminOverview(call(ctx)))).body) : { value: null, error: 'ยังไม่ได้เชื่อมต่อ Core' }
  if (ctx.core.client) await sweepAdminRequests(ctx)
  const counts = await badges(ctx)
  const { rows: [todo] } = await db.query<{ admin: number, verifying: number, support: number, drafts: number, unconfirmed: number, password: number, modules: number }>(
    `SELECT (SELECT count(*) FROM dooldoo_service.admin_request WHERE status = 'pending' AND ${liveRequest})::int AS admin,
            (SELECT count(*) FROM dooldoo_service.admin_request WHERE status IN ('approving', 'verifying'))::int AS verifying,
            (SELECT count(*) FROM dooldoo_service.support_request WHERE ${pendingSupport})::int AS support,
            (SELECT count(*) FROM dooldoo_service.provision_draft WHERE ${activeDrafts})::int AS drafts,
            (SELECT count(*) FROM dooldoo_service.provision_draft WHERE status IN ('submitting', 'unconfirmed'))::int AS unconfirmed,
            (SELECT count(*) FROM dooldoo_service.staff WHERE password_must_change AND disabled_at IS NULL)::int AS password,
            (SELECT count(DISTINCT (tenant_id, ${addonSql('module_code')})) FROM dooldoo.module_access_request WHERE status = 'open' AND module_code = ANY($1))::int AS modules`,
    [moduleCodes],
  )
  const owner = staff.role === 'owner'
  const items = [
    { key: 'admin_requests', count: todo.admin, label: 'คำขอระงับ/เปิดบริษัท ลิงก์ตั้งรหัสผ่าน หรือทะเบียนผู้อนุมัติ รออนุมัติ', href: '#/approvals', show: true }, // SVC-OPS-APPROVER
    { key: 'admin_verifying', count: todo.verifying, label: 'คำขอระงับ/เปิดบริษัทที่กำลังตรวจสอบผลกับ Core', href: '#/approvals', show: true },
    { key: 'support_requests', count: todo.support, label: 'คำขอเข้าช่วยเหลือฉุกเฉินรออนุมัติ', href: '#/support', show: any(staff, 'support', 'support_approver') },
    { key: 'drafts', count: todo.drafts, label: 'ร่างสร้างบริษัท/เปลี่ยน Super User รอผู้อนุมัติที่ Core', href: '#/approvals', show: owner },
    { key: 'unconfirmed', count: todo.unconfirmed, label: 'คำขอที่ยังไม่ทราบผลจาก Core ต้องตรวจสถานะ', href: '#/approvals', show: owner },
    { key: 'module_requests', count: todo.modules, label: 'บริษัทขอเปิดโมดูล', href: '#/companies', show: true },
    { key: 'password_change', count: todo.password, label: 'เจ้าหน้าที่ต้องตั้งรหัสผ่านใหม่', href: '#/team', show: owner },
  ].filter((item) => item.show && item.count > 0).map(({ show: _show, ...item }) => item)
  // HELP-CONTACT เรื่องที่ลูกค้าแจ้งรอเจ้าหน้าที่ตอบ (เจ้าของ/สิทธิ์ support · Core ไม่ตอบ = ไม่แสดง)
  const helpdesk = ctx.core.client ? await helpdeskTodo(ctx) : null
  if (helpdesk) items.splice(items.findIndex((item) => item.key === 'module_requests') + 1 || items.length, 0, helpdesk)
  // SVC-OPS-1229 แพ็ก 3 เตือนก่อนระบบล่ม (ใบรับรอง กุญแจค้นหา ขั้น schema งานประจำ) ขึ้นก่อนรายการอื่น ลิงก์ไปหน้าสถานะระบบ
  items.unshift(...await opsTodo(ctx))
  // SVC-OPS-1229 แพ็ก 5 แพ็กเกจใกล้หมดอายุ 7 วัน / ค้างชำระ / ค้างเกิน 30 วัน (ชวนสร้างคำขอระงับ ไม่ระงับเอง) ลิงก์ไปหน้าแพ็กเกจ
  items.push(...await billingTodo(ctx))
  // SVC-OPS-1229 แพ็ก 6 บริษัทที่ปิดแล้วครบกำหนดเก็บข้อมูล 5 ปี (รายการ + checklist ตาม runbook ไม่มีปุ่มลบ) ลิงก์ไปหน้า #/exit
  items.push(...await retentionTodo(ctx))
  const recent = await searchAudit(db, new URLSearchParams(owner ? { limit: '8' } : { limit: '8', staff: staff.id }))
  const value = core.value as Record<string, any> | null
  return {
    core: { connected: !!value, error: core.error },
    kpi: {
      tenants: value ? { total: num(value.tenants?.total), active: num(value.tenants?.active), suspended: num(value.tenants?.suspended), new30d: num(value.tenants?.new30d), closed: num(value.tenants?.closed) } : null, // closed: SVC-OPS-1229 แพ็ก 6
      users: value ? { total: num(value.users?.total), suspended: num(value.users?.suspended), online: num(value.users?.online) } : null,
      activeSupportSessions: value ? num(value.activeSupportSessions) : null,
      // FIX-1224-B (B-12) ออกลิงก์แล้วยังไม่เปิด แยกจากที่เปิดใช้อยู่จริง
      pendingSupportSessions: value ? num(value.pendingSupportSessions) : null,
      pendingApprovals: counts.approvals,
    },
    todo: items,
    recent: recent.items,
    recentScope: owner ? 'all' : 'mine',
  }
}

// ---------- บริษัทลูกค้า ----------

function tenantItem(item: Record<string, unknown>) {
  const entitlements = (item.entitlements ?? {}) as Record<string, unknown>
  return {
    tenantId: idOf(item.tenantId), tenantCode: safeText(item.tenantCode, 32), companyName: safeText(item.companyName, 200),
    // SVC-OPS-1229 แพ็ก 6 closed = ปิดแล้ว (เก็บข้อมูล 5 ปี)
    createdAt: when(item.createdAt), status: item.status === 'suspended' ? 'suspended' : item.status === 'closed' ? 'closed' : 'active', suspendedAt: when(item.suspendedAt),
    // MOD-HR-1224 แสดงตามโมดูลเสริม HR (รวมเงินเดือน) และขนส่ง
    entitlements: Object.fromEntries(addonCodes.map((code) => [code, entitlements[code] === true])), activeMembers: num(item.activeMembers),
  }
}

export async function companies(ctx: Context, params: URLSearchParams) {
  const query: Record<string, string | undefined> = {}
  for (const key of ['q', 'status', 'module', 'createdFrom', 'createdTo', 'cursor', 'limit']) {
    const value = params.get(key)?.trim()
    if (value) {
      if (value.length > 300 || control.test(value)) throw new HttpError('ตัวกรองไม่ถูกต้อง')
      // MOD-HR-1224 ตัวกรองเงินเดือนเดิม = โมดูล HR
      query[key] = key === 'module' && value === 'payroll' ? 'hr' : value
    }
  }
  const result = await viaCore(() => client(ctx).adminTenants(call(ctx), query))
  const items = Array.isArray(result.body.items) ? result.body.items as Record<string, unknown>[] : []
  const nextCursor = typeof result.body.nextCursor === 'string' && /^[A-Za-z0-9_-]{1,300}$/.test(result.body.nextCursor) ? result.body.nextCursor : null
  return { items: items.map(tenantItem), nextCursor }
}

function usageView(body: Record<string, any>) {
  return {
    databaseName: typeof body.databaseName === 'string' && DATABASE_NAME.test(body.databaseName) ? body.databaseName : null,
    members: { active: num(body.members?.active), suspended: num(body.members?.suspended), removed: num(body.members?.removed) },
    lastActivityAt: when(body.lastActivityAt), openSessions: num(body.openSessions), lastDocumentAt: when(body.lastDocumentAt),
    documentsByMonth: Array.isArray(body.documentsByMonth)
      ? body.documentsByMonth.slice(0, 12).map((m: any) => ({ month: /^\d{4}-\d{2}$/.test(m?.month) ? m.month : '', count: num(m?.count) ?? 0 }))
      : null,
    closure: closureView(body.closure), // SVC-OPS-1229 แพ็ก 6
    suspension: body.suspension ? {
      reason: safeText(body.suspension.reason, reasonMax), suspendedAt: when(body.suspension.suspendedAt),
      requestedBy: idOf(body.suspension.requestedBy), approvedBy: idOf(body.suspension.approvedBy),
    } : null,
  }
}

async function usageOf(ctx: Context, tenantId: string) {
  const result = await viaCore(() => client(ctx).adminTenantUsage(call(ctx), tenantId))
  return usageView(result.body as Record<string, any>)
}

export async function companyPage(ctx: Context, rawId: string) {
  const id = uuid(rawId, 'บริษัท').toLowerCase()
  const detail = await companyDetail(ctx.db, ctx.staff, id)
  const usage = ctx.core.client ? await soft(() => usageOf(ctx, id)) : { value: null, error: 'ยังไม่ได้เชื่อมต่อ Core' }
  if (ctx.core.client) await sweepAdminRequests(ctx)
  const { rows: open } = await ctx.db.query(
    `SELECT id, kind, reason, requester_id, requester_name, created_at, status, ${expiresAtSql} AS expires_at FROM dooldoo_service.admin_request
     WHERE tenant_id = $1 AND status IN ('pending', 'approving', 'verifying') AND kind NOT IN ('user_password_reset', '${EXPORT_KIND}') ORDER BY created_at DESC LIMIT 1`, [id], // SVC-OPS-1229 แพ็ก 2 · แพ็ก 6 คำขอส่งออกแสดงแยก
  )
  // SVC-OPS-1229 แพ็ก 6 คำขอส่งออกข้อมูลที่ค้างของบริษัทนี้ (แสดงในส่วนปิดบริษัท/ส่งออก)
  const { rows: openExport } = await ctx.db.query(
    `SELECT id, reason, requester_id, requester_name, created_at, status, ${expiresAtSql} AS expires_at FROM dooldoo_service.admin_request
     WHERE tenant_id = $1 AND status IN ('pending', 'approving', 'verifying') AND kind = '${EXPORT_KIND}' ORDER BY created_at DESC LIMIT 1`, [id],
  )
  const { rows: [notes] } = await ctx.db.query<{ n: number }>('SELECT count(*)::int AS n FROM dooldoo_service.company_note WHERE tenant_id = $1', [id])
  return {
    ...detail,
    openExportRequest: openExport[0] ? { ...openExport[0], mine: openExport[0].requester_id === ctx.staff.id } : null, // SVC-OPS-1229 แพ็ก 6
    status: usage.value ? (usage.value.suspension ? 'suspended' : usage.value.closure ? 'closed' : 'active') : 'unknown', // closed: SVC-OPS-1229 แพ็ก 6
    usage: usage.value, usageError: usage.error,
    openAdminRequest: open[0] ? { ...open[0], mine: open[0].requester_id === ctx.staff.id } : null,
    noteCount: notes.n,
    can: {
      requestSuspension: canManageCustomers(ctx.staff), approveSuspension: canApproveCustomers(ctx.staff),
      support: hasPermission(ctx.staff, 'support'), provision: ctx.staff.role === 'owner', readUsers: canReadUsers(ctx.staff),
    },
  }
}

export async function companyUsage(ctx: Context, rawId: string) {
  return usageOf(ctx, uuid(rawId, 'บริษัท').toLowerCase())
}

// ประวัติของบริษัท: บันทึกคอนโซล + provisioning ที่ผูกกับบริษัทนี้ (ช่วยงานลูกค้ารายนี้ได้ ไม่เปิด audit ทั้งระบบ ซึ่งยังเฉพาะเจ้าของ)
export async function companyHistory(ctx: Context, rawId: string, params: URLSearchParams) {
  const id = uuid(rawId, 'บริษัท').toLowerCase()
  const query = new URLSearchParams({ tenant: id, limit: '30' })
  const cursor = params.get('cursor')
  if (cursor) query.set('cursor', cursor)
  return searchAudit(ctx.db, query)
}

// ---------- บันทึกการติดต่อ ----------

const noteKinds = ['call', 'email', 'chat', 'meeting', 'note'] as const

export async function companyNotes(ctx: Context, rawId: string) {
  const id = uuid(rawId, 'บริษัท').toLowerCase()
  const { rows } = await ctx.db.query(
    `SELECT id, kind, body, author_id, author_name, created_at FROM dooldoo_service.company_note
     WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 100`, [id],
  )
  return { items: rows }
}

export async function addCompanyNote(ctx: Context, rawId: string, body: Record<string, unknown>) {
  only(body, ['kind', 'body'])
  const id = uuid(rawId, 'บริษัท').toLowerCase()
  const kind = body.kind
  if (typeof kind !== 'string' || !(noteKinds as readonly string[]).includes(kind)) throw new HttpError('เลือกประเภทการติดต่อ')
  if (typeof body.body !== 'string' || !body.body.trim()) throw new HttpError('กรุณาเขียนบันทึก')
  const text = body.body.replace(/\r\n/g, '\n').trim()
  if (text.length > 2000 || /[\u0000-\u0009\u000b-\u001f\u007f]/.test(text)) throw new HttpError('บันทึกยาวเกิน 2,000 ตัวอักษรหรือมีอักขระที่ไม่อนุญาต')
  const { rows: [tenant] } = await ctx.db.query('SELECT 1 FROM dooldoo.tenant WHERE id = $1', [id])
  if (!tenant) throw new HttpError('ไม่พบบริษัท', 404)
  const { rows: [row] } = await ctx.db.query(
    `INSERT INTO dooldoo_service.company_note (tenant_id, kind, body, author_id, author_name)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, kind, body, author_id, author_name, created_at`,
    [id, kind, text, ctx.staff.id, ctx.staff.display_name],
  )
  // audit ไม่เก็บเนื้อความ (อาจมีข้อมูลลูกค้า) เก็บเพียงรหัสบันทึกและประเภท
  await audit(ctx.db, ctx.staff, 'company.note', { tenant: id, note: row.id, kind })
  return { note: row }
}

// ---------- คำขอระงับ/เปิดบริษัท (สองคน) ----------
// SVC-FIX (SVC-SEC L5/L6 มติ Lead)
// - คำขอ pending ไม่มีผู้อนุมัติภายใน 72 ชั่วโมง (นับจาก created_at) = expired ต้องขอใหม่ อนุมัติ/ปฏิเสธ/ยกเลิกไม่ได้
// - เรียก Core แล้วไม่ทราบผล (คำตอบหาย/timeout/Core error/409 STATE_CONFLICT ว่าทำไปแล้ว) = verifying แล้วตรวจสถานะบริษัทจาก Core (usage.suspension)
//   ถึงสถานะที่ขอแล้ว = approved · ยังไม่ถึงและเกิน 5 นาที = failed NOT_APPLIED (ต้องขอใหม่) · ระหว่างนั้นหน้าจอแสดง "กำลังตรวจสอบผล"
// - คำขอค้าง approving เกิน 5 นาที (Service ล่มกลางทาง) ตรวจผลแบบเดียวกัน
// - FIX3-1224-B (B-7 รอบ 3) NOT_APPLIED เฉพาะผลสุดท้าย (เส้นตาย core_not_after + Core ตรวจใต้ล็อก) ดู reconcileAdminRequest
// - การกระทำที่ถูกปฏิเสธ (ไม่มีสิทธิ์/ผู้ขอเอง/Core ปฏิเสธ) บันทึก audit ฝั่ง Service ด้วย (*_denied / *_failed)

export const adminRequestLimits = { ttlHours: 72, settleMinutes: 5 } as const
const liveRequest = `created_at > now() - make_interval(hours => ${adminRequestLimits.ttlHours})`
const expiresAtSql = `created_at + make_interval(hours => ${adminRequestLimits.ttlHours})`
const expiredMessage = `คำขอนี้หมดอายุแล้ว (ไม่มีผู้อนุมัติภายใน ${adminRequestLimits.ttlHours} ชั่วโมง) กรุณาสร้างคำขอใหม่`
const verifyingMessage = 'ยังไม่ทราบผลจาก Core ระบบกำลังตรวจสอบผล (ไม่ต้องกดอนุมัติซ้ำ) โหลดหน้ารออนุมัติอีกครั้งภายหลัง'

type AdminRequestRow = {
  id: string, kind: 'tenant_suspend' | 'tenant_resume' | 'user_password_reset' | 'tenant_close' | 'tenant_reopen' | 'tenant_export' | 'approver_enable' | 'approver_disable', tenant_id: string, tenant_code: string, tenant_name: string, reason: string, // kind: แพ็ก 6 · SVC-OPS-APPROVER (tenant_* ว่าง)
  requester_id: string, requester_name: string, status: string, approver_id: string | null, approver_name: string | null,
  decision_reason: string | null, decided_at: string | null, core_request_id: string | null, failure_code: string | null, created_at: string,
  expires_at?: string, core_not_after?: string | null, last_checked_at?: string | null, late_final?: boolean,
  user_id?: string | null, user_label?: string | null, // SVC-OPS-1229 แพ็ก 2 คำขอลิงก์ตั้งรหัสผ่าน
}

// SVC-OPS-1229 แพ็ก 6 tenant_close/tenant_reopen = action close/reopen ของเส้นทางระงับเดิมที่ Core · tenant_export ใช้แค่ชื่อ audit (tenant.export_*)
const actionOf = (row: AdminRequestRow) => row.kind === 'tenant_suspend' ? 'suspend' : row.kind === 'tenant_close' ? 'close'
  : row.kind === 'tenant_reopen' ? 'reopen' : row.kind === 'tenant_export' ? 'export' : 'resume'
// audit ในนามคนที่เกี่ยวข้องกับคำขอ (ผู้ขอ/ผู้อนุมัติ) เมื่อระบบเป็นผู้ปิดคำขอ (หมดอายุ/ตรวจผลย้อนหลัง)
const asStaff = (id: string, displayName: string) => ({ id, display_name: displayName }) as Staff
const codeOf = (err: unknown) => err instanceof HttpError ? safeCode(/\(([A-Z0-9_]+)\)$/.exec(err.message)?.[1]) ?? 'REJECTED' : 'ERROR'

// ปฏิเสธพร้อมบันทึก (SVC-SEC L3: ความพยายามที่ถูกปฏิเสธต้องมีร่องรอย)
async function deny(ctx: Context, action: string, detail: Record<string, unknown>, message: string, status = 403): Promise<never> {
  await audit(ctx.db, ctx.staff, action, detail)
  throw new HttpError(message, status)
}

async function adminRequestOf(ctx: Context, rawId: string) {
  const { rows } = await ctx.db.query<AdminRequestRow>(`SELECT *, ${expiresAtSql} AS expires_at FROM dooldoo_service.admin_request WHERE id = $1`,
    [uuid(rawId, 'คำขอ').toLowerCase()])
  if (!rows[0]) throw new HttpError('ไม่พบคำขอ', 404)
  return rows[0]
}

// คำขอ pending ที่เกินอายุ → expired (เปลี่ยนครั้งเดียว) บันทึกในนามผู้ขอ พร้อมผู้ที่ทำให้ตรวจพบ
// FIX3-1224-B (คิว + audit) การเปลี่ยนสถานะกับ audit อยู่ในธุรกรรมเดียว (audit ล้ม = ไม่มีแถวใดเปลี่ยน)
async function expireStale(ctx: Context, id?: string) {
  return ctx.db.transaction(async (tx) => {
    const { rows } = await tx.query<AdminRequestRow>(
      `UPDATE dooldoo_service.admin_request SET status = 'expired', decided_at = now(), updated_at = now()
       WHERE status = 'pending' AND NOT (${liveRequest})${id ? ' AND id = $1' : ''} RETURNING *`, id ? [id] : [],
    )
    for (const row of rows) {
      // SVC-OPS-1229 แพ็ก 2 คำขอลิงก์ตั้งรหัสผ่าน = user.password_reset_expired
      await audit(tx, asStaff(row.requester_id, row.requester_name), row.kind === RESET_KIND ? 'user.password_reset_expired'
        : isApproverKind(row.kind) ? `${row.kind.replace('_', '.')}_expired` : `tenant.${actionOf(row)}_expired`, // SVC-OPS-APPROVER
        { tenant: row.tenant_id, request: row.id, ttlHours: adminRequestLimits.ttlHours, observedBy: ctx.staff.id, ...(row.user_id ? { user: row.user_id } : {}) })
    }
    return rows.length
  })
}

// ตรวจผลคำขอที่ไม่ทราบผล (verifying หรือ approving ค้าง)
// FIX-1224-B (B-7) ดูผลของคำขอนี้เองที่ Core (ตามรหัสคำขอ) และตรวจบริษัท/การกระทำ/ผู้ขอ/ผู้อนุมัติให้ตรง ไม่ใช้สถานะบริษัทอย่างเดียว
// (สถานะบริษัทตรงกันอาจมาจากคำขออื่น) ผลที่ไม่ตรง = failed (MISMATCH)
// FIX3-1224-B (B-7 รอบ 3) ปิด NOT_APPLIED ได้เฉพาะผลสุดท้ายที่ Core ยืนยัน: Core ตรวจใต้ล็อกของคำขอ (รอธุรกรรมที่กำลังทำงาน)
//   และคืน checkedAt · คำขอที่ส่งไป Core มีเส้นตาย core_not_after (Core ไม่ดำเนินการหลังเส้นตาย) ไม่พบ + checkedAt > core_not_after = ผลสุดท้าย
// FIX4-1224-B (R4-03) แถวรุ่นก่อน (ไม่มี core_not_after = ส่งไป Core โดยไม่มีเส้นตาย Core อาจดำเนินการภายหลัง) ไม่ปิดจากเวลา settle อีก
//   คงรอตรวจจนกว่า Core ตรวจหลังขั้นระบายงานรุ่นเดิม (legacy-drain.ts) แล้วไม่พบ = ผลสุดท้าย
//   ทุกครั้งที่ตรวจแล้วยังไม่ได้ผลสุดท้าย บันทึก last_checked_at (คิวหมุน แถวที่ค้างไม่ขวางแถวถัดไป)
async function reconcileAdminRequest(ctx: Context, id: string): Promise<'approved' | 'failed' | 'verifying'> {
  const { rows: [row] } = await ctx.db.query<AdminRequestRow>('SELECT * FROM dooldoo_service.admin_request WHERE id = $1', [id])
  if (!row || (row.status !== 'verifying' && row.status !== 'approving')) return row?.status === 'approved' ? 'approved' : 'failed'
  const pending = async () => {
    await ctx.db.query('UPDATE dooldoo_service.admin_request SET last_checked_at = now() WHERE id = $1', [row.id])
    return 'verifying' as const
  }
  const found = await suspensionResult(ctx, row)
  if (!found) return pending()
  const action = actionOf(row)
  const approver = asStaff(row.approver_id ?? ctx.staff.id, row.approver_name ?? ctx.staff.display_name)
  if (found.found === true) {
    const matches = resultMatches(row, found)
    const coreRequestId = safeRequestId(found.coreRequestId) ?? null
    // สถานะ เลขอ้างอิงของ Core และ audit อยู่ในธุรกรรมเดียว (ปิดคำขอได้ครั้งเดียว)
    await ctx.db.transaction(async (tx) => {
      const done = await tx.query(
        `UPDATE dooldoo_service.admin_request SET status = $2, failure_code = $3, core_request_id = COALESCE($4, core_request_id),
           decided_at = now(), updated_at = now()
         WHERE id = $1 AND status IN ('verifying', 'approving')`,
        [row.id, matches ? 'approved' : 'failed', matches ? null : 'MISMATCH', matches ? coreRequestId : null],
      )
      if (done.rowCount) {
        await audit(tx, approver, matches ? `tenant.${action}` : `tenant.${action}_failed`, matches ? {
          tenant: row.tenant_id, request: row.id, requester: row.requester_id, reason: row.reason,
          requestId: coreRequestId, reconciled: true, checkedBy: ctx.staff.id,
        } : { tenant: row.tenant_id, request: row.id, code: 'MISMATCH', reconciled: true, checkedBy: ctx.staff.id })
      }
    })
    return matches ? 'approved' : 'failed'
  }
  // ไม่พบ: ผลสุดท้ายเมื่อ Core ตรวจหลังเส้นตายของคำขอ (แถวรุ่นก่อนไม่มีเส้นตาย = Core ตรวจหลังขั้นระบายงานรุ่นเดิม)
  if (!await notFoundIsFinal(ctx, row, found)) return pending()
  await ctx.db.transaction(async (tx) => {
    const failed = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = 'NOT_APPLIED', decided_at = now(), updated_at = now(), late_final = true
       WHERE id = $1 AND status IN ('verifying', 'approving')`, [row.id],
    )
    if (failed.rowCount) {
      await audit(tx, approver, `tenant.${action}_failed`, { tenant: row.tenant_id, request: row.id, code: 'NOT_APPLIED', reconciled: true, checkedBy: ctx.staff.id })
    }
  })
  return 'failed'
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/
// ผล "ไม่พบ" จาก Core เป็นผลสุดท้ายหรือไม่: มีเส้นตาย = Core ตรวจหลังเส้นตาย · ไม่มีเส้นตาย (รุ่นก่อน) = Core ตรวจหลังขั้นระบายงานรุ่นเดิม
async function notFoundIsFinal(ctx: Context, row: AdminRequestRow, found: Record<string, unknown>) {
  if (found.found !== false) return false
  const checkedAt = typeof found.checkedAt === 'string' && ISO_TIME.test(found.checkedAt) ? found.checkedAt : null
  const { rows: [final] } = await ctx.db.query<{ final: boolean }>(
    `SELECT CASE WHEN core_not_after IS NULL THEN ${afterLegacyDrain('$2', '$3')}
       ELSE $2::timestamptz IS NOT NULL AND $2::timestamptz > core_not_after END AS final
     FROM dooldoo_service.admin_request WHERE id = $1`, [row.id, checkedAt, legacyDrainedAt()],
  )
  return final?.final === true
}
// ผลจาก Core ตามรหัสคำขอ (null = ยังตรวจไม่ได้/คำตอบไม่ใช่ของคำขอนี้)
async function suspensionResult(ctx: Context, row: AdminRequestRow) {
  try {
    const found = (await viaCore(() => client(ctx).adminTenantSuspensionResult(call(ctx), row.id))).body
    return idOf(found.serviceRequestId) === row.id ? found : null
  } catch {
    return null
  }
}
// FIX2-1224-B (B-7 รอบ 2) ผลต้องผูกครบ: บริษัท การกระทำ ผู้ขอ และผู้อนุมัติที่จองคำขอนี้ (ไม่มีผู้อนุมัติในคิว = ไม่ตรง)
const resultMatches = (row: AdminRequestRow, found: Record<string, unknown>) =>
  idOf(found.tenantId) === row.tenant_id && found.action === actionOf(row) && idOf(found.requesterStaffId) === row.requester_id
    && !!row.approver_id && idOf(found.approverStaffId) === row.approver_id

// FIX3-1224-B (B-7 รอบ 3) คำขอรุ่นก่อนที่ปิด NOT_APPLIED โดยไม่มีเส้นตาย (Core อาจดำเนินการภายหลัง) ตรวจซ้ำครั้งละไม่เกิน 5 รายการ
// พบผลที่ตรงคำขอ = approved พร้อม audit (late, previous NOT_APPLIED) และเลขอ้างอิงของ Core ในธุรกรรมเดียว
// FIX4-1224-B (R4-03) คิวหมุนตาม last_checked_at (ยังไม่เคยตรวจก่อน) ไม่จำกัด 24 ชม. แถวที่ตรวจแล้วไม่พบเลื่อนไปท้ายคิว
//   หยุดตรวจ (late_final) เมื่อได้ผลสุดท้าย: Core ตรวจหลังขั้นระบายงานรุ่นเดิมแล้วไม่พบ หรือพบผลที่ไม่ตรงคำขอ
async function lateRecheck(ctx: Context) {
  const { rows } = await ctx.db.query<AdminRequestRow>(
    `SELECT * FROM dooldoo_service.admin_request
     WHERE status = 'failed' AND failure_code = 'NOT_APPLIED' AND core_not_after IS NULL AND NOT late_final
     ORDER BY last_checked_at NULLS FIRST, decided_at LIMIT 5`,
  )
  for (const row of rows) {
    const found = await suspensionResult(ctx, row)
    if (found?.found !== true || !resultMatches(row, found)) {
      const final = !!found && (found.found === true || await notFoundIsFinal(ctx, row, found))
      await ctx.db.query(`UPDATE dooldoo_service.admin_request SET last_checked_at = now(), late_final = $2
        WHERE id = $1 AND status = 'failed' AND failure_code = 'NOT_APPLIED'`, [row.id, final])
      continue
    }
    const coreRequestId = safeRequestId(found.coreRequestId) ?? null
    await ctx.db.transaction(async (tx) => {
      const done = await tx.query(
        `UPDATE dooldoo_service.admin_request SET status = 'approved', failure_code = NULL, core_request_id = COALESCE($2, core_request_id), updated_at = now()
         WHERE id = $1 AND status = 'failed' AND failure_code = 'NOT_APPLIED'`, [row.id, coreRequestId],
      )
      if (done.rowCount) {
        await audit(tx, asStaff(row.approver_id!, row.approver_name ?? ''), `tenant.${actionOf(row)}`, {
          tenant: row.tenant_id, request: row.id, requester: row.requester_id, reason: row.reason,
          requestId: coreRequestId, reconciled: true, late: true, previous: 'NOT_APPLIED', checkedBy: ctx.staff.id,
        })
      }
    })
  }
}

// เรียกตอนโหลดหน้ารออนุมัติ/บริษัท/ภาพรวม: ปิดคำขอหมดอายุ และตรวจผลคำขอที่ไม่ทราบผล (ครั้งละไม่เกิน 10 รายการ)
export async function sweepAdminRequests(ctx: Context) {
  await expireStale(ctx)
  await settleStuckResetRequests(ctx, adminRequestLimits.settleMinutes) // SVC-OPS-1229 แพ็ก 2 ไม่ตรวจผลคำขอลิงก์กับ Core (ไม่มีใครถือลิงก์)
  await settleStuckExportRequests(ctx, adminRequestLimits.settleMinutes) // SVC-OPS-1229 แพ็ก 6 เหตุผลเดียวกับลิงก์ตั้งรหัสผ่าน
  await settleStuckApproverRequests(ctx, adminRequestLimits.settleMinutes) // SVC-OPS-APPROVER สถานะจริงอ่านจากรายชื่อของ Core
  if (!ctx.core.client) return
  const { rows } = await ctx.db.query<{ id: string }>(
    `SELECT id FROM dooldoo_service.admin_request
     WHERE (status = 'verifying' OR (status = 'approving' AND updated_at <= now() - make_interval(mins => ${adminRequestLimits.settleMinutes})))
       AND kind NOT IN ('${RESET_KIND}', '${EXPORT_KIND}', ${APPROVER_KINDS.map((k) => `'${k}'`).join(', ')}) -- SVC-OPS-1229 FIX-SEC2 L-1 คำขอลิงก์ไม่ใช้การตรวจผลของการระงับบริษัท (แพ็ก 6 + ส่งออก · SVC-OPS-APPROVER ทะเบียนผู้อนุมัติ)
     ORDER BY last_checked_at NULLS FIRST, updated_at LIMIT 10`,
  )
  for (const { id } of rows) await reconcileAdminRequest(ctx, id)
  await lateRecheck(ctx)
}

export async function createAdminRequest(ctx: Context, body: Record<string, unknown>) {
  if (!canManageCustomers(ctx.staff)) await deny(ctx, 'tenant.request_denied', { tenant: idOf(body.tenantId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์จัดการบัญชีลูกค้า')
  only(body, ['tenantId', 'action', 'reason'])
  const tenantId = uuid(body.tenantId, 'บริษัท').toLowerCase()
  // SVC-OPS-1229 แพ็ก 6 close = ปิดบริษัท (ดู/ส่งออกได้ บันทึกไม่ได้ เก็บ 5 ปี) · reopen = เปิดบริษัทที่ปิดแล้วคืน
  if (body.action !== 'suspend' && body.action !== 'resume' && body.action !== 'close' && body.action !== 'reopen') throw new HttpError('เลือก ระงับ เปิดใช้อีกครั้ง ปิดบริษัท หรือเปิดบริษัทคืน')
  const reason = reasonOf(body.reason)
  const { rows: [tenant] } = await ctx.db.query<{ tenant_code: string, tenant_name: string }>('SELECT tenant_code, tenant_name FROM dooldoo.tenant WHERE id = $1', [tenantId])
  if (!tenant) throw new HttpError('ไม่พบบริษัท', 404)
  const usage = await usageOf(ctx, tenantId)
  if (body.action === 'suspend' && usage.suspension) throw new HttpError('บริษัทนี้ถูกระงับอยู่แล้ว', 409)
  if (body.action === 'resume' && !usage.suspension) throw new HttpError('บริษัทนี้ไม่ได้ถูกระงับ', 409)
  if (body.action === 'close' && usage.closure) throw new HttpError('บริษัทนี้ปิดอยู่แล้ว', 409) // SVC-OPS-1229 แพ็ก 6
  if (body.action === 'reopen' && !usage.closure) throw new HttpError('บริษัทนี้ไม่ได้ปิดอยู่', 409) // SVC-OPS-1229 แพ็ก 6
  // คำขอเก่าที่หมดอายุไม่ขวางคำขอใหม่ (unique index นับ pending)
  await expireStale(ctx)
  const kind = `tenant_${body.action}` as 'tenant_suspend' | 'tenant_resume' | 'tenant_close' | 'tenant_reopen' // SVC-OPS-1229 แพ็ก 6
  // ON CONFLICT: คำขอเปิดค้างได้บริษัทละหนึ่ง (unique index service_admin_request_one_open) ไม่ให้ error ทำ transaction ของผู้เรียกล้ม
  // FIX3-1224-B (คิว + audit) สร้างคำขอกับ audit ในธุรกรรมเดียว
  const row = await ctx.db.transaction(async (tx) => {
    const { rows: [created] } = await tx.query<AdminRequestRow>(
      `INSERT INTO dooldoo_service.admin_request (kind, tenant_id, tenant_code, tenant_name, reason, requester_id, requester_name, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending') ON CONFLICT DO NOTHING RETURNING *, ${expiresAtSql} AS expires_at`,
      [kind, tenantId, tenant.tenant_code, tenant.tenant_name, reason, ctx.staff.id, ctx.staff.display_name],
    )
    if (created) await audit(tx, ctx.staff, `${kind.replace('_', '.')}_request`, { tenant: tenantId, request: created.id, reason })
    return created
  })
  if (!row) throw new HttpError('บริษัทนี้มีคำขอค้างอยู่แล้ว (รออนุมัติหรือกำลังตรวจสอบผล) รอผลหรือยกเลิกคำขอเดิมก่อน', 409)
  return { request: row }
}

export async function approveAdminRequest(ctx: Context, rawId: string) {
  if (!canApproveCustomers(ctx.staff)) await deny(ctx, 'tenant.approve_denied', { request: idOf(rawId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์อนุมัติการระงับบริษัท')
  const row = await adminRequestOf(ctx, rawId)
  if (row.kind === RESET_KIND) return approveResetRequest(ctx, row, adminRequestLimits) // SVC-OPS-1229 แพ็ก 2
  if (row.kind === EXPORT_KIND) return approveExportRequest(ctx, row, adminRequestLimits) // SVC-OPS-1229 แพ็ก 6
  if (isApproverKind(row.kind)) return approveApproverRequest(ctx, row, adminRequestLimits) // SVC-OPS-APPROVER
  if (row.requester_id === ctx.staff.id) {
    await deny(ctx, 'tenant.approve_denied', { tenant: row.tenant_id, request: row.id, code: 'SAME_PERSON' }, 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
  }
  // FIX-1224-B (B-3) บัญชีที่ผู้ขอเพิ่งสร้าง/รีเซ็ตรหัสผ่าน/เปิดคืน/ให้สิทธิ์อนุมัติภายใน 72 ชม. อนุมัติให้ผู้ขอไม่ได้ (Core ตรวจซ้ำ)
  if (await approverLinked(ctx.db, row.requester_id, ctx.staff.id, 'customer_approver')) {
    await deny(ctx, 'tenant.approve_denied', { tenant: row.tenant_id, request: row.id, code: 'APPROVER_LINKED' }, linkedMessage)
  }
  // FIX3-1224-B (B-7 รอบ 3) เส้นตาย core_not_after = เวลาจอง + settle ส่งให้ Core (notAfter) Core ไม่ดำเนินการหลังเส้นตาย
  const { rows: [claimed] } = await ctx.db.query<{ not_after: string }>(
    `UPDATE dooldoo_service.admin_request SET status = 'approving', approver_id = $2, approver_name = $3, updated_at = now(),
       core_not_after = now() + make_interval(mins => ${adminRequestLimits.settleMinutes})
     WHERE id = $1 AND status = 'pending' AND ${liveRequest}
     RETURNING to_char(core_not_after AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS not_after`, [row.id, ctx.staff.id, ctx.staff.display_name],
  )
  if (!claimed) {
    if (await expireStale(ctx, row.id)) throw new HttpError(expiredMessage, 409)
    throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว กรุณาโหลดใหม่', 409)
  }
  const action = actionOf(row)
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).adminTenantSuspension(call(ctx), row.tenant_id, {
      action, reason: row.reason, requesterStaffId: row.requester_id, serviceRequestId: row.id, notAfter: claimed.not_after,
    }))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0
    const code = codeOf(err)
    // ไม่ได้ส่งถึง Core แน่นอน (ยังไม่เชื่อม Core 503 / Core จำกัดอัตรา 429): คืนเป็นรออนุมัติ ลองใหม่ได้ด้วยคำขอเดิม
    if (status === 503 || status === 429) {
      await ctx.db.transaction(async (tx) => {
        const back = await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'pending', approver_id = NULL, approver_name = NULL, updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id])
        if (back.rowCount) await audit(tx, ctx.staff, `tenant.${action}_failed`, { tenant: row.tenant_id, request: row.id, code, retry: true })
      })
      throw err
    }
    // Core ปฏิเสธแน่นอน (4xx ที่ไม่ใช่ 409 STATE_CONFLICT): ปิดคำขอเป็น failed พร้อมรหัส
    if (status >= 400 && status < 500 && !(status === 409 && code === 'STATE_CONFLICT')) {
      await ctx.db.transaction(async (tx) => {
        const closed = await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'failed', failure_code = $2, decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving'`, [row.id, code])
        if (closed.rowCount) await audit(tx, ctx.staff, `tenant.${action}_failed`, { tenant: row.tenant_id, request: row.id, code })
      })
      throw err
    }
    // ไม่ทราบผล (คำตอบหาย/timeout/Core error/ทำไปแล้ว): verifying แล้วตรวจสถานะบริษัทจาก Core ทันทีหนึ่งครั้ง
    await ctx.db.transaction(async (tx) => {
      const moved = await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', failure_code = $2, updated_at = now()
        WHERE id = $1 AND status = 'approving'`, [row.id, code])
      if (moved.rowCount) await audit(tx, ctx.staff, `tenant.${action}_unknown`, { tenant: row.tenant_id, request: row.id, code })
    })
    if (await reconcileAdminRequest(ctx, row.id) === 'approved') return committedAnswer(ctx, row.id, action, { reconciled: true })
    throw new HttpError(verifyingMessage, 504)
  }
  const requestId = safeRequestId(result.body.requestId) ?? null
  // FIX-1224-B (B-7) คำตอบต้องเป็นของคำขอนี้: รหัสคำขอ บริษัท การกระทำ และผู้อนุมัติตรงกัน ไม่ตรง = ไม่ทราบผล ตรวจผลจาก Core ตามรหัสคำขอ
  // FIX3-1224-B (B-7 รอบ 3) ตรวจผู้ขอด้วย
  const tied = idOf(result.body.serviceRequestId) === row.id && idOf(result.body.tenantId) === row.tenant_id
    && result.body.action === action && idOf(result.body.approverStaffId) === ctx.staff.id && idOf(result.body.requesterStaffId) === row.requester_id
  if (!tied) {
    await ctx.db.transaction(async (tx) => {
      const moved = await tx.query(`UPDATE dooldoo_service.admin_request SET status = 'verifying', failure_code = 'BAD_RESPONSE', updated_at = now()
        WHERE id = $1 AND status = 'approving'`, [row.id])
      if (moved.rowCount) await audit(tx, ctx.staff, `tenant.${action}_unknown`, { tenant: row.tenant_id, request: row.id, code: 'BAD_RESPONSE' })
    })
    if (await reconcileAdminRequest(ctx, row.id) === 'approved') return committedAnswer(ctx, row.id, action, { reconciled: true })
    throw new HttpError(verifyingMessage, 504)
  }
  // FIX2-1224-B (B-7) สถานะ เลขอ้างอิงของ Core (ของรอบแรกเมื่อ Core คืนผลเดิม) และ audit ในธุรกรรมเดียว
  await ctx.db.transaction(async (tx) => {
    const done = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'approved', decided_at = now(), core_request_id = $2, updated_at = now()
       WHERE id = $1 AND status = 'approving'`, [row.id, requestId],
    )
    if (done.rowCount) {
      await audit(tx, ctx.staff, `tenant.${action}`, {
        tenant: row.tenant_id, request: row.id, requester: row.requester_id, reason: row.reason, requestId,
        sessionsRevoked: num(result.body.sessionsRevoked), supportAccessesEnded: num(result.body.supportAccessesEnded),
        ...(result.body.replay === true ? { replay: true } : {}),
      })
    }
  })
  return committedAnswer(ctx, row.id, action, result.body.replay === true ? { replay: true } : {})
}

// FIX3-1224-B (B-7 รอบ 3) ตอบจากสถานะและเลขอ้างอิงที่ commit แล้ว (ทั้งทางตรงและทางตรวจย้อนหลัง)
async function committedAnswer(ctx: Context, id: string, action: string, extra: Record<string, unknown>) {
  const request = await adminRequestOf(ctx, id)
  if (request.status !== 'approved') throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างอนุมัติ กรุณาโหลดใหม่', 409)
  return { request, status: action === 'suspend' ? 'suspended' : action === 'close' ? 'closed' : 'active', requestId: request.core_request_id ?? null, ...extra } // closed: แพ็ก 6
}

export async function rejectAdminRequest(ctx: Context, rawId: string, body: Record<string, unknown>) {
  if (!canApproveCustomers(ctx.staff)) await deny(ctx, 'tenant.reject_denied', { request: idOf(rawId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์อนุมัติการระงับบริษัท')
  only(body, ['reason'])
  const reason = reasonOf(body.reason, 'เหตุผลที่ปฏิเสธ')
  const row = await adminRequestOf(ctx, rawId)
  if (row.requester_id === ctx.staff.id) {
    await deny(ctx, 'tenant.reject_denied', { tenant: row.tenant_id, request: row.id, code: 'SAME_PERSON' }, 'ผู้ขอและผู้อนุมัติต้องเป็นคนละคน')
  }
  // FIX3-1224-B (คิว + audit) เปลี่ยนสถานะกับ audit ในธุรกรรมเดียว เขียน audit เฉพาะเมื่อเปลี่ยนแถวได้
  const changed = await ctx.db.transaction(async (tx) => {
    const updated = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'rejected', approver_id = $2, approver_name = $3, decision_reason = $4, decided_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'pending' AND ${liveRequest}`, [row.id, ctx.staff.id, ctx.staff.display_name, reason],
    )
    if (!updated.rowCount) return false
    await audit(tx, ctx.staff, `${row.kind.replace('_', '.')}_reject`, { tenant: row.tenant_id, request: row.id, requester: row.requester_id, reason, ...(row.user_id ? { user: row.user_id } : {}) })
    return true
  })
  if (!changed) {
    if (await expireStale(ctx, row.id)) throw new HttpError(expiredMessage, 409)
    throw new HttpError('คำขอนี้ปฏิเสธไม่ได้แล้ว', 409)
  }
  return { request: await adminRequestOf(ctx, row.id) }
}

export async function cancelAdminRequest(ctx: Context, rawId: string, body: Record<string, unknown>) {
  only(body, [])
  const row = await adminRequestOf(ctx, rawId)
  if (row.requester_id !== ctx.staff.id) {
    await deny(ctx, 'tenant.cancel_denied', { tenant: row.tenant_id, request: row.id, code: 'NOT_REQUESTER' }, 'ยกเลิกได้เฉพาะคำขอของตัวเอง')
  }
  // FIX3-1224-B (คิว + audit) เปลี่ยนสถานะกับ audit ในธุรกรรมเดียว เขียน audit เฉพาะเมื่อเปลี่ยนแถวได้
  const changed = await ctx.db.transaction(async (tx) => {
    const updated = await tx.query(
      `UPDATE dooldoo_service.admin_request SET status = 'cancelled', decided_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'pending' AND ${liveRequest}`, [row.id],
    )
    if (!updated.rowCount) return false
    await audit(tx, ctx.staff, `${row.kind.replace('_', '.')}_cancel`, { tenant: row.tenant_id, request: row.id, ...(row.user_id ? { user: row.user_id } : {}) })
    return true
  })
  if (!changed) {
    if (await expireStale(ctx, row.id)) throw new HttpError(expiredMessage, 409)
    throw new HttpError('คำขอนี้ยกเลิกไม่ได้แล้ว', 409)
  }
  return { ok: true }
}

// ---------- กล่องรออนุมัติ (ทุกเรื่องที่ต้องใช้สองคน) ----------

export async function approvals(ctx: Context) {
  const { db, staff } = ctx
  const owner = staff.role === 'owner'
  await sweepAdminRequests(ctx)
  const { rows: admin } = await db.query<AdminRequestRow>(
    `SELECT *, ${expiresAtSql} AS expires_at FROM dooldoo_service.admin_request WHERE status IN ('pending', 'approving', 'verifying') ORDER BY created_at LIMIT 100`,
  )
  const { rows: support } = await db.query(
    `SELECT id, tenant_id, tenant_code, tenant_name, requester_id, requester_name, scope, minutes, reason, created_at
     FROM dooldoo_service.support_request WHERE ${pendingSupport} ORDER BY created_at LIMIT 100`,
  )
  // ร่าง provisioning: ผู้อนุมัติยืนยันที่ Core (scripts/provision-approval.ts) คอนโซลแสดงสถานะและส่งต่อเท่านั้น (เฉพาะเจ้าของ)
  const { rows: drafts } = owner ? await db.query(
    `SELECT id, operation, tenant_id, tenant_label, approval_id, reason, status, requested_by, requested_by_name, created_at, expires_at
     FROM dooldoo_service.provision_draft WHERE (${activeDrafts}) OR status IN ('submitting', 'unconfirmed') ORDER BY created_at LIMIT 100`,
  ) : { rows: [] as Record<string, any>[] }
  const items = [
    ...admin.map((row) => ({
      type: row.kind, id: row.id, tenantId: row.tenant_id, tenantCode: row.tenant_code, tenantName: row.tenant_name,
      requesterId: row.requester_id, requesterName: row.requester_name, reason: row.reason, createdAt: row.created_at, status: row.status,
      expiresAt: row.expires_at ?? null, approverName: row.approver_name,
      ...(row.kind === RESET_KIND || isApproverKind(row.kind) ? { userId: row.user_id ?? null, userLabel: row.user_label ?? null } : {}), // SVC-OPS-1229 แพ็ก 2 · SVC-OPS-APPROVER
      mine: row.requester_id === staff.id,
      canApprove: canApproveCustomers(staff) && row.requester_id !== staff.id && row.status === 'pending',
      canReject: canApproveCustomers(staff) && row.requester_id !== staff.id && row.status === 'pending',
      canCancel: row.requester_id === staff.id && row.status === 'pending',
    })),
    ...support.map((row) => ({
      type: 'support_break_glass', id: row.id, tenantId: row.tenant_id, tenantCode: row.tenant_code, tenantName: row.tenant_name,
      requesterId: row.requester_id, requesterName: row.requester_name, reason: row.reason, createdAt: row.created_at, status: 'pending',
      detail: { scope: row.scope, minutes: row.minutes }, mine: row.requester_id === staff.id,
      canApprove: hasPermission(staff, 'support_approver') && row.requester_id !== staff.id,
      canReject: hasPermission(staff, 'support_approver') && row.requester_id !== staff.id,
      canCancel: row.requester_id === staff.id,
    })),
    ...drafts.map((row) => ({
      type: row.operation, id: row.id, tenantId: row.tenant_id, tenantCode: null, tenantName: row.tenant_label,
      requesterId: row.requested_by, requesterName: row.requested_by_name, reason: row.reason, createdAt: row.created_at, status: row.status,
      detail: { approvalId: row.approval_id, expiresAt: row.expires_at }, mine: row.requested_by === staff.id,
      canApprove: false, canReject: false, canCancel: false, canCheck: true,
    })),
  ].sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))
  const { rows: history } = await db.query(
    `SELECT * FROM (
       SELECT kind AS type, id, tenant_code, coalesce(tenant_name, user_label) AS tenant_name, requester_name, approver_name, status, reason, decision_reason, failure_code, -- SVC-OPS-APPROVER คำขอไม่ผูกบริษัทแสดงชื่อบัญชี
              coalesce(decided_at, updated_at) AS decided_at
       FROM dooldoo_service.admin_request WHERE status IN ('approved', 'rejected', 'cancelled', 'failed', 'expired')
       UNION ALL
       SELECT 'support_break_glass', id, tenant_code, tenant_name, requester_name, approver_name,
              CASE WHEN status = 'pending' THEN 'expired' ELSE status END, reason, decision_reason, NULL, coalesce(decided_at, updated_at)
       FROM dooldoo_service.support_request
       WHERE mode = 'break_glass' AND (status <> 'pending' OR created_at <= now() - make_interval(mins => ${supportLimits.pendingMinutes}))
     ) h ORDER BY decided_at DESC LIMIT 30`,
  )
  return {
    items, history,
    can: {
      customerApprover: canApproveCustomers(staff), supportApprover: hasPermission(staff, 'support_approver'), owner,
    },
  }
}

// ---------- ผู้ใช้ทั้งระบบ ----------

function userSummary(item: Record<string, unknown>) {
  return {
    userId: idOf(item.userId), username: safeText(item.username, 64), displayName: safeText(item.displayName, 120), createdAt: when(item.createdAt),
    status: item.status === 'suspended' ? 'suspended' : 'active', locked: item.locked === true,
    activeCompanies: num(item.activeCompanies), companies: num(item.companies),
  }
}

export async function users(ctx: Context, params: URLSearchParams) {
  need(canReadUsers(ctx.staff), 'ไม่มีสิทธิ์ดูผู้ใช้ทั้งระบบ')
  const q = (params.get('q') ?? '').trim()
  if (q.length < 2) throw new HttpError('พิมพ์ชื่อหรือชื่อผู้ใช้อย่างน้อย 2 ตัวอักษร')
  if (q.length > 100 || control.test(q)) throw new HttpError('คำค้นยาวเกิน 100 ตัวอักษรหรือมีอักขระที่ไม่อนุญาต')
  const result = await viaCore(() => client(ctx).adminUsers(call(ctx), q))
  const items = Array.isArray(result.body.items) ? result.body.items as Record<string, unknown>[] : []
  return { items: items.map(userSummary), can: { manage: canManageCustomers(ctx.staff) } }
}

export async function userPage(ctx: Context, rawId: string) {
  need(canReadUsers(ctx.staff), 'ไม่มีสิทธิ์ดูผู้ใช้ทั้งระบบ')
  const result = await viaCore(() => client(ctx).adminUser(call(ctx), uuid(rawId, 'ผู้ใช้').toLowerCase()))
  const body = result.body as Record<string, any>
  return {
    user: userSummary({ ...body.user, status: body.status }),
    status: body.status === 'suspended' ? 'suspended' : 'active',
    suspension: body.suspension ? { reason: safeText(body.suspension.reason, reasonMax), suspendedAt: when(body.suspension.suspendedAt) } : null,
    lock: { locked: body.lock?.locked === true, failures: num(body.lock?.failures) ?? 0, until: when(body.lock?.until), limit: num(body.lock?.limit) },
    sessions: { open: num(body.sessions?.open) ?? 0, lastSeenAt: when(body.sessions?.lastSeenAt) },
    memberships: (Array.isArray(body.memberships) ? body.memberships : []).map((m: any) => ({
      tenantId: idOf(m.tenantId), tenantCode: safeText(m.tenantCode, 32), companyName: safeText(m.companyName, 200),
      status: ['active', 'suspended', 'removed'].includes(m.status) ? m.status : 'unknown', tenantSuspended: m.tenantSuspended === true, isSuperUser: m.isSuperUser === true,
    })),
    events: (Array.isArray(body.events) ? body.events : []).map((e: any) => ({
      action: safeText(e.action, 60), reason: safeText(e.reason, reasonMax), createdAt: when(e.createdAt), requestId: safeRequestId(e.requestId) ?? null,
    })),
    can: { manage: canManageCustomers(ctx.staff), resetLink: canIssueReset(ctx.staff) },
    approverAccount: body.approverAccount === true, // SVC-OPS-APPROVER บัญชีผู้อนุมัติ: คอนโซลออกลิงก์ตั้งรหัสผ่านไม่ได้ทุกทาง (Core ปฏิเสธ APPROVER_ACCOUNT) ให้แจ้งทีมปฏิบัติการ
    resetLink: resetLinkView(body.resetLink), // SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านที่ยังใช้ได้ (ไม่มีรหัส)
  }
}

const userActions = {
  'revoke-sessions': { core: 'session-revocations', audit: 'user.sessions_revoke' },
  unlock: { core: 'unlock', audit: 'user.unlock' },
  suspension: { core: 'suspension', audit: 'user.suspension' },
} as const

export async function userAction(ctx: Context, rawId: string, action: keyof typeof userActions, body: Record<string, unknown>) {
  const spec = userActions[action]
  // SVC-FIX (SVC-SEC L3) ไม่มีสิทธิ์ = บันทึก *_denied ก่อนตอบ 403 (ไม่ถึง Core)
  if (!canManageCustomers(ctx.staff)) await deny(ctx, `${spec.audit}_denied`, { user: idOf(rawId), code: 'FORBIDDEN' }, 'ต้องมีสิทธิ์จัดการบัญชีลูกค้า')
  const userId = uuid(rawId, 'ผู้ใช้').toLowerCase()
  only(body, action === 'suspension' ? ['action', 'reason'] : ['reason'])
  const reason = reasonOf(body.reason)
  if (action === 'suspension' && body.action !== 'suspend' && body.action !== 'resume') throw new HttpError('เลือก ระงับ หรือ คืนสิทธิ์')
  const payload = action === 'suspension' ? { action: body.action, reason } : { reason }
  const auditAction = action === 'suspension' ? (body.action === 'suspend' ? 'user.suspend' : 'user.resume') : spec.audit
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).adminUserAction(call(ctx), userId, spec.core, payload))
  } catch (err) {
    // Core ปฏิเสธ (403/409 เช่น LAST_SUPER_USER) = *_denied · อย่างอื่น (เชื่อมต่อไม่ได้ ฯลฯ) = *_failed ไม่เก็บเหตุผลซ้ำ
    const status = err instanceof HttpError ? err.status : 500
    await audit(ctx.db, ctx.staff, status === 403 || status === 409 ? `${auditAction}_denied` : `${auditAction}_failed`, { user: userId, code: codeOf(err), status })
    throw err
  }
  const requestId = safeRequestId(result.body.requestId) ?? null
  const counts = {
    sessionsRevoked: num(result.body.sessionsRevoked), launchCodesRevoked: num(result.body.launchCodesRevoked),
    wasLocked: typeof result.body.wasLocked === 'boolean' ? result.body.wasLocked : undefined,
  }
  await audit(ctx.db, ctx.staff, auditAction, { user: userId, reason, requestId, ...counts })
  return { ok: true, requestId, ...counts, status: result.body.status === 'suspended' ? 'suspended' : result.body.status === 'active' ? 'active' : undefined }
}

// ---------- สถานะระบบ (อ่านอย่างเดียว) ----------

const serviceRoot = new URL('../', import.meta.url)
function readText(url: URL) {
  try {
    return readFileSync(url, 'utf8').trim()
  } catch {
    return ''
  }
}
const serviceVersion = (() => {
  try {
    const value = JSON.parse(readText(new URL('package.json', serviceRoot))).version
    return typeof value === 'string' && /^[0-9A-Za-z.+-]{1,40}$/.test(value) ? value : null
  } catch {
    return null
  }
})()
function commitOf() {
  const env = process.env.DOOLDOO_SERVICE_COMMIT?.trim().toLowerCase() ?? ''
  if (/^[0-9a-f]{7,40}$/.test(env)) return env.slice(0, 12)
  const head = readText(new URL('.git/HEAD', serviceRoot))
  const ref = /^ref: (refs\/heads\/[A-Za-z0-9._/-]{1,200})$/.exec(head)?.[1]
  const sha = (ref ? readText(new URL(`.git/${ref}`, serviceRoot)) : head).toLowerCase()
  return /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 12) : null
}
const serviceCommit = commitOf()
const startedAt = new Date().toISOString()

// แอปแยก (HR/ขนส่ง) อยู่บน subdomain ของตัวเอง ตรวจเพียงว่าตอบ HTTP ได้ (ไม่ส่ง cookie/token ไม่ตาม redirect) ภายใน 3 วินาที
const moduleApps = [
  { code: 'hr', label: 'แอป HR', env: 'DOOLDOO_HR_APP_URL' },
  { code: 'transportation', label: 'แอปขนส่ง', env: 'DOOLDOO_TRANSPORT_APP_URL' },
] as const

async function probe(raw: string | undefined) {
  const text = raw?.trim()
  if (!text) return { configured: false, reachable: null, status: null, ms: null, origin: null }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { configured: false, reachable: null, status: null, ms: null, origin: null, error: 'ที่อยู่ไม่ถูกต้อง' }
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return { configured: false, reachable: null, status: null, ms: null, origin: null, error: 'ที่อยู่ไม่ถูกต้อง' }
  const started = Date.now()
  try {
    const res = await fetch(url.origin + '/', { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(3_000), headers: { 'User-Agent': 'dooldoo-service-status' } })
    await res.body?.cancel()
    return { configured: true, reachable: res.status < 500, status: res.status, ms: Date.now() - started, origin: url.origin }
  } catch {
    return { configured: true, reachable: false, status: null, ms: Date.now() - started, origin: url.origin }
  }
}

export async function systemStatus(ctx: Context) {
  const coreClient = ctx.core.client
  const started = Date.now()
  let core: Record<string, unknown> = { reachable: false, error: coreClient ? null : 'ยังไม่ได้เชื่อมต่อ Core' }
  if (coreClient) {
    try {
      const result = await coreSystem(ctx) // SVC-OPS-1229 แพ็ก 3 ผลเดียวกับรายการตรวจ (แคช 5 วินาที)
      if (result.status === 200) {
        const body = result.body as Record<string, any>
        core = {
          reachable: true, ms: Date.now() - started, version: safeText(body.core?.version, 40) || null, commit: safeText(body.core?.commit, 40) || null,
          startedAt: when(body.core?.startedAt), environment: safeText(body.core?.environment, 31) || null,
          schemaStep: num(body.database?.schemaStep), tenantUpgradeStep: num(body.database?.tenantUpgradeStep), dbLatencyMs: num(body.database?.latencyMs),
        }
      } else {
        core = { reachable: true, ms: Date.now() - started, error: refusalMessage(result) } // SVC-OPS-1229 แพ็ก 3 แยกเหตุ เช่น ยังไม่ได้ตั้งกุญแจค้นหา
      }
    } catch (err) {
      core = { reachable: false, ms: Date.now() - started, error: transportMessage(err) } // SVC-OPS-1229 แพ็ก 3 แยกเหตุ (ปฏิเสธการเชื่อมต่อ/ใบรับรอง/หมดเวลา)
    }
  }
  const validTo = coreClient?.certificateExpiry() ?? null
  const expires = validTo ? new Date(validTo) : null
  const certificate = expires && !Number.isNaN(expires.getTime())
    ? { expiresAt: expires.toISOString(), daysLeft: Math.floor((expires.getTime() - Date.now()) / 86_400_000) }
    : null
  const modules = await Promise.all(moduleApps.map(async (app) => ({ code: app.code, label: app.label, ...(await probe(process.env[app.env])) })))
  const ops = await opsStatus(ctx) // SVC-OPS-1229 แพ็ก 3 รายการตรวจ เตือนก่อนล่ม (อ่านอย่างเดียว)
  return {
    service: { version: serviceVersion, commit: serviceCommit, startedAt, node: process.version },
    core, certificate, modules, checkedAt: new Date().toISOString(),
    checks: ops.checks, errors: ops.errors, canReadErrors: ops.canReadErrors, // SVC-OPS-1229 แพ็ก 3
  }
}

// ---------- dispatch ----------

export async function consoleGet(ctx: Context, path: string, params: URLSearchParams) {
  if (path === '/api/console/badges') return badges(ctx)
  if (path === '/api/console/overview') return overviewPage(ctx)
  if (path === '/api/console/companies') return companies(ctx, params)
  if (path === '/api/console/approvals') return approvals(ctx)
  if (path === '/api/console/users') return users(ctx, params)
  if (path === '/api/console/system') return systemStatus(ctx)
  if (path.startsWith('/api/console/approvers')) return approversGet(ctx, path) // SVC-OPS-APPROVER
  const company = /^\/api\/console\/companies\/([^/]+)(?:\/(usage|notes|history))?$/.exec(path)
  if (company) {
    if (company[2] === 'usage') return companyUsage(ctx, company[1])
    if (company[2] === 'notes') return companyNotes(ctx, company[1])
    if (company[2] === 'history') return companyHistory(ctx, company[1], params)
    return companyPage(ctx, company[1])
  }
  const user = /^\/api\/console\/users\/([^/]+)$/.exec(path)
  if (user) return userPage(ctx, user[1])
  return undefined
}

export async function consolePost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/console/admin-requests') return createAdminRequest(ctx, body)
  if (path.startsWith('/api/console/approvers/')) return approversPost(ctx, path, body) // SVC-OPS-APPROVER
  const request = /^\/api\/console\/admin-requests\/([^/]+)\/(approve|reject|cancel)$/.exec(path)
  if (request?.[2] === 'approve') {
    only(body, [])
    return approveAdminRequest(ctx, request[1])
  }
  if (request?.[2] === 'reject') return rejectAdminRequest(ctx, request[1], body)
  if (request?.[2] === 'cancel') return cancelAdminRequest(ctx, request[1], body)
  const note = /^\/api\/console\/companies\/([^/]+)\/notes$/.exec(path)
  if (note) return addCompanyNote(ctx, note[1], body)
  // SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ (ทางตรง) / คำขออนุมัติเมื่อเป้าหมายเป็น Super User
  const reset = /^\/api\/console\/users\/([^/]+)\/(password-reset-link|password-reset-request)$/.exec(path)
  if (reset) return reset[2] === 'password-reset-link' ? issueResetLink(ctx, reset[1], body) : requestResetLink(ctx, reset[1], body)
  const user = /^\/api\/console\/users\/([^/]+)\/(revoke-sessions|unlock|suspension)$/.exec(path)
  if (user) return userAction(ctx, user[1], user[2] as keyof typeof userActions, body)
  return undefined
}
