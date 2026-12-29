import { randomUUID } from 'node:crypto'
import type { Staff } from './auth.ts'
import {
  CoreTransportError, coreEnvNames, notConnectedMessage, safeCode, type CoreClient, type CoreResult,
} from './core-client.ts'
import type { Database, Queryable } from './db.ts'
import { HttpError, requiredText, uuid } from './input.ts'
import { coreAppUrl } from './support.ts' // SVC-OPS-1229 แพ็ก 1 ที่อยู่หน้าจอ Core (หน้าอนุมัติ และลิงก์เชิญ)

// Phase 2: คอนโซลเตรียมร่างคำขอและส่งให้ Core (RBAC-10) การอนุมัติอยู่ใน Core ล้วน ๆ
// Service ไม่มีหน้าจอ/เส้นทางอนุมัติ และไม่เขียนสคีมาบริษัทหรือตาราง core

// SVC-OPS-1229 แพ็ก 1 reissue_super_user_invite = ออกลิงก์เชิญ Super User คนแรกใหม่ (ผ่านการอนุมัติเหมือนร่างอื่น)
export type Operation = 'create_tenant' | 'assign_super_user' | 'revoke_super_user' | 'reissue_super_user_invite'
export type DraftStatus = 'drafted' | 'approved' | 'submitting' | 'unconfirmed' | 'executed' | 'rejected' | 'expired' | 'failed' | 'cancelled'

export type DraftRow = {
  id: string
  operation: Operation
  tenant_id: string | null
  tenant_label: string
  approval_id: string
  idempotency_key: string
  confirmation_ref: string
  reason: string
  payload: Record<string, unknown>
  status: DraftStatus
  maybe_sent: boolean
  requested_by: string
  requested_by_name: string
  attempt_count: number
  last_attempt_at: string | null
  last_error_code: string | null
  last_error_message: string | null
  core_request_id: string | null
  result: Record<string, unknown> | null
  created_at: string
  updated_at: string
  expires_at: string
  // RBAC-902 L-6 คำนวณตอนอ่านจากนาฬิกาฐานข้อมูล (ไม่ใช่คอลัมน์จริง): ร่างที่ยังไม่เคยส่งและพ้นเวลาแล้วแต่ยังไม่ถูกเปลี่ยนสถานะ
  stale?: boolean
}

export type CoreLink = { client?: CoreClient, missing: string[] }
export type Context = { db: Database, core: CoreLink, staff: Staff, token: string }

const approvalHours = 24
const replayDays = 30
const stuckSeconds = 150
const ownerOnly = 'เฉพาะเจ้าของใช้งานส่วนจัดการบริษัทและ Super User ได้'

export function requireProvisionOwner(staff: Staff) {
  if (staff.role !== 'owner') throw new HttpError(ownerOnly, 403)
}

// RBAC-204 รายชื่อผู้ใช้ในบริษัทเป็นการอ่านอย่างเดียว เจ้าของและเจ้าหน้าที่ดูได้
export function requireProvisionReader(staff: Staff) {
  if (staff.role !== 'owner' && staff.role !== 'staff') throw new HttpError('ไม่มีสิทธิ์ดูรายชื่อผู้ใช้ในบริษัท', 403)
}

export function coreStatus(link: CoreLink) {
  return { enabled: !!link.client, message: link.client ? 'เชื่อมต่อ Core แล้ว' : notConnectedMessage, missing: link.client ? [] : link.missing }
}

function client(ctx: Context) {
  if (!ctx.core.client) throw new HttpError(notConnectedMessage, 503)
  return ctx.core.client
}

// ข้อความจาก Core ผ่านได้เฉพาะข้อความสั้น ไม่มีอักขระควบคุม
function safeText(value: unknown, max = 300) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''
}

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOrNull = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null
const countOrNull = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : null

// คืนข้อมูลบริษัทจาก Core ให้ browser เฉพาะฟิลด์ตาม TenantSummary ของ RBAC-10 (ไม่ส่งต่อ body ของ Core ทั้งชุด)
// กันกรณี Core ส่ง schema เลขภาษี หรือข้อมูลผู้ใช้เกินสัญญามาโดยไม่ตั้งใจ
export function tenantSummaryView(value: unknown) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
  const ent = raw.entitlements && typeof raw.entitlements === 'object' ? raw.entitlements as Record<string, unknown> : {}
  const hrBundle = ent.hr === true || ent.payroll === true
  return {
    tenantId: idOrNull(raw.tenantId), tenantCode: safeText(raw.tenantCode, 40), companyName: safeText(raw.companyName, 200),
    status: raw.status === 'suspended' ? 'suspended' : raw.status === 'active' ? 'active' : 'unknown',
    // MOD-HR-1224 HR กับเงินเดือนเป็นโมดูลเสริมเดียว: รหัสใดรหัสหนึ่งได้รับอนุญาต = ทั้งคู่
    entitlements: { hr: hrBundle, payroll: hrBundle, transportation: ent.transportation === true },
  }
}

export function tenantDetailView(body: Record<string, unknown>) {
  // ส่วนเสริมนอกสัญญา: superUsers แสดงได้เฉพาะ userId (UUID) และชื่อที่แสดง
  const superUsers = Array.isArray(body.superUsers)
    ? body.superUsers.slice(0, 100).map((user) => {
      const raw = user && typeof user === 'object' ? user as Record<string, unknown> : {}
      return { userId: idOrNull(raw.userId), displayName: safeText(raw.displayName, 120) || undefined }
    }).filter((user) => user.userId)
    : undefined
  return {
    // RBAC-19 Core ไม่มีโหมด legacy แล้ว ค่าอื่นจาก 'rbac' = unknown
    tenant: tenantSummaryView(body.tenant), rbacMode: body.rbacMode === 'rbac' ? 'rbac' : 'unknown',
    rbacRevision: countOrNull(body.rbacRevision), activeSuperUserCount: countOrNull(body.activeSuperUserCount), superUsers,
  }
}

const record_ = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}

// สถานะสมาชิกที่ส่งต่อได้: active/disabled (RBAC-204) และ suspended/removed (RBAC-402) ค่าอื่น = unknown ซึ่งเลือกเป็นเป้าหมายไม่ได้
export type MemberStatus = 'active' | 'disabled' | 'suspended' | 'removed' | 'unknown'
const memberStatuses: readonly string[] = ['active', 'disabled', 'suspended', 'removed']
export function memberStatus(value: unknown): MemberStatus {
  return typeof value === 'string' && memberStatuses.includes(value) ? value as MemberStatus : 'unknown'
}

// RBAC-204 รายชื่อผู้ใช้ในบริษัทจาก Core ผ่าน allowlist เท่านั้น: userId, ชื่อที่แสดง, สถานะ, Super User, บทบาท (RBAC-19 ตัดธง legacyAdmin)
// ถ้า Core ส่งชื่อล็อกอิน อีเมล เบอร์ เลขบัตร หรือสิทธิ์เฉพาะคนมาเกินสัญญา จะไม่ถึง browser
export function membersView(body: Record<string, unknown>) {
  const rbacMode = body.rbacMode === 'rbac' ? 'rbac' : 'unknown'
  const items = Array.isArray(body.items)
    ? body.items.slice(0, 100).map((value) => {
      const raw = record_(value)
      const roles = rbacMode === 'rbac' && Array.isArray(raw.roles)
        ? raw.roles.slice(0, 50).map((role) => {
          const r = record_(role)
          return { roleId: idOrNull(r.roleId), name: safeText(r.name, 100), system: r.system === true }
        }).filter((role) => role.roleId && role.name)
        : []
      return {
        userId: idOrNull(raw.userId), displayName: safeText(raw.displayName, 120),
        status: memberStatus(raw.status),
        isSuperUser: rbacMode === 'rbac' && raw.isSuperUser === true, roles,
      }
    }).filter((item) => item.userId)
    : []
  const cursor = body.nextCursor
  const nextCursor = typeof cursor === 'string' && cursor.length <= 512 && /^[A-Za-z0-9_-]+$/.test(cursor) ? cursor : null
  return { rbacMode, items, nextCursor }
}

export async function tenantMembers(ctx: Context, tenantId: string, params: URLSearchParams) {
  const id = validUuid(tenantId, 'บริษัท')
  const cursor = params.get('cursor') ?? ''
  if (cursor.length > 512 || /[^A-Za-z0-9_-]/.test(cursor)) throw new HttpError('cursor ไม่ถูกต้อง')
  const result = await viaCore(() => client(ctx).listMembers({ sessionToken: ctx.token }, id, { cursor: cursor || undefined, limit: 50 }))
  if (result.status !== 200) coreFailure(result)
  return membersView(result.body)
}

