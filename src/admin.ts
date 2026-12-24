import { randomBytes } from 'node:crypto'
import {
  audit, hashPassword, loginLimiter, staffPermissions, verifyPassword, type Staff, type StaffPermission,
} from './auth.ts'
import type { Queryable } from './db.ts'
import { HttpError, requiredText, uuid } from './input.ts'
import { openRequests } from './entitlements.ts'
import { auditView } from './audit-view.ts'
import { addonCodes, addonSql, moduleCodes } from './modules.ts'

// CON-ADMIN (CON-1223) ส่วนดูแลลูกค้าของคอนโซลผู้ให้บริการ: หน้าแรกสรุป รายละเอียดบริษัท ค้น audit และจัดการเจ้าหน้าที่
// อ่านทะเบียนบริษัท/สิทธิ์โมดูลของ core ตามขอบเขตเดิม ไม่แตะสคีมาบริษัท ข้อมูลผู้ใช้ในบริษัทมาจาก Core (members) เท่านั้น
// ห้ามคืน password_hash, token หรือ session hash ทุกเส้นทาง

const ownerOnly = 'เฉพาะเจ้าของใช้งานส่วนนี้ได้'
export function requireAdminOwner(staff: Staff) {
  if (staff.role !== 'owner') throw new HttpError(ownerOnly, 403)
}

// เจ้าหน้าที่ที่เจ้าของรีเซ็ตรหัสผ่านให้ ต้องตั้งรหัสใหม่ก่อนใช้งานอื่น (ยกเว้นดู session, ตั้งรหัส, ออกจากระบบ)
export const passwordChangeRequired = 'กรุณาตั้งรหัสผ่านใหม่ก่อนใช้งานคอนโซล'
export function requireActiveStaff(staff: Pick<Staff, 'password_must_change'>, method: string, path: string) {
  if (!staff.password_must_change) return
  if (method === 'POST' && (path === '/api/password' || path === '/api/logout')) return
  throw new HttpError(passwordChangeRequired, 403)
}

// production: runtime role อาจยังไม่มี SELECT (created_at) บน dooldoo.tenant (ดูรายงาน CON-ADMIN) ให้แสดง "ไม่ทราบ" แทนการล้มทั้งหน้า
async function tenantCreatedAt(db: Queryable, id?: string) {
  try {
    const { rows } = await db.query<{ id: string, created_at: string }>(
      `SELECT id, created_at FROM dooldoo.tenant${id ? ' WHERE id = $1' : ''}`, id ? [id] : [],
    )
    return Object.fromEntries(rows.map((row) => [row.id, row.created_at])) as Record<string, string>
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === '42501') return null
    throw err
  }
}

const activeDraftStatuses = ['drafted', 'approved', 'submitting', 'unconfirmed']

export async function overview(db: Queryable, staff: Staff) {
  const companies = await db.query<{ total: number }>('SELECT count(*)::int AS total FROM dooldoo.tenant')
  // MOD-HR-1224 นับตามโมดูลเสริม (HR รวมเงินเดือน) และนับคำขอบริษัทละหนึ่งต่อโมดูล
  const modules = await db.query<{ module_code: string, granted: number }>(
    `SELECT module_code, count(*) FILTER (WHERE granted)::int AS granted
     FROM dooldoo.tenant_module_entitlement WHERE module_code = ANY($1) GROUP BY module_code`, [addonCodes],
  )
  const requests = await db.query<{ open: number, oldest: string | null }>(
    `SELECT count(DISTINCT (tenant_id, ${addonSql('module_code')}))::int AS open, min(requested_at) AS oldest
     FROM dooldoo.module_access_request WHERE status = 'open' AND module_code = ANY($1)`, [moduleCodes],
  )
  const createdAt = await tenantCreatedAt(db)
  const since = Date.now() - 30 * 86_400_000
  const base = {
    companies: companies.rows[0].total,
    newCompanies30d: createdAt ? Object.values(createdAt).filter((at) => new Date(at).getTime() >= since).length : null,
    createdAt,
    modules: Object.fromEntries(addonCodes.map((code) => [code, modules.rows.find((row) => row.module_code === code)?.granted ?? 0])),
    openRequests: requests.rows[0].open,
    oldestRequestAt: requests.rows[0].oldest,
  }
  if (staff.role !== 'owner') return base
  const staffCounts = await db.query<{ active: number, disabled: number, support: number }>(
    `SELECT count(*) FILTER (WHERE disabled_at IS NULL)::int AS active, count(*) FILTER (WHERE disabled_at IS NOT NULL)::int AS disabled,
            count(*) FILTER (WHERE disabled_at IS NULL AND 'support' = ANY(permissions))::int AS support
     FROM dooldoo_service.staff`,
  )
  const drafts = await db.query<{ status: string, n: number }>(
    `SELECT CASE WHEN status IN ('drafted', 'approved') AND NOT maybe_sent AND expires_at <= now() THEN 'expired' ELSE status END AS status,
            count(*)::int AS n
     FROM dooldoo_service.provision_draft WHERE status = ANY($1) GROUP BY 1`, [activeDraftStatuses],
  )
  const recent = await searchAudit(db, new URLSearchParams({ limit: '8' }))
  return {
    ...base,
    staff: staffCounts.rows[0],
    drafts: Object.fromEntries(drafts.rows.filter((row) => row.status !== 'expired').map((row) => [row.status, row.n])),
    recent: recent.items,
  }
}

