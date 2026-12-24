import { audit, type Staff } from './auth.ts'
import type { Queryable } from './db.ts'
import { HttpError, requiredText, uuid } from './input.ts'
import { addonCodes, addonIncludes, addonOf, addonSql, moduleCodes, modules, type AddonCode, type ModuleCode } from './modules.ts'

type Action = 'grant' | 'revoke'

export type Company = {
  id: string
  tenant_code: string
  tenant_name: string
  modules: Partial<Record<AddonCode, boolean>>
}
// คำขอแสดงเป็นโมดูลเสริม (คำขอเงินเดือนเดิมแสดงเป็นโมดูล HR) บริษัทละหนึ่งรายการต่อโมดูล
export type AccessRequest = {
  id: string
  tenant_id: string
  module_code: AddonCode
  requested_at: string
  requested_by_name: string | null
  message: string | null
}
export type History = { module_code: ModuleCode, action: Action, actor: string, note: string | null, created_at: string }

function moduleCode(value: unknown): ModuleCode {
  if (typeof value !== 'string' || !Object.hasOwn(modules, value)) throw new HttpError('ไม่พบโมดูล', 404)
  return value as ModuleCode
}

// MOD-HR-1224 คำขอที่ยังเปิดของบริษัท รวม hr/payroll เป็นโมดูล HR รายการเดียว (เก็บคำขอแรกสุด)
export async function openRequests(db: Queryable, tenant?: string) {
  const result = await db.query<AccessRequest>(
    `SELECT * FROM (
       SELECT DISTINCT ON (r.tenant_id, ${addonSql('r.module_code')})
              r.id, r.tenant_id, ${addonSql('r.module_code')} AS module_code, r.requested_at, r.message, u.user_name AS requested_by_name
       FROM dooldoo.module_access_request r LEFT JOIN dooldoo."user" u ON u.id = r.requested_by
       WHERE r.status = 'open' AND r.module_code = ANY($1) AND ($2::uuid IS NULL OR r.tenant_id = $2)
       ORDER BY r.tenant_id, ${addonSql('r.module_code')}, r.requested_at, r.id
     ) open ORDER BY requested_at, id`, [moduleCodes, tenant ?? null],
  )
  return result.rows
}

// สถานะโมดูลเสริมจากแถวสิทธิ์รายรหัส: HR เปิดเมื่อ hr เปิด (เงินเดือนต้องมี HR เสมอ) ไม่แสดง HR กับเงินเดือนแยกกัน
export function addonState(raw: Record<string, unknown>): Partial<Record<AddonCode, boolean>> {
  const state: Partial<Record<AddonCode, boolean>> = {}
  for (const addon of addonCodes) {
    if (addonIncludes[addon].some((code) => code in raw)) state[addon] = raw[addon] === true
  }
  return state
}

export async function dashboard(db: Queryable) {
  const companies = await db.query<Company>(
    `SELECT t.id, t.tenant_code, t.tenant_name,
            COALESCE(jsonb_object_agg(e.module_code, e.granted) FILTER (WHERE e.module_code IS NOT NULL), '{}') AS modules
     FROM dooldoo.tenant t LEFT JOIN dooldoo.tenant_module_entitlement e ON e.tenant_id = t.id
     GROUP BY t.id ORDER BY t.tenant_code`,
  )
  return {
    companies: companies.rows.map((company) => ({ ...company, modules: addonState(company.modules) })),
    requests: await openRequests(db),
  }
}

export async function history(db: Queryable, companyId: string) {
  const result = await db.query<History>(
    `SELECT module_code, action, actor, note, created_at
     FROM dooldoo.tenant_module_entitlement_history WHERE tenant_id = $1 ORDER BY id DESC`,
    [uuid(companyId, 'บริษัท')],
  )
  return result.rows
}

async function lockCompany(db: Queryable, id: string) {
  const result = await db.query('SELECT id FROM dooldoo.tenant WHERE id = $1 FOR NO KEY UPDATE', [id])
  if (!result.rowCount) throw new HttpError('ไม่พบบริษัท', 404)
}

// MOD-HR-1224 เขียนทุกรหัสของโมดูลเสริมในธุรกรรมเดียวกัน: ประวัติรายรหัส แต่ audit เหตุการณ์เดียว
async function writeAddon(db: Queryable, staff: Staff, tenant: string, addon: AddonCode, action: Action, note: string) {
  const includes = addonIncludes[addon]
  for (const code of includes) await writeEntitlement(db, tenant, code, action, staff.display_name, note)
  await audit(db, staff, action, { tenant, module: addon, includes: [...includes], note })
}