// RBAC-404 เลือก Super User จากสมาชิกของบริษัทเท่านั้น (บริษัทเดิม) Service ตรวจก่อนสร้างร่าง Core ตรวจซ้ำตอนยืนยันจริง
export type MemberView = ReturnType<typeof membersView>['items'][number]
type SuperOperation = 'assign_super_user' | 'revoke_super_user'
const memberScanPages = 20

// เหตุผลที่เลือกผู้ใช้คนนี้ไม่ได้ (undefined = เลือกได้) ใช้ตรงกันทั้ง backend และหน้าจอ
export function targetProblem(member: Pick<MemberView, 'status' | 'isSuperUser'> | undefined, operation: SuperOperation, rbacMode: string) {
  if (!member) return 'ไม่พบผู้ใช้นี้ในรายชื่อสมาชิกของบริษัท'
  if (operation === 'assign_super_user') {
    if (member.status !== 'active') return 'สมาชิกนี้ไม่ได้อยู่ในสถานะใช้งาน (ถูกระงับ ถอน หรือปิดบัญชี) แต่งตั้งไม่ได้'
    if (rbacMode === 'rbac' && member.isSuperUser) return 'ผู้ใช้นี้เป็น Super User อยู่แล้ว'
    return undefined
  }
  if (rbacMode !== 'rbac') return 'ยังอ่านข้อมูลสิทธิ์ของบริษัทจาก Core ไม่ได้ ถอน Super User ไม่ได้'
  return member.isSuperUser ? undefined : 'ผู้ใช้นี้ไม่ได้เป็น Super User'
}

// ไล่หน้ารายชื่อจาก Core (100 คนต่อหน้า ไม่เกิน 20 หน้า) หา userId ที่เลือก
async function findMember(ctx: Context, tenantId: string, userId: string) {
  let cursor: string | undefined
  for (let page = 0; page < memberScanPages; page++) {
    const result = await viaCore(() => client(ctx).listMembers({ sessionToken: ctx.token }, tenantId, { cursor, limit: 100 }))
    if (result.status !== 200) coreFailure(result)
    const view = membersView(result.body)
    const member = view.items.find((item) => item.userId === userId)
    if (member || !view.nextCursor) return { member, rbacMode: view.rbacMode, complete: true }
    cursor = view.nextCursor
  }
  return { member: undefined, rbacMode: 'unknown', complete: false }
}

async function eligibleTarget(ctx: Context, tenantId: string, userId: string, operation: SuperOperation, rbacMode: string) {
  const found = await findMember(ctx, tenantId, userId)
  if (!found.complete) throw new HttpError('บริษัทนี้มีสมาชิกมากเกินกว่าจะตรวจผู้ใช้เป้าหมายได้ครบ กรุณาติดต่อผู้ดูแลระบบ', 409)
  const problem = targetProblem(found.member, operation, rbacMode)
  if (problem) throw new HttpError(problem, 409)
  return found.member!
}

// ชื่อเป้าหมายเก็บใน audit ผู้ให้บริการ (detail.target) ไม่อยู่ใน payload เพราะ payload คือ body ที่ส่ง Core ตามสัญญา (digest)
const targetDetail = (member: MemberView) => ({ userId: member.userId, displayName: member.displayName })

function coreFailure(result: CoreResult): never {
  const message = safeText(result.body.error) || 'Core ปฏิเสธคำขอ'
  const code = safeCode(result.body.code)
  throw new HttpError(code ? `${message} (${code})` : message, result.status === 404 ? 404 : 502)
}

function transportFailure(err: unknown): never {
  if (err instanceof HttpError) throw err
  if (err instanceof CoreTransportError) {
    throw new HttpError(err.code === 'TIMEOUT' ? 'Core ตอบช้าเกินกำหนด กรุณาตรวจผลอีกครั้ง' : 'เชื่อมต่อ Core ไม่ได้ กรุณาลองใหม่', 504)
  }
  throw err
}

async function viaCore(work: () => Promise<CoreResult>) {
  try {
    return await work()
  } catch (err) {
    return transportFailure(err)
  }
}

export function reasonText(value: unknown) {
  const reason = requiredText(value, 'เหตุผล', 500)
  if (/[\u0000-\u001f\u007f]/.test(reason)) throw new HttpError('เหตุผลมีอักขระที่ไม่อนุญาต')
  return reason
}

function validUuid(value: unknown, label: string) {
  try {
    return uuid(typeof value === 'string' ? value.trim() : value, label).toLowerCase()
  } catch {
    throw new HttpError(`${label}ต้องเป็นรหัส UUID`)
  }
}

// รับเฉพาะจำนวนเต็มไม่ติดลบ หรือสตริงตัวเลขล้วน (กัน Number('') = 0, Number(true) = 1)
export function rbacRevision(value: unknown) {
  const ok = typeof value === 'number' ? Number.isSafeInteger(value) && value >= 0
    : typeof value === 'string' && /^\d{1,15}$/.test(value.trim())
  if (!ok) throw new HttpError('รุ่นข้อมูลสิทธิ์ของบริษัทไม่ถูกต้อง กรุณาโหลดข้อมูลบริษัทใหม่')
  return Number(value)
}

function vatRate(value: unknown) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : ''
  if (!/^\d{1,3}(?:\.\d{1,2})?$/.test(text) || Number(text) > 100) throw new HttpError('อัตรา VAT ต้องเป็นตัวเลข 0–100 ทศนิยมไม่เกินสองตำแหน่ง')
  return Number(text).toFixed(2)
}

// RBAC-902 (RBAC-11 L-5) ล้างเลขภาษีออกจาก payload เมื่อร่างปิด ในคำสั่ง UPDATE เดียวกับที่เปลี่ยนสถานะ ทุกทางที่ปิดร่าง
// (หมดอายุแบบกวาด/ตอนส่ง, ยกเลิก, เปลี่ยนเป้าหมาย, ผลตรวจอนุมัติ, ผลส่ง executed/failed) เก็บเพียงธง taxIdProvided ไว้แสดงผล
// ห้ามล้างตอน drafted/approved/submitting/unconfirmed: digest ที่ผู้อนุมัติบันทึกรวม taxId ถ้าล้างแล้วส่งซ้ำจะได้ digest ใหม่ (APPROVAL_REQUIRED)
export const CLOSED_DRAFT_STATUSES: readonly DraftStatus[] = ['executed', 'cancelled', 'rejected', 'failed', 'expired']

// statusSql = นิพจน์ SQL ของสถานะใหม่ (ไม่ระบุ = คำสั่งนั้นตั้งสถานะปิดเสมอ)
export function scrubTaxIdSql(statusSql?: string) {
  const closed = CLOSED_DRAFT_STATUSES.map((status) => `'${status}'`).join(', ')
  const when = statusSql ? `(${statusSql}) IN (${closed}) AND payload ? 'taxId'` : `payload ? 'taxId'`
  return `payload = CASE WHEN ${when} THEN (payload - 'taxId') || '{"taxIdProvided": true}'::jsonb ELSE payload END`
}

// ผลเดียวกับ scrubTaxIdSql สำหรับเทสต์ที่ไม่ใช้ฐานข้อมูล
export function scrubbedPayload(status: DraftStatus, payload: Record<string, unknown>) {
  if (!CLOSED_DRAFT_STATUSES.includes(status) || !('taxId' in payload)) return payload
  const { taxId: _removed, ...rest } = payload
  return { ...rest, taxIdProvided: true }
}

function summary(row: DraftRow) {
  const p = row.payload
  return row.operation === 'create_tenant'
    ? {
      companyName: p.companyName, vatRate: p.vatRate, taxIdProvided: typeof p.taxId === 'string' || p.taxIdProvided === true, initialSuperUserId: p.initialSuperUserId,
      // SVC-OPS-1229 แพ็ก 1 ลูกค้ายังไม่มีบัญชี: ชื่อผู้ใช้ที่จะออกลิงก์เชิญให้
      firstSuperUser: p.firstSuperUser ? firstSuperUserView(p.firstSuperUser) : undefined,
    }
    : { action: p.action, userId: p.userId, expectedRbacRevision: p.expectedRbacRevision }
}