export async function companyDetail(db: Queryable, staff: Staff, companyId: string) {
  const id = uuid(companyId, 'บริษัท')
  const tenant = await db.query<{ id: string, tenant_code: string, tenant_name: string }>(
    'SELECT id, tenant_code, tenant_name FROM dooldoo.tenant WHERE id = $1', [id],
  )
  if (!tenant.rowCount) throw new HttpError('ไม่พบบริษัท', 404)
  const createdAt = await tenantCreatedAt(db, id)
  const modules = await db.query(
    `SELECT module_code, granted, granted_by, granted_at, revoked_at, note
     FROM dooldoo.tenant_module_entitlement WHERE tenant_id = $1 AND module_code = ANY($2) ORDER BY module_code`, [id, addonCodes],
  )
  // MOD-HR-1224 แสดงตามโมดูลเสริม: สถานะ HR มาจากแถว hr คำขอ hr/payroll รวมเป็นรายการเดียว
  const requests = (await openRequests(db, id)).map(({ tenant_id: _tenant, ...request }) => request)
  const company = { ...tenant.rows[0], created_at: createdAt ? createdAt[id] ?? null : null }
  const base = { company, modules: modules.rows, requests }
  if (staff.role !== 'owner') return base
  // ร่าง provisioning ของบริษัทนี้ (เฉพาะเจ้าของ เหมือนส่วน Super User) ไม่คืน payload/เลขภาษี
  const drafts = await db.query(
    `SELECT id, operation, CASE WHEN status IN ('drafted', 'approved') AND NOT maybe_sent AND expires_at <= now() THEN 'expired' ELSE status END AS status,
            requested_by_name, created_at, updated_at
     FROM dooldoo_service.provision_draft WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 10`, [id],
  )
  return { ...base, drafts: drafts.rows }
}

// ---------- audit ----------

const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const datePattern = /^\d{4}-\d{2}-\d{2}$/

function optionalUuid(params: URLSearchParams, key: string, label: string) {
  const value = params.get(key)?.trim()
  if (!value) return null
  if (!uuidPattern.test(value)) throw new HttpError(`${label}ไม่ถูกต้อง`)
  return value.toLowerCase()
}

function optionalDate(params: URLSearchParams, key: string, label: string) {
  const value = params.get(key)?.trim()
  if (!value) return null
  if (!datePattern.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) throw new HttpError(`${label}ต้องเป็นวันที่ YYYY-MM-DD`)
  return value
}

function encodeCursor(at: string, source: string, id: string) {
  return Buffer.from(JSON.stringify([at, source, id])).toString('base64url')
}

function decodeCursor(value: string) {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
    if (Array.isArray(parsed) && parsed.length === 3 && typeof parsed[0] === 'string' && !Number.isNaN(Date.parse(parsed[0]))
      && (parsed[1] === 'console' || parsed[1] === 'provision') && /^\d{1,18}$/.test(String(parsed[2]))) {
      return parsed as [string, string, string]
    }
  } catch {
    // ตกไปปฏิเสธด้านล่าง
  }
  throw new HttpError('cursor ไม่ถูกต้อง')
}