async function writeEntitlement(db: Queryable, tenant: string, code: ModuleCode, action: Action, actor: string, note: string) {
  await db.query(
    `INSERT INTO dooldoo.tenant_module_entitlement
       (tenant_id, module_code, granted, granted_by, granted_at, revoked_at, note)
     VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN now() END, CASE WHEN NOT $3 THEN now() END, $5)
     ON CONFLICT (tenant_id, module_code) DO UPDATE SET
       granted = EXCLUDED.granted,
       granted_by = CASE WHEN $3 THEN EXCLUDED.granted_by ELSE tenant_module_entitlement.granted_by END,
       granted_at = CASE WHEN $3 THEN EXCLUDED.granted_at ELSE tenant_module_entitlement.granted_at END,
       revoked_at = EXCLUDED.revoked_at, note = EXCLUDED.note`,
    [tenant, code, action === 'grant', actor, note],
  )
  await db.query(
    `INSERT INTO dooldoo.tenant_module_entitlement_history (tenant_id, module_code, action, actor, note)
     VALUES ($1, $2, $3, $4, $5)`, [tenant, code, action, actor, note],
  )
}

// ปิดคำขอที่ยังเปิดของทุกรหัสในโมดูลเสริม (คำขอ hr หรือ payroll ปิดพร้อมกัน)
async function closeRequests(db: Queryable, staff: Staff, tenant: string, addon: AddonCode, status: 'approved' | 'rejected', note: string) {
  const closed = await db.query<{ id: string }>(
    `UPDATE dooldoo.module_access_request SET status = $3, decided_by = $4, decided_at = now()
     WHERE tenant_id = $1 AND module_code = ANY($2) AND status = 'open' RETURNING id`,
    [tenant, [...addonIncludes[addon]], status, staff.display_name],
  )
  for (const request of closed.rows) {
    await audit(db, staff, status === 'approved' ? 'approve' : 'reject', { request: request.id, tenant, module: addon, note })
  }
}

async function grant(db: Queryable, staff: Staff, tenant: string, addon: AddonCode, note: string) {
  await writeAddon(db, staff, tenant, addon, 'grant', note)
  await closeRequests(db, staff, tenant, addon, 'approved', note)
}

export async function changeEntitlement(db: Queryable, staff: Staff, body: Record<string, unknown>) {
  const tenant = uuid(body.companyId, 'บริษัท')
  const addon = addonOf(moduleCode(body.module))
  const note = requiredText(body.note, 'หมายเหตุ', 500)
  if (body.action !== 'grant' && body.action !== 'revoke') throw new HttpError('การเปลี่ยนสิทธิ์ไม่ถูกต้อง')
  await lockCompany(db, tenant)
  if (body.action === 'grant') return grant(db, staff, tenant, addon, note)
  await writeAddon(db, staff, tenant, addon, 'revoke', note)
}

export async function decideRequest(db: Queryable, staff: Staff, id: string, body: Record<string, unknown>) {
  const request = uuid(id, 'คำขอ')
  const note = requiredText(body.note, 'หมายเหตุ', 500)
  if (body.decision !== 'approve' && body.decision !== 'reject') throw new HttpError('การตัดสินคำขอไม่ถูกต้อง')
  const found = await db.query<{ tenant_id: string }>('SELECT tenant_id FROM dooldoo.module_access_request WHERE id = $1', [request])
  const tenant = found.rows[0]?.tenant_id
  if (!tenant) throw new HttpError('ไม่พบคำขอ', 404)
  // ใช้ลำดับล็อกเดียวกับการอนุญาตโดยตรง
  await lockCompany(db, tenant)
  const pending = await db.query<{ module_code: string }>(
    `SELECT module_code FROM dooldoo.module_access_request WHERE id = $1 AND status = 'open' FOR UPDATE`, [request],
  )
  if (!pending.rowCount) throw new HttpError('คำขอนี้ได้รับการตัดสินแล้ว', 409)
  const addon = addonOf(moduleCode(pending.rows[0].module_code))
  if (body.decision === 'approve') return grant(db, staff, tenant, addon, note)
  await closeRequests(db, staff, tenant, addon, 'rejected', note)
}