const firstSuperUserView = (value: unknown) => {
  const raw = record_(value)
  return { username: safeText(raw.username, 40), displayName: safeText(raw.displayName, 200) }
}

// RBAC-204 (ข้อค้างจาก E2E RBAC-203d) ข้อมูลที่ผู้อนุมัติต้องใช้กับ scripts/provision-approval.ts ของ Core ให้ digest ตรงกับที่ Service ส่ง:
// Idempotency-Key, ผู้ขอ (staff id ของ Service), บริษัท (ถ้ามี) และ body ครบทุกฟิลด์ตามลำดับสัญญา (taxId ที่ไม่ระบุ = null ซึ่ง Core normalize เหมือนไม่ส่ง)
// ไม่เขียนค่าเหล่านี้ลง log หรือ audit ผู้ให้บริการ ส่งให้เฉพาะ owner ผ่าน GET รายละเอียดร่างตัวเดียว และเฉพาะร่างที่ยังรออนุมัติ
// (รายการร่าง/ผลสร้างร่าง/ผลส่งยังไม่มีเลขภาษีเหมือนเดิม)
const createFields = ['companyName', 'taxId', 'vatRate', 'initialSuperUserId', 'confirmationRef', 'reason', 'approvalId'] as const
const superUserFields = ['action', 'userId', 'expectedRbacRevision', 'confirmationRef', 'reason', 'approvalId'] as const

export function approverHandoff(row: DraftRow) {
  const fields = row.operation === 'create_tenant' ? createFields : superUserFields
  const body = Object.fromEntries(fields.map((field) => [field, row.payload[field] ?? null]))
  return { idempotencyKey: row.idempotency_key, requesterStaffId: row.requested_by, tenantId: row.tenant_id, body }
}

export function publicDraft(row: DraftRow) {
  return {
    id: row.id, operation: row.operation, tenantId: row.tenant_id, tenantLabel: row.tenant_label,
    approvalId: row.approval_id, idempotencyKey: row.idempotency_key, confirmationRef: row.confirmation_ref,
    reason: row.reason, summary: summary(row), status: row.status, maybeSent: row.maybe_sent,
    requestedByName: row.requested_by_name, attemptCount: row.attempt_count, lastAttemptAt: row.last_attempt_at,
    lastErrorCode: row.last_error_code, lastErrorMessage: displayError(row.last_error_code, row.last_error_message), coreRequestId: row.core_request_id,
    result: row.result, createdAt: row.created_at, updatedAt: row.updated_at, expiresAt: row.expires_at,
  }
}

type AuditEntry = {
  draftId: string, action: string, tenantId?: string | null, attemptId?: string | null, requestId?: string | null,
  outcome?: string, httpStatus?: number, detail?: Record<string, unknown>
}

// audit ผู้ให้บริการ: ไม่เก็บ token, session, เลขภาษี หรือ body ดิบ
async function record(db: Queryable, staff: Pick<Staff, 'id' | 'display_name'>, entry: AuditEntry) {
  await db.query(
    `INSERT INTO dooldoo_service.provision_audit
       (draft_id, staff_id, staff_name, action, tenant_id, attempt_id, core_request_id, outcome, http_status, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [entry.draftId, staff.id, staff.display_name, entry.action, entry.tenantId ?? null, entry.attemptId ?? null,
      entry.requestId ?? null, entry.outcome ?? null, entry.httpStatus ?? null, JSON.stringify(entry.detail ?? {})],
  )
}

// RBAC-902 (RBAC-11 L-6) ร่างที่ยังไม่เคยส่งและพ้น 24 ชั่วโมงถือว่าหมดอายุ (ตรงกับอายุ approval ใน Core)
// GET ไม่เขียนข้อมูลและไม่สร้าง audit: อ่านด้วยเงื่อนไขนี้แล้วแสดงเป็น expired (ล้าง taxId ในผลอ่าน) ส่วนการเปลี่ยนสถานะจริงทำที่
// (1) จุดเขียนของร่างนั้น (ส่ง/ยกเลิก/เปลี่ยนเป้าหมาย/ตรวจอนุมัติ) หลัง lock แถว และ (2) งานกวาดของระบบ sweepExpiredDrafts (start.ts)
// เงื่อนไขนี้ไม่ครอบ submitting/unconfirmed หรือร่างที่ maybe_sent จึงไม่แตะข้อมูลที่ใช้ตรวจผลกับ Core
const staleSql = `status IN ('drafted', 'approved') AND NOT maybe_sent AND expires_at <= now()`
const draftColumns = `*, (${staleSql}) AS stale`
export const expiredMessage = 'ร่างหมดอายุแล้ว (24 ชั่วโมง) กรุณาสร้างร่างใหม่และขออนุมัติใหม่'
// ผู้กระทำของงานระบบใน audit: staff_id ต้องอ้างบัญชีจริง (FK) จึงใช้ผู้ขอของร่าง แต่ชื่อ/รายละเอียดบอกชัดว่าเป็นระบบ
export const systemActorName = 'ระบบ (ร่างหมดอายุ)'

async function loadDraft(db: Queryable, id: string, lock = false) {
  const { rows } = await db.query<DraftRow>(
    `SELECT ${draftColumns} FROM dooldoo_service.provision_draft WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [uuid(id, 'ร่างคำขอ')],
  )
  if (!rows[0]) throw new HttpError('ไม่พบร่างคำขอ', 404)
  return rows[0]
}

// มุมมองตอนอ่าน: ร่างที่พ้นเวลาแต่ยังไม่ถูกกวาดแสดงเป็น expired และไม่คืน taxId (ผลเดียวกับที่ฐานจะเป็นหลังกวาด)
export function effectiveDraft(row: DraftRow): DraftRow {
  if (!row.stale) return row
  return { ...row, status: 'expired', payload: scrubbedPayload('expired', row.payload) }
}

export type ExpireTrigger = 'job' | 'submit' | 'cancel' | 'retarget' | 'check'

// เปลี่ยนร่างที่พ้นเวลาเป็น expired พร้อมล้าง taxId ในคำสั่งเดียว แล้วบันทึก audit เฉพาะแถวที่คำสั่งนี้เปลี่ยนจริง
// เรียกซ้ำ/ชนกันไม่เกิด audit ซ้ำ: แถวที่ expired แล้วหรือถูกส่ง (submitting) ไปแล้วไม่ผ่านเงื่อนไขใน WHERE ซึ่ง PostgreSQL ตรวจซ้ำหลังรอ lock
export async function expireDrafts(tx: Queryable, trigger: ExpireTrigger, only?: { id: string, by: Staff }) {
  const { rows } = await tx.query<{ id: string, tenant_id: string | null, requested_by: string }>(
    `UPDATE dooldoo_service.provision_draft SET status = 'expired', ${scrubTaxIdSql()}, updated_at = now()
     WHERE ${staleSql}${only ? ' AND id = $1' : ''} RETURNING id, tenant_id, requested_by`,
    only ? [only.id] : [],
  )
  for (const row of rows) {
    await record(tx, { id: row.requested_by, display_name: systemActorName }, {
      draftId: row.id, action: 'expired', tenantId: row.tenant_id, outcome: 'expired',
      detail: { by: 'system', trigger, ...(only ? { triggeredBy: only.by.id } : {}) },
    })
  }
  return rows.length
}

// งานกวาดของระบบ (ไม่ผูกกับผู้เปิดหน้า) เรียกจาก start.ts เป็นรอบ คืนจำนวนร่างที่เปลี่ยนเป็น expired
export async function sweepExpiredDrafts(db: Database) {
  return db.transaction((tx) => expireDrafts(tx, 'job'))
}

// ใช้ที่จุดเขียนก่อนทำงานกับร่าง: ถ้าพ้นเวลา เปลี่ยนเป็น expired (commit แยก) แล้วปฏิเสธคำขอ
async function rejectIfStale(ctx: Context, row: DraftRow, trigger: ExpireTrigger) {
  if (!row.stale) return
  await ctx.db.transaction((tx) => expireDrafts(tx, trigger, { id: row.id, by: ctx.staff }))
  throw new HttpError(expiredMessage, 409)
}