export type AuditItem = {
  source: 'console' | 'provision', id: string, created_at: string, staff_id: string, staff_name: string, action: string,
  tenant_id: string | null, tenant_code: string | null, tenant_name: string | null, outcome: string | null, request_id: string | null,
  detail: Record<string, unknown>
}

// รวม audit ของคอนโซล (dooldoo_service.audit) กับ provider audit (provision_audit) ค้นได้ตามแหล่ง การกระทำ เจ้าหน้าที่ บริษัท ช่วงวัน และข้อความ
// ช่วงวันตีความตามเวลาประเทศไทย ถึงวันที่ = รวมทั้งวัน
export async function searchAudit(db: Queryable, params: URLSearchParams) {
  const source = params.get('source')?.trim() || null
  if (source && source !== 'console' && source !== 'provision') throw new HttpError('แหล่งบันทึกไม่ถูกต้อง')
  const action = params.get('action')?.trim() || null
  if (action && !/^[a-z_.]{1,40}$/.test(action)) throw new HttpError('การกระทำไม่ถูกต้อง')
  const staffId = optionalUuid(params, 'staff', 'เจ้าหน้าที่')
  const tenantId = optionalUuid(params, 'tenant', 'บริษัท')
  const from = optionalDate(params, 'from', 'วันที่เริ่ม')
  const to = optionalDate(params, 'to', 'วันที่สิ้นสุด')
  if (from && to && from > to) throw new HttpError('วันที่เริ่มต้องไม่หลังวันที่สิ้นสุด')
  const q = (params.get('q') ?? '').trim()
  if (q.length > 100 || /[\u0000-\u001f\u007f]/.test(q)) throw new HttpError('คำค้นยาวเกิน 100 ตัวอักษรหรือมีอักขระที่ไม่อนุญาต')
  const pattern = q ? `%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%` : null
  const limit = Math.min(Math.max(Number.parseInt(params.get('limit') ?? '', 10) || 50, 1), 100)
  const cursorText = params.get('cursor') ?? ''
  if (cursorText.length > 300) throw new HttpError('cursor ไม่ถูกต้อง')
  const cursor = cursorText ? decodeCursor(cursorText) : null

  const { rows } = await db.query<AuditItem & { cursor_at: string }>(
    `WITH entries AS (
       SELECT 'console'::text AS source, a.id, a.created_at, a.staff_id, a.staff_name, a.action,
              CASE WHEN a.detail->>'tenant' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN (a.detail->>'tenant')::uuid END AS tenant_id,
              NULL::text AS outcome, NULL::text AS request_id, a.detail
       FROM dooldoo_service.audit a
       UNION ALL
       SELECT 'provision', p.id, p.created_at, p.staff_id, p.staff_name, p.action, p.tenant_id, p.outcome, p.core_request_id,
              p.detail || jsonb_build_object('operation', d.operation, 'draftId', p.draft_id, 'tenantLabel', d.tenant_label)
       FROM dooldoo_service.provision_audit p JOIN dooldoo_service.provision_draft d ON d.id = p.draft_id
     )
     SELECT e.source, e.id::text AS id, e.created_at, e.created_at::text AS cursor_at, e.staff_id, e.staff_name, e.action, e.tenant_id,
            t.tenant_code, COALESCE(t.tenant_name, e.detail->>'tenantLabel') AS tenant_name, e.outcome, e.request_id, e.detail
     FROM entries e LEFT JOIN dooldoo.tenant t ON t.id = e.tenant_id
     WHERE ($1::text IS NULL OR e.source = $1)
       AND ($2::text IS NULL OR e.action = $2)
       AND ($3::uuid IS NULL OR e.staff_id = $3)
       AND ($4::uuid IS NULL OR e.tenant_id = $4)
       AND ($5::date IS NULL OR e.created_at >= ($5::date::timestamp AT TIME ZONE 'Asia/Bangkok'))
       AND ($6::date IS NULL OR e.created_at < (($6::date + 1)::timestamp AT TIME ZONE 'Asia/Bangkok'))
       AND ($7::text IS NULL OR e.staff_name ILIKE $7 OR e.action ILIKE $7 OR t.tenant_name ILIKE $7 OR t.tenant_code ILIKE $7
            OR e.request_id ILIKE $7 OR e.detail::text ILIKE $7)
       AND ($8::timestamptz IS NULL OR (e.created_at, e.source, e.id) < ($8::timestamptz, $9::text, $10::bigint))
     ORDER BY e.created_at DESC, e.source DESC, e.id DESC
     LIMIT $11`,
    [source, action, staffId, tenantId, from, to, pattern, cursor?.[0] ?? null, cursor?.[1] ?? null, cursor?.[2] ?? null, limit + 1],
  )
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    // FIX2-1224-B (B-11) หน้าจอได้เฉพาะรายละเอียดที่ผ่าน allowlist + ข้อเท็จจริงภาษาไทย (บันทึกดิบในฐานไม่เปลี่ยน)
    items: page.map(({ cursor_at: _cursor, ...item }) => auditView(item)),
    nextCursor: rows.length > limit && last ? encodeCursor(last.cursor_at, last.source, last.id) : null,
  }
}