export async function listTenants(ctx: Context, params: URLSearchParams) {
  const q = (params.get('q') ?? '').trim()
  if (q.length > 100) throw new HttpError('คำค้นยาวเกิน 100 ตัวอักษร')
  const cursor = params.get('cursor') ?? ''
  if (cursor.length > 512) throw new HttpError('cursor ไม่ถูกต้อง')
  const result = await viaCore(() => client(ctx).listTenants({ sessionToken: ctx.token }, { q: q || undefined, cursor: cursor || undefined, limit: 50 }))
  if (result.status !== 200) coreFailure(result)
  const items = Array.isArray(result.body.items) ? result.body.items.slice(0, 100).map(tenantSummaryView).filter((item) => item.tenantId) : []
  const next = typeof result.body.nextCursor === 'string' && result.body.nextCursor.length <= 512 && !/[\u0000-\u001f\u007f]/.test(result.body.nextCursor) ? result.body.nextCursor : null
  return { items, nextCursor: next }
}

export async function tenantDetail(ctx: Context, tenantId: string) {
  const id = validUuid(tenantId, 'บริษัท')
  const result = await viaCore(() => client(ctx).getTenant({ sessionToken: ctx.token }, id))
  if (result.status !== 200) coreFailure(result)
  const { rows } = await ctx.db.query<DraftRow>(
    `SELECT ${draftColumns} FROM dooldoo_service.provision_draft WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`, [id],
  )
  // สัญญา RBAC-10 คืนเพียงจำนวน Super User ถ้า Core ส่ง superUsers เพิ่มจะแสดงด้วย (ผ่าน allowlist)
  return { ...tenantDetailView(result.body), drafts: rows.map((row) => publicDraft(effectiveDraft(row))) }
}

export async function listDrafts(ctx: Context) {
  const { rows } = await ctx.db.query<DraftRow>(`SELECT ${draftColumns} FROM dooldoo_service.provision_draft ORDER BY created_at DESC LIMIT 100`)
  return rows.map((row) => publicDraft(effectiveDraft(row)))
}

export async function draftDetail(ctx: Context, id: string) {
  const draft = effectiveDraft(await loadDraft(ctx.db, id))
  const timeline = await ctx.db.query(
    `SELECT id, action, outcome, http_status, core_request_id, attempt_id, staff_name, detail, created_at
     FROM dooldoo_service.provision_audit WHERE draft_id = $1 ORDER BY id`, [draft.id],
  )
  const waiting = ['drafted', 'approved'].includes(draft.status)
  // SVC-OPS-1229 แพ็ก 1 ร่างแบบคำเชิญ/ออกลิงก์ใหม่ อนุมัติได้ที่หน้าอนุมัติของ Core เท่านั้น (สคริปต์สำรองรับเฉพาะผู้รับที่มีบัญชีแล้ว)
  const scriptable = draft.operation !== 'reissue_super_user_invite' && !draft.payload.firstSuperUser
  const handoff = waiting && scriptable ? approverHandoff(draft) : null
  return { draft: publicDraft(draft), timeline: timeline.rows, handoff, approverPortal: waiting ? approverPortal() : null, ...draftLinks(draft, timeline.rows) }
}

// SVC-OPS-1229 แพ็ก 1 ผู้อนุมัติคนที่สองตัดสินในหน้าอนุมัติของ Core ด้วยบัญชี Core ของตัวเอง (Service ไม่มีปุ่ม/เส้นทางอนุมัติ)
// ส่งเฉพาะที่อยู่หน้า (ไม่มี token/คีย์) ให้เจ้าของคัดลอกส่งผู้อนุมัติ · ยังไม่ตั้ง DOOLDOO_CORE_APP_URL = url null พร้อมเหตุ
export function approverPortal(env: NodeJS.ProcessEnv = process.env) {
  let url: string | null = null
  let problem: string | null = null
  try {
    const page = new URL(coreAppUrl(env))
    page.hash = 'approver'
    url = page.toString()
  } catch (err) {
    problem = err instanceof HttpError ? err.message : 'ยังไม่ได้ตั้งที่อยู่หน้าจอ Core'
  }
  return {
    url, problem,
    steps: [
      'ส่งที่อยู่หน้าอนุมัตินี้ให้ผู้อนุมัติคนที่สอง (ต้องไม่ใช่ผู้สร้างร่าง)',
      'ผู้อนุมัติเข้าสู่ระบบด้วยบัญชี Dooldoo ของตัวเอง ที่ลงทะเบียนเป็นผู้อนุมัติกับฝ่ายปฏิบัติการแล้ว',
      'ผู้อนุมัติตรวจสรุปคำขอ ใส่เลขอ้างอิงหลักฐานจากเจ้าของบริษัท ยืนยันรหัสผ่าน แล้วกดอนุมัติ',
      'กลับมาที่หน้านี้ กด "ตรวจสถานะอนุมัติ" แล้ว "ส่งไป Core" ภายใน 24 ชั่วโมง',
    ],
  }
}

// RBAC-404 ชื่อผู้ใช้เป้าหมาย ณ ตอนสร้างร่าง และร่างก่อน/หลังเมื่อเปลี่ยนเป้าหมาย (จาก audit ผู้ให้บริการของร่างนี้)
export function draftLinks(draft: Pick<DraftRow, 'payload'>, timeline: { action: string, detail?: unknown }[]) {
  const detailOf = (action: string) => record_(timeline.find((row) => row.action === action)?.detail)
  const created = detailOf('draft_created')
  const target = record_(created.target)
  const userId = idOrNull(draft.payload.userId ?? draft.payload.initialSuperUserId)
  return {
    target: userId ? { userId, displayName: target.userId === userId ? safeText(target.displayName, 120) || null : null } : null,
    supersedes: idOrNull(created.supersedes),
    supersededBy: idOrNull(detailOf('superseded').newDraftId),
  }
}

export async function auditTimeline(ctx: Context, params: URLSearchParams) {
  const limit = Math.min(Math.max(Number(params.get('limit')) || 100, 1), 200)
  const { rows } = await ctx.db.query(
    `SELECT a.id, a.draft_id, a.action, a.outcome, a.http_status, a.core_request_id, a.attempt_id, a.staff_name, a.tenant_id,
            a.detail, a.created_at, d.operation, d.tenant_label
     FROM dooldoo_service.provision_audit a JOIN dooldoo_service.provision_draft d ON d.id = a.draft_id
     ORDER BY a.id DESC LIMIT $1`, [limit],
  )
  return rows
}

type DraftInput = {
  operation: Operation, tenantId: string | null, label: string, payload: Record<string, unknown>, approvalId: string, idempotencyKey: string,
  target?: ReturnType<typeof targetDetail>, supersedes?: string,
}

async function insertDraftIn(tx: Queryable, ctx: Context, input: DraftInput, confirmationRef: string, reason: string) {
  const { rows } = await tx.query<DraftRow>(
    `INSERT INTO dooldoo_service.provision_draft
       (operation, tenant_id, tenant_label, approval_id, idempotency_key, confirmation_ref, reason, payload, status,
        requested_by, requested_by_name, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'drafted', $9, $10, now() + make_interval(hours => $11)) RETURNING *`,
    [input.operation, input.tenantId, input.label, input.approvalId, input.idempotencyKey, confirmationRef, reason,
      JSON.stringify(input.payload), ctx.staff.id, ctx.staff.display_name, approvalHours],
  )
  await record(tx, ctx.staff, {
    draftId: rows[0].id, action: 'draft_created', tenantId: input.tenantId, outcome: 'drafted',
    detail: { operation: input.operation, ...(input.target ? { target: input.target } : {}), ...(input.supersedes ? { supersedes: input.supersedes } : {}) },
  })
  return rows[0]
}

async function insertDraft(ctx: Context, input: DraftInput, confirmationRef: string, reason: string) {
  return ctx.db.transaction(async (tx) => publicDraft(await insertDraftIn(tx, ctx, input, confirmationRef, reason)))
}

// ร่างทุกรายการสร้าง approvalId และ idempotency key เป็น UUID v4 ใหม่ แล้วเก็บก่อนส่งเสมอ
export async function createDraft(ctx: Context, body: Record<string, unknown>) {
  const operation = body.operation
  const reason = reasonText(body.reason)
  const confirmationRef = validUuid(body.confirmationRef, 'รหัสอ้างอิงหลักฐานยืนยัน')
  const approvalId = randomUUID()
  const idempotencyKey = randomUUID()

  if (operation === 'create_tenant') {
    client(ctx)
    const companyName = requiredText(body.companyName, 'ชื่อบริษัท', 200)
    if (/[\u0000-\u001f\u007f]/.test(companyName)) throw new HttpError('ชื่อบริษัทมีอักขระที่ไม่อนุญาต')
    if (body.taxId !== undefined && body.taxId !== null && typeof body.taxId !== 'string') throw new HttpError('เลขภาษีต้องเป็นตัวเลข 13 หลัก')
    const taxId = typeof body.taxId === 'string' ? body.taxId.trim() : ''
    if (taxId && !/^\d{13}$/.test(taxId)) throw new HttpError('เลขภาษีต้องเป็นตัวเลข 13 หลัก')
    // SVC-OPS-1229 แพ็ก 1 ลูกค้ายังไม่มีบัญชี Core: ระบุชื่อผู้ใช้ที่จะเชิญแทน userId (เลือกอย่างใดอย่างหนึ่ง) Core ออกลิงก์เชิญให้ตั้งรหัสผ่านเอง
    const invite = body.firstSuperUser !== undefined && body.firstSuperUser !== null
    if (invite && body.initialSuperUserId !== undefined && body.initialSuperUserId !== null && body.initialSuperUserId !== '') {
      throw new HttpError('เลือกอย่างใดอย่างหนึ่ง: บัญชี Core ที่มีอยู่แล้ว หรือเชิญลูกค้าที่ยังไม่มีบัญชี')
    }
    const payload = {
      companyName, ...(taxId ? { taxId } : {}), vatRate: vatRate(body.vatRate ?? '7'),
      ...(invite ? { firstSuperUser: firstSuperUserOf(body.firstSuperUser) } : { initialSuperUserId: validUuid(body.initialSuperUserId, 'บัญชี Core ของ Super User คนแรก') }),
      confirmationRef, reason, approvalId,
    }
    return insertAndRequest(ctx, { operation, tenantId: null, label: companyName, payload, approvalId, idempotencyKey }, confirmationRef, reason)
  }

  // SVC-OPS-1229 แพ็ก 1 ออกลิงก์เชิญ Super User คนแรกใหม่ (ลิงก์หาย/หมดอายุ) Core ตรวจว่ายังไม่มีผู้ตอบรับและบริษัทยังไม่มี Super User
  if (operation === 'reissue_super_user_invite') {
    const tenantId = validUuid(body.tenantId, 'บริษัท')
    const detail = await tenantDetail(ctx, tenantId)
    const payload = { confirmationRef, reason, approvalId }
    return insertAndRequest(ctx, { operation, tenantId, label: detail.tenant.companyName || tenantId, payload, approvalId, idempotencyKey }, confirmationRef, reason)
  }

  if (operation === 'assign_super_user' || operation === 'revoke_super_user') {
    const tenantId = validUuid(body.tenantId, 'บริษัท')
    const detail = await tenantDetail(ctx, tenantId)
    const tenant = detail.tenant
    const revision = rbacRevision(body.expectedRbacRevision)
    if (operation === 'revoke_super_user' && detail.rbacMode !== 'rbac') {
      throw new HttpError('ยังอ่านข้อมูลสิทธิ์ของบริษัทจาก Core ไม่ได้ ถอน Super User ไม่ได้', 409)
    }
    const userId = validUuid(body.userId, 'บัญชี Core ของผู้ใช้')
    // RBAC-404 เป้าหมายต้องอยู่ในรายชื่อสมาชิกของบริษัทนี้ตาม Core และเข้าเกณฑ์ (แต่งตั้ง = active และยังไม่เป็น Super User / ถอน = เป็น Super User)
    const member = await eligibleTarget(ctx, tenantId, userId, operation, detail.rbacMode)
    const payload = {
      action: operation === 'assign_super_user' ? 'assign' : 'revoke', userId,
      expectedRbacRevision: revision, confirmationRef, reason, approvalId,
    }
    return insertAndRequest(ctx, { operation, tenantId, label: tenant.companyName || tenantId, payload, approvalId, idempotencyKey, target: targetDetail(member) }, confirmationRef, reason)
  }
  throw new HttpError('ไม่รู้จักประเภทคำขอ')
}

// ---------- SVC-OPS-1229 แพ็ก 1 ส่งร่างให้ผู้อนุมัติในหน้าอนุมัติของ Core ----------
// ชื่อผู้ใช้กติกาเดียวกับ Core (ขึ้นต้นด้วยตัวอักษร/ตัวเลข ยาวไม่เกิน 32) ชื่อที่แสดงไม่เกิน 200 ตัว
const usernamePattern = /^[A-Za-z0-9](?:[A-Za-z0-9_-]|[.](?=[A-Za-z0-9_-])|\/(?=[A-Za-z0-9_-])){0,31}$/
export function firstSuperUserOf(value: unknown) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  if (!raw || Object.keys(raw).some((key) => key !== 'username' && key !== 'displayName')) throw new HttpError('ข้อมูลลูกค้าที่จะเชิญไม่ถูกต้อง')
  const username = typeof raw.username === 'string' ? raw.username.trim() : ''
  if (!usernamePattern.test(username)) throw new HttpError('ชื่อผู้ใช้ของลูกค้าต้องเป็นตัวอักษรอังกฤษหรือตัวเลข ยาวไม่เกิน 32 ตัว (ใช้ . _ - / คั่นได้)')
  const displayName = requiredText(raw.displayName, 'ชื่อที่แสดงของลูกค้า', 200)
  if (/[\u0000-\u001f\u007f]/.test(displayName)) throw new HttpError('ชื่อที่แสดงของลูกค้ามีอักขระที่ไม่อนุญาต')
  return { username, displayName }
}

const approvalTarget = (operation: Operation) =>
  operation === 'create_tenant' ? 'create' : operation === 'reissue_super_user_invite' ? 'invite-reissue' : 'super-user'

// สร้างร่างแล้วส่งให้ผู้อนุมัติทันที ส่งไม่สำเร็จไม่ทำให้ร่างหาย (กด "ส่งให้ผู้อนุมัติอีกครั้ง" ได้)
async function insertAndRequest(ctx: Context, input: DraftInput, confirmationRef: string, reason: string) {
  const draft = await insertDraft(ctx, input, confirmationRef, reason)
  const approvalRequest = await sendForApproval(ctx, draft.id)
  return { ...draft, approvalRequest }
}

// Core ตรวจรูปแบบและคำนวณ digest เองจาก body เดียวกับที่จะส่งงานจริง (คีย์เดียวกัน) ส่งซ้ำได้ (Core คืนสถานะเดิม)
// audit: approval_requested พร้อมผล (ไม่มี body/token)
async function sendForApproval(ctx: Context, id: string): Promise<{ sent: boolean, message: string }> {
  const row = await loadDraft(ctx.db, id)
  const body = { target: approvalTarget(row.operation), ...(row.tenant_id ? { tenantId: row.tenant_id } : {}), request: row.payload }
  let result: CoreResult | undefined
  let message = ''
  try {
    result = await client(ctx).requestApproval({ sessionToken: ctx.token }, row.idempotency_key, body)
  } catch (err) {
    message = err instanceof CoreTransportError && err.code === 'TIMEOUT' ? 'Core ตอบช้าเกินกำหนด กดส่งให้ผู้อนุมัติอีกครั้ง' : 'เชื่อมต่อ Core ไม่ได้ กดส่งให้ผู้อนุมัติอีกครั้ง'
  }
  const sent = !!result && (result.status === 200 || result.status === 201)
  if (result && !sent) {
    const code = safeCode(result.body.code)
    message = (code ? definitive[code] : '') || safeText(result.body.error) || 'Core ไม่รับคำขอนี้'
  }
  await record(ctx.db, ctx.staff, {
    draftId: row.id, action: 'approval_requested', tenantId: row.tenant_id, requestId: result?.requestId,
    outcome: sent ? 'sent' : 'failed', httpStatus: result?.status, detail: { code: result ? safeCode(result.body.code) ?? null : 'NETWORK' },
  })
  return { sent, message: sent ? 'ส่งให้ผู้อนุมัติแล้ว รอผู้อนุมัติตัดสินในหน้าอนุมัติของ Core' : message }
}

export async function requestApprovalAgain(ctx: Context, id: string) {
  const row = await loadDraft(ctx.db, id)
  await rejectIfStale(ctx, row, 'check')
  if (row.status !== 'drafted' || row.maybe_sent) throw new HttpError('ส่งให้ผู้อนุมัติได้เฉพาะร่างที่ยังรออนุมัติ', 409)
  const approvalRequest = await sendForApproval(ctx, row.id)
  return { draft: publicDraft(await loadDraft(ctx.db, id)), approvalRequest }
}