// ---------- เจ้าหน้าที่ ----------

export async function staffList(db: Queryable) {
  const { rows } = await db.query(
    `SELECT s.id, s.username, s.display_name, s.role, s.permissions, s.disabled_at, s.password_must_change, s.created_at,
            (SELECT max(a.created_at) FROM dooldoo_service.audit a WHERE a.staff_id = s.id AND a.action IN ('login', 'setup')) AS last_login_at,
            (SELECT count(*) FROM dooldoo_service.session x WHERE x.staff_id = s.id AND x.expires_at > now())::int AS active_sessions
     FROM dooldoo_service.staff s
     ORDER BY s.role = 'owner' DESC, s.disabled_at IS NOT NULL, s.username`,
  )
  return rows
}

type Target = { id: string, username: string, role: Staff['role'], disabled_at: string | null, permissions: StaffPermission[] }

async function lockTarget(db: Queryable, rawId: string) {
  const id = uuid(rawId, 'บัญชีเจ้าหน้าที่')
  const { rows } = await db.query<Target>(
    'SELECT id, username, role, disabled_at, permissions FROM dooldoo_service.staff WHERE id = $1 FOR UPDATE', [id],
  )
  if (!rows[0]) throw new HttpError('ไม่พบบัญชีเจ้าหน้าที่', 404)
  return rows[0]
}

export function permissionList(value: unknown): StaffPermission[] {
  if (!Array.isArray(value) || value.length > staffPermissions.length || new Set(value).size !== value.length) throw new HttpError('สิทธิ์เจ้าหน้าที่ไม่ถูกต้อง')
  const known: readonly string[] = staffPermissions
  if (value.some((item) => typeof item !== 'string' || !known.includes(item))) throw new HttpError('สิทธิ์เจ้าหน้าที่ไม่ถูกต้อง')
  return staffPermissions.filter((permission) => value.includes(permission))
}

export async function setPermissions(db: Queryable, staff: Staff, rawId: string, body: Record<string, unknown>) {
  const permissions = permissionList(body.permissions)
  const target = await lockTarget(db, rawId)
  if (target.disabled_at) throw new HttpError('บัญชีนี้ถูกระงับอยู่ เปิดบัญชีก่อนแก้สิทธิ์', 409)
  await db.query('UPDATE dooldoo_service.staff SET permissions = $2 WHERE id = $1', [target.id, permissions])
  await audit(db, staff, 'staff_permissions', { staff: target.id, username: target.username, before: target.permissions, after: permissions })
  return { id: target.id, permissions }
}

export async function enableStaff(db: Queryable, staff: Staff, rawId: string) {
  const target = await lockTarget(db, rawId)
  if (target.role !== 'staff' || !target.disabled_at) throw new HttpError('ไม่พบบัญชีเจ้าหน้าที่ที่เปิดใหม่ได้', 404)
  await db.query('UPDATE dooldoo_service.staff SET disabled_at = NULL WHERE id = $1', [target.id])
  await audit(db, staff, 'enable_staff', { staff: target.id, username: target.username })
  return { ok: true }
}

export async function renameStaff(db: Queryable, staff: Staff, rawId: string, body: Record<string, unknown>) {
  const name = requiredText(body.displayName, 'ชื่อเจ้าหน้าที่', 120)
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new HttpError('ชื่อเจ้าหน้าที่มีอักขระที่ไม่อนุญาต')
  const target = await lockTarget(db, rawId)
  await db.query('UPDATE dooldoo_service.staff SET display_name = $2 WHERE id = $1', [target.id, name])
  await audit(db, staff, 'rename_staff', { staff: target.id, username: target.username })
  return { ok: true }
}