// ลิงก์เชิญจากรหัสที่ Core ส่งครั้งเดียว: ไม่เก็บในร่าง/audit/log ส่งกลับใน response นี้เท่านั้น
const inviteToken = /^[0-9a-f]{64}$/
function invitationOf(body: Record<string, unknown>, base: URL | null) {
  const token = body.invitationToken
  if (typeof token !== 'string' || !inviteToken.test(token) || !base) return null
  const first = record_(body.firstSuperUser)
  const link = new URL(base)
  link.hash = `invite=${token}`
  return { link: link.toString(), username: safeText(first.username, 40), expiresAt: safeText(first.invitationExpiresAt, 40) || null }
}

// RBAC-404 ข้อ 4 / AC-10 เปลี่ยนผู้ใช้เป้าหมายของร่างแต่งตั้ง/ถอน: การอนุมัติผูกกับ body (digest) และ Idempotency-Key เดิม จึงแก้ร่างเดิมไม่ได้
// ระบบยกเลิกร่างเดิม (superseded) แล้วสร้างร่างใหม่ที่มี Approval ID และ Idempotency-Key ใหม่ ต้องขออนุมัติใหม่ที่ Core ทุกครั้ง
// หลักฐานยืนยันต้องระบุผู้ใช้คนใหม่ จึงรับ confirmationRef ใหม่ revision ใช้ค่าปัจจุบันจาก Core
export async function retargetDraft(ctx: Context, id: string, body: Record<string, unknown>) {
  const reason = reasonText(body.reason)
  const confirmationRef = validUuid(body.confirmationRef, 'รหัสอ้างอิงหลักฐานยืนยัน')
  const userId = validUuid(body.userId, 'บัญชี Core ของผู้ใช้')
  const current = await loadDraft(ctx.db, id)
  await rejectIfStale(ctx, current, 'retarget')
  assertRetargetable(current, userId)
  const detail = await tenantDetail(ctx, current.tenant_id!)
  const operation = current.operation as SuperOperation
  const member = await eligibleTarget(ctx, current.tenant_id!, userId, operation, detail.rbacMode)
  const revision = rbacRevision(detail.rbacRevision)
  const moved = await ctx.db.transaction(async (tx) => {
    // ตรวจซ้ำหลัง lock: อาจถูกส่ง/ยกเลิก/เปลี่ยนเป้าหมาย หรือพ้นเวลาไปแล้วระหว่างคุยกับ Core
    const row = await loadDraft(tx, id, true)
    if (row.stale) {
      await expireDrafts(tx, 'retarget', { id: row.id, by: ctx.staff })
      return undefined
    }
    assertRetargetable(row, userId)
    const approvalId = randomUUID()
    const payload = { action: row.payload.action, userId, expectedRbacRevision: revision, confirmationRef, reason, approvalId }
    const next = await insertDraftIn(tx, ctx, {
      operation, tenantId: row.tenant_id, label: detail.tenant.companyName || row.tenant_label, payload, approvalId, idempotencyKey: randomUUID(),
      target: targetDetail(member), supersedes: row.id,
    }, confirmationRef, reason)
    await tx.query(`UPDATE dooldoo_service.provision_draft SET status = 'cancelled', ${scrubTaxIdSql()}, updated_at = now() WHERE id = $1`, [row.id])
    await record(tx, ctx.staff, {
      draftId: row.id, action: 'superseded', tenantId: row.tenant_id, outcome: 'cancelled',
      detail: { reason, newDraftId: next.id, previousStatus: row.status },
    })
    return { draft: publicDraft(next), superseded: publicDraft(await loadDraft(tx, row.id)) }
  })
  if (!moved) throw new HttpError(expiredMessage, 409)
  // SVC-OPS-1229 แพ็ก 1 ร่างใหม่ส่งให้ผู้อนุมัติทันทีเหมือนร่างที่สร้างใหม่
  return { ...moved, approvalRequest: await sendForApproval(ctx, moved.draft.id) }
}

export function assertRetargetable(row: Pick<DraftRow, 'operation' | 'status' | 'maybe_sent' | 'tenant_id' | 'payload'>, userId: string) {
  if (row.operation !== 'assign_super_user' && row.operation !== 'revoke_super_user') throw new HttpError('เปลี่ยนผู้ใช้เป้าหมายได้เฉพาะร่างแต่งตั้งหรือถอน Super User', 409)
  if (!['drafted', 'approved'].includes(row.status) || row.maybe_sent || !row.tenant_id) {
    throw new HttpError('เปลี่ยนผู้ใช้เป้าหมายได้เฉพาะร่างที่ยังไม่เคยส่งไป Core', 409)
  }
  if (row.payload.userId === userId) throw new HttpError('ผู้ใช้ที่เลือกเป็นเป้าหมายเดิมของร่างนี้อยู่แล้ว', 409)
}

export async function cancelDraft(ctx: Context, id: string, body: Record<string, unknown>) {
  const reason = reasonText(body.reason)
  const cancelled = await ctx.db.transaction(async (tx) => {
    const draft = await loadDraft(tx, id, true)
    // ร่างที่พ้นเวลาปิดเป็น expired (ไม่ใช่ cancelled) ตามเวลาจริง
    if (draft.stale) {
      await expireDrafts(tx, 'cancel', { id: draft.id, by: ctx.staff })
      return undefined
    }
    if (!['drafted', 'approved'].includes(draft.status) || draft.maybe_sent) {
      throw new HttpError('ยกเลิกได้เฉพาะร่างที่ยังไม่เคยส่งไป Core', 409)
    }
    await tx.query(`UPDATE dooldoo_service.provision_draft SET status = 'cancelled', ${scrubTaxIdSql()}, updated_at = now() WHERE id = $1`, [draft.id])
    await record(tx, ctx.staff, { draftId: draft.id, action: 'cancelled', tenantId: draft.tenant_id, outcome: 'cancelled', detail: { reason } })
    return publicDraft(await loadDraft(tx, id))
  })
  if (!cancelled) throw new HttpError(expiredMessage, 409)
  return cancelled
}

// ตรวจสถานะอนุมัติที่ Core (ส่วนเสริมอ่านอย่างเดียว) Service ไม่อนุมัติหรือเปลี่ยนสถานะอนุมัติเอง
export async function checkApproval(ctx: Context, id: string) {
  const draft = await loadDraft(ctx.db, id)
  await rejectIfStale(ctx, draft, 'check')
  if (!['drafted', 'approved'].includes(draft.status)) throw new HttpError('ร่างนี้ไม่ต้องตรวจสถานะอนุมัติแล้ว', 409)
  const result = await viaCore(() => client(ctx).getApproval({ sessionToken: ctx.token }, draft.approval_id))
  const state = result.status === 200 ? safeText(result.body.status, 30) : ''
  // voided = Core ปิด approval เพราะปฏิเสธคำขอแบบ final (RBAC-204) ส่งซ้ำไม่ได้แล้ว
  const next: DraftStatus | undefined = state === 'approved' ? 'approved' : state === 'pending' ? 'drafted'
    : state === 'rejected' || state === 'revoked' ? 'rejected' : state === 'expired' ? 'expired' : state === 'voided' ? 'failed' : undefined
  return ctx.db.transaction(async (tx) => {
    const current = await loadDraft(tx, id, true)
    // พ้นเวลาระหว่างรอ Core: ปิดเป็น expired แทนการรับสถานะจาก Core (ไม่ทำให้ร่างหมดอายุกลับมาเป็น approved)
    if (current.stale) await expireDrafts(tx, 'check', { id: current.id, by: ctx.staff })
    else if (['drafted', 'approved'].includes(current.status) && next) {
      await tx.query(`UPDATE dooldoo_service.provision_draft SET status = $2, ${scrubTaxIdSql('$2::text')}, updated_at = now() WHERE id = $1`, [current.id, next])
    }
    await record(tx, ctx.staff, {
      draftId: current.id, action: 'approval_checked', tenantId: current.tenant_id, requestId: result.requestId,
      outcome: next ?? 'unknown', httpStatus: result.status, detail: { coreStatus: state || null },
    })
    return { draft: publicDraft(await loadDraft(tx, id)), known: !!next }
  })
}

type Outcome = { status: DraftStatus, ok: boolean, sent: boolean, code?: string, message?: string, resend?: boolean }

export const definitive: Record<string, string> = {
  IDEMPOTENCY_CONFLICT: 'คีย์เดิมถูกใช้กับข้อมูลอื่น ให้สร้างร่างใหม่',
  REPLAY_WINDOW_EXPIRED: 'พ้นช่วงเก็บผลของ Core แล้ว ตรวจ ledger กับผู้ดูแลก่อนสร้างรายการใหม่',
  STALE_RBAC_REVISION: 'ข้อมูลสิทธิ์ของบริษัทเปลี่ยนไปหลังสร้างร่าง ให้สร้างร่างใหม่และขออนุมัติใหม่',
  LAST_SUPER_USER: 'ต้องเหลือ Super User ที่ใช้งานได้อย่างน้อยหนึ่งคน',
  STATE_CONFLICT: 'สถานะบริษัทขัดกับคำขอนี้',
  TARGET_NOT_ELIGIBLE: 'บัญชีหรือหลักฐานยืนยันของผู้รับสิทธิ์ใช้ไม่ได้',
  // FIX-1224-B (B-11) รหัสจากรุ่นก่อน (ไม่มีแล้วใน Core ปัจจุบัน) แสดงเป็นข้อความที่ผู้ใช้ต้องทำต่อ ไม่มีคำศัพท์ภายใน
  CUTOVER_NOT_READY: 'บริษัทนี้ยังทำรายการนี้ไม่ได้ ให้สร้างร่างใหม่และขออนุมัติใหม่',
  CUTOVER_GATE_MISSING: 'การอนุมัตินี้ใช้ไม่ได้แล้ว ให้สร้างร่างใหม่และขออนุมัติใหม่',
}

// FIX-1224-B (B-11) ข้อความผิดพลาดที่บันทึกไว้จากรุ่นก่อนอาจมีคำศัพท์ภายใน (ชื่อระบบสิทธิ์ ชื่อขั้นย้ายระบบ) แปลง ณ จุดแสดงผล
// ไม่แก้ข้อมูลเดิมในฐาน (หลักฐาน) หน้าจอแสดงเลขอ้างอิงคำขอแทนรหัสดิบ
export const internalTerms = /rbac|cutover|legacy|shadow\s*diff|ระบบสิทธิ์(เก่า|ใหม่)|สิทธิ์เก่า|สิทธิ์ใหม่|revision/i
export function displayError(code: string | null, message: string | null) {
  if (!message) return message
  if (code && definitive[code] && internalTerms.test(message)) return definitive[code]
  if (internalTerms.test(message)) return 'Core ปฏิเสธคำขอนี้ ให้สร้างร่างใหม่หรือแจ้งผู้ดูแลพร้อมเลขอ้างอิงคำขอ'
  return message
}

// รหัสที่ Core ตอบหลังตรวจ ledger แล้ว จึงยืนยันได้ว่ารายการนี้ไม่ถูก commit (Core คืน replay ก่อนตรวจ business state)
const finalCodes = new Set([
  'IDEMPOTENCY_CONFLICT', 'STALE_RBAC_REVISION', 'LAST_SUPER_USER', 'STATE_CONFLICT', 'TARGET_NOT_ELIGIBLE', 'CUTOVER_NOT_READY',
  'CUTOVER_GATE_MISSING', 'INVALID_REQUEST', 'BODY_TOO_LARGE', 'UNSUPPORTED_MEDIA_TYPE',
])

export function classify(result: CoreResult, hadSent: boolean): Outcome {
  const code = safeCode(result.body.code) ?? ''
  const message = safeText(result.body.error)
  const { status } = result
  if (status === 200 || status === 201) return { status: 'executed', ok: true, sent: true }
  if (code === 'APPROVAL_REQUIRED') return { status: hadSent ? 'unconfirmed' : 'drafted', ok: false, sent: hadSent, code, message: 'ยังไม่ได้รับอนุมัติใน Core หรืออนุมัติหมดอายุ/ถูกเพิกถอน', resend: true }
  if (status === 401 || status === 403) return { status: hadSent ? 'unconfirmed' : 'drafted', ok: false, sent: hadSent, code, message: message || 'Core ไม่อนุญาตคำขอนี้', resend: true }
  if (code === 'REQUEST_IN_PROGRESS' || status === 429 || status === 503 || status >= 500) {
    return { status: 'unconfirmed', ok: false, sent: true, code: code || `HTTP_${status}`, message: message || 'Core ยังไม่พร้อม กรุณาลองส่งซ้ำด้วยคีย์เดิม', resend: true }
  }
  // เคยส่งแล้ว (อาจ commit ไปแล้วแต่ผลตอบหาย) และรหัสไม่ยืนยันว่าไม่ได้ทำ เช่น 404 เพราะ Core ปิด flag หรือพ้นช่วง replay
  // ห้ามปิดเป็น failed เพราะจะชวนให้สร้างร่างใหม่และสร้างบริษัทซ้ำ ให้คงไว้เป็น unconfirmed เพื่อตรวจ ledger
  if (hadSent && !finalCodes.has(code)) {
    return {
      status: 'unconfirmed', ok: false, sent: true, code: code || `HTTP_${status}`,
      message: definitive[code] ?? 'Core ไม่ยืนยันผลของรายการที่เคยส่งแล้ว ตรวจ ledger ที่ Core ก่อนสร้างรายการใหม่', resend: code !== 'REPLAY_WINDOW_EXPIRED',
    }
  }
  return { status: 'failed', ok: false, sent: true, code: code || `HTTP_${status}`, message: definitive[code] ?? (message || 'Core ปฏิเสธคำขอ') }
}

export const DATABASE_NAME = /^tenant[0-9]{6}$/

function resultFields(body: Record<string, unknown>) {
  const allowed = ['tenantId', 'tenantCode', 'companyId', 'initialSuperUserId', 'userId', 'action', 'rbacMode', 'rbacRevision']
  const fields = Object.fromEntries(allowed.filter((key) => body[key] !== undefined && typeof body[key] !== 'object').map((key) => [key, body[key]]))
  // ฐานข้อมูลของบริษัท (tenant + เลขเดียวกับรหัสบริษัท) รับเฉพาะรูปแบบนี้
  if (typeof body.databaseName === 'string' && DATABASE_NAME.test(body.databaseName)) fields.databaseName = body.databaseName
  // SVC-OPS-1229 แพ็ก 1 เก็บได้เฉพาะชื่อผู้ใช้ที่เชิญและวันหมดอายุลิงก์ (ไม่เก็บรหัส/ลิงก์เชิญ)
  const first = record_(body.firstSuperUser)
  if (typeof first.username === 'string') Object.assign(fields, { firstSuperUserUsername: safeText(first.username, 40), invitationExpiresAt: safeText(first.invitationExpiresAt, 40) || null })
  return fields
}

// สถานะใหม่หลังได้ผลจาก Core: executed ชนะเสมอ ผลอื่นเขียนเฉพาะ attempt ล่าสุดที่ยังไม่ executed
const submitStatusSql = `CASE WHEN $2 = 'executed' OR (last_attempt_id = $9 AND status <> 'executed') THEN $2 ELSE status END`