// รีเซ็ตรหัสผ่านแบบปลอดภัย: ระบบสุ่มรหัสชั่วคราว แสดงให้เจ้าของครั้งเดียว (ไม่เก็บ ไม่ log ไม่ลง audit)
// ยกเลิกทุก session ของเจ้าหน้าที่คนนั้น และบังคับตั้งรหัสใหม่ทันทีที่เข้าสู่ระบบ เจ้าของรีเซ็ตรหัสตัวเองไม่ได้ (ใช้เปลี่ยนรหัสผ่าน)
export async function resetPassword(db: Queryable, staff: Staff, rawId: string) {
  const target = await lockTarget(db, rawId)
  if (target.id === staff.id) throw new HttpError('รีเซ็ตรหัสผ่านของตัวเองไม่ได้ ใช้เมนูเปลี่ยนรหัสผ่าน', 409)
  if (target.role !== 'staff' || target.disabled_at) throw new HttpError('รีเซ็ตได้เฉพาะบัญชีเจ้าหน้าที่ที่ใช้งานอยู่', 409)
  const temporaryPassword = randomBytes(15).toString('base64url')
  await db.query(
    'UPDATE dooldoo_service.staff SET password_hash = $2, password_must_change = true WHERE id = $1',
    [target.id, await hashPassword(temporaryPassword)],
  )
  await db.query('DELETE FROM dooldoo_service.session WHERE staff_id = $1', [target.id])
  await audit(db, staff, 'reset_password', { staff: target.id, username: target.username })
  return { temporaryPassword }
}

const passwordLimit = loginLimiter()

// เปลี่ยนรหัสผ่านตัวเอง ต้องยืนยันรหัสเดิม ยกเลิก session อื่นของตัวเอง (คง session ปัจจุบัน)
export async function changeOwnPassword(db: Queryable, staff: Staff, tokenHash: string, body: Record<string, unknown>) {
  const current = body.currentPassword
  const next = body.newPassword
  if (typeof current !== 'string' || !current || current.length > 256) throw new HttpError('กรุณาระบุรหัสผ่านปัจจุบัน')
  if (typeof next !== 'string' || next.length > 256) throw new HttpError('กรุณาระบุรหัสผ่านใหม่')
  if (next === current) throw new HttpError('รหัสผ่านใหม่ต้องไม่ซ้ำรหัสเดิม')
  return passwordLimit(staff.id, async () => {
    const { rows } = await db.query<{ password_hash: string }>(
      'SELECT password_hash FROM dooldoo_service.staff WHERE id = $1 AND disabled_at IS NULL FOR UPDATE', [staff.id],
    )
    if (!(await verifyPassword(current, rows[0]?.password_hash))) throw new HttpError('รหัสผ่านปัจจุบันไม่ถูกต้อง', 403)
    const hash = await hashPassword(next)
    await db.query('UPDATE dooldoo_service.staff SET password_hash = $2, password_must_change = false WHERE id = $1', [staff.id, hash])
    await db.query('DELETE FROM dooldoo_service.session WHERE staff_id = $1 AND token_hash <> $2', [staff.id, tokenHash])
    await audit(db, staff, 'change_password', {})
    return { ok: true }
  })
}

// ---------- dispatch ----------

export async function adminGet(db: Queryable, staff: Staff, path: string, params: URLSearchParams) {
  if (path === '/api/overview') return overview(db, staff)
  const company = /^\/api\/companies\/([^/]+)$/.exec(path)
  if (company) return companyDetail(db, staff, company[1])
  if (path === '/api/audit') {
    requireAdminOwner(staff)
    return searchAudit(db, params)
  }
  return undefined
}

export async function adminPost(db: Queryable, staff: Staff, tokenHash: string, path: string, body: Record<string, unknown>) {
  if (path === '/api/password') return changeOwnPassword(db, staff, tokenHash, body)
  const match = /^\/api\/staff\/([^/]+)\/(permissions|enable|reset-password|rename)$/.exec(path)
  if (!match) return undefined
  requireAdminOwner(staff)
  if (match[2] === 'permissions') return setPermissions(db, staff, match[1], body)
  if (match[2] === 'enable') return enableStaff(db, staff, match[1])
  if (match[2] === 'rename') return renameStaff(db, staff, match[1], body)
  return resetPassword(db, staff, match[1])
}