// ส่งร่างไป Core ด้วย Idempotency-Key เดิมทุกครั้ง ไม่ถือ transaction ฐานข้อมูลระหว่างรอ Core
export async function submitDraft(ctx: Context, id: string, body: Record<string, unknown>) {
  if (body.confirm !== true) throw new HttpError('กรุณายืนยันก่อนส่งไป Core')
  const confirmReason = reasonText(body.reason)
  const coreClient = client(ctx)
  const attemptId = randomUUID()
  // SVC-OPS-1229 แพ็ก 1 ร่างที่ได้ลิงก์เชิญกลับมา: ตรวจที่อยู่หน้าจอ Core ก่อนส่ง ไม่ให้รหัสเชิญ (แสดงได้ครั้งเดียว) เสียเปล่า
  const peek = await loadDraft(ctx.db, id)
  const invites = peek.operation === 'reissue_super_user_invite' || !!peek.payload.firstSuperUser
  const inviteBase = invites ? coreAppUrl() : null

  const draft = await ctx.db.transaction(async (tx) => {
    const row = await loadDraft(tx, id, true)
    const now = Date.now()
    if ((CLOSED_DRAFT_STATUSES as readonly string[]).includes(row.status)) throw new HttpError('ร่างนี้ปิดแล้ว ส่งซ้ำไม่ได้', 409)
    const age = now - new Date(row.created_at).getTime()
    const everSent = row.maybe_sent || row.status === 'submitting'
    // ตัดสินหมดอายุด้วยนาฬิกาฐานข้อมูล (stale) แล้ว commit การเปลี่ยนเป็น expired ก่อนปฏิเสธ (เดิม throw ใน transaction ทำให้ถูก rollback)
    if (row.stale) {
      await expireDrafts(tx, 'submit', { id: row.id, by: ctx.staff })
      return undefined
    }
    if (everSent && age >= replayDays * 86_400_000) {
      throw new HttpError('พ้นช่วงเก็บผลของ Core (30 วัน) แล้ว ตรวจ ledger กับผู้ดูแลก่อนสร้างรายการใหม่', 409)
    }
    if (row.status === 'submitting' && row.last_attempt_at && now - new Date(row.last_attempt_at).getTime() < stuckSeconds * 1000) {
      throw new HttpError('กำลังส่งไป Core อยู่ กรุณารอแล้วตรวจผลอีกครั้ง', 409)
    }
    await tx.query(
      `UPDATE dooldoo_service.provision_draft
       SET status = 'submitting', attempt_count = attempt_count + 1, last_attempt_id = $2, last_attempt_at = now(), updated_at = now()
       WHERE id = $1`, [row.id, attemptId],
    )
    await record(tx, ctx.staff, {
      draftId: row.id, action: row.attempt_count ? 'retry' : 'submit', tenantId: row.tenant_id, attemptId, outcome: 'sending',
      detail: { attempt: row.attempt_count + 1, confirmReason },
    })
    return row
  })
  if (!draft) throw new HttpError(expiredMessage, 409)

  let result: CoreResult | undefined
  let transport: CoreTransportError | undefined
  try {
    const call = { sessionToken: ctx.token }
    result = draft.operation === 'create_tenant'
      ? await coreClient.createTenant(call, draft.idempotency_key, draft.payload)
      : draft.operation === 'reissue_super_user_invite' // SVC-OPS-1229 แพ็ก 1
        ? await coreClient.reissueFirstSuperUserInvite(call, draft.tenant_id!, draft.idempotency_key, draft.payload)
        : await coreClient.changeSuperUser(call, draft.tenant_id!, draft.idempotency_key, draft.payload)
  } catch (err) {
    transport = err instanceof CoreTransportError ? err : new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')
  }

  return ctx.db.transaction(async (tx) => {
    const outcome: Outcome = result
      ? classify(result, draft.maybe_sent)
      : transport?.code === 'CONFIG'
        ? { status: draft.maybe_sent ? 'unconfirmed' : 'drafted', ok: false, sent: draft.maybe_sent, code: 'CONFIG', message: notConnectedMessage, resend: true }
        : { status: 'unconfirmed', ok: false, sent: true, code: transport?.code ?? 'NETWORK', message: transport?.code === 'TIMEOUT' ? 'Core ตอบช้า ผลยังไม่ชัดเจน ให้ลองส่งซ้ำด้วยคีย์เดิมเพื่อตรวจผล' : 'เชื่อมต่อ Core ไม่ได้ ให้ลองส่งซ้ำด้วยคีย์เดิม', resend: true }
    const executed = outcome.ok && result ? resultFields(result.body) : null
    const tenantId = executed && idOrNull(executed.tenantId) ? idOrNull(executed.tenantId) : draft.tenant_id
    // เขียนผลเฉพาะเมื่อยังเป็น attempt ล่าสุดและไม่ทับผล executed กันผลของ attempt เก่าที่มาช้าทับผลใหม่
    // ผลที่ executed ชนะเสมอ ส่วน maybe_sent ตั้งเป็น true ได้อย่างเดียว
    const updated = await tx.query(
      `UPDATE dooldoo_service.provision_draft
       SET status = ${submitStatusSql},
           ${scrubTaxIdSql(submitStatusSql)},
           maybe_sent = maybe_sent OR $3, tenant_id = COALESCE($4, tenant_id), core_request_id = COALESCE($5, core_request_id), result = COALESCE($6, result),
           last_error_code = CASE WHEN $2 = 'executed' THEN NULL WHEN last_attempt_id = $9 AND status <> 'executed' THEN $7 ELSE last_error_code END,
           last_error_message = CASE WHEN $2 = 'executed' THEN NULL WHEN last_attempt_id = $9 AND status <> 'executed' THEN $8 ELSE last_error_message END,
           updated_at = now()
       WHERE id = $1 RETURNING (last_attempt_id = $9) AS current`,
      [draft.id, outcome.status, outcome.sent, tenantId, result?.requestId ?? null, executed ? JSON.stringify(executed) : null,
        outcome.ok ? null : outcome.code ?? null, outcome.ok ? null : outcome.message ?? null, attemptId],
    )
    const stale = !outcome.ok && !updated.rows[0]?.current
    await record(tx, ctx.staff, {
      draftId: draft.id, action: outcome.ok ? 'executed' : stale ? 'stale_result' : 'result', tenantId, attemptId, requestId: result?.requestId,
      outcome: outcome.status, httpStatus: result?.status, detail: { code: outcome.code ?? null, replay: result?.replay ?? false },
    })
    // SVC-OPS-1229 แพ็ก 1 ลิงก์เชิญอยู่ในคำตอบนี้เท่านั้น ส่งซ้ำ (replay) Core ไม่คืนรหัส = ต้องสร้างร่างออกลิงก์ใหม่
    const invitation = outcome.ok && result && invites ? invitationOf(result.body, inviteBase) : null
    const lostLink = outcome.ok && invites && !invitation
    return {
      draft: publicDraft(await loadDraft(tx, id)), ok: outcome.ok,
      message: outcome.ok
        ? (lostLink ? 'Core คืนผลเดิมของรายการนี้ ลิงก์เชิญแสดงได้ครั้งเดียว ถ้าลิงก์หาย ให้สร้างร่างออกลิงก์เชิญใหม่' : result?.replay ? 'Core คืนผลเดิมของรายการนี้ (replay)' : 'Core ดำเนินการแล้ว')
        : outcome.message,
      ...(invitation ? { invitation } : {}),
    }
  })
}

export const provisionEnvNames = Object.values(coreEnvNames)

// เส้นทาง GET /api/provision/* คืน undefined เมื่อไม่ใช่เส้นทางที่รู้จัก
export async function provisionGet(ctx: Context, path: string, params: URLSearchParams) {
  // RBAC-204 อ่านอย่างเดียว: owner และ staff (เส้นทางอื่นของ provisioning เฉพาะ owner)
  const members = /^\/api\/provision\/tenants\/([^/]+)\/members$/.exec(path)
  if (members) {
    requireProvisionReader(ctx.staff)
    return tenantMembers(ctx, members[1], params)
  }
  requireProvisionOwner(ctx.staff)
  if (path === '/api/provision/status') return coreStatus(ctx.core)
  if (path === '/api/provision/tenants') return listTenants(ctx, params)
  if (path === '/api/provision/drafts') return listDrafts(ctx)
  if (path === '/api/provision/audit') return auditTimeline(ctx, params)
  const tenant = /^\/api\/provision\/tenants\/([^/]+)$/.exec(path)
  if (tenant) return tenantDetail(ctx, tenant[1])
  const draft = /^\/api\/provision\/drafts\/([^/]+)$/.exec(path)
  if (draft) return draftDetail(ctx, draft[1])
  return undefined
}

export async function provisionPost(ctx: Context, path: string, body: Record<string, unknown>) {
  requireProvisionOwner(ctx.staff)
  if (path === '/api/provision/drafts') return createDraft(ctx, body)
  const action = /^\/api\/provision\/drafts\/([^/]+)\/(submit|cancel|check|retarget|request-approval)$/.exec(path)
  if (action?.[2] === 'request-approval') return requestApprovalAgain(ctx, action[1]) // SVC-OPS-1229 แพ็ก 1
  if (action?.[2] === 'submit') return submitDraft(ctx, action[1], body)
  if (action?.[2] === 'cancel') return cancelDraft(ctx, action[1], body)
  if (action?.[2] === 'retarget') return retargetDraft(ctx, action[1], body)
  if (action?.[2] === 'check') return checkApproval(ctx, action[1])
  return undefined
}
