import { audit, type Staff } from './auth.ts'
import type { Queryable } from './db.ts'
import { HttpError, requiredText, uuid } from './input.ts'
import { moduleCodes, modules, type ModuleCode } from './modules.ts'

type Action = 'grant' | 'revoke'

export type Company = {
  id: string
  tenant_code: string
  tenant_name: string
  modules: Partial<Record<ModuleCode, boolean>>
}
export type AccessRequest = {
  id: string
  tenant_id: string
  module_code: ModuleCode
  requested_at: string
  requested_by_name: string | null
  message: string | null
}
export type History = { module_code: ModuleCode, action: Action, actor: string, note: string | null, created_at: string }

function moduleCode(value: unknown): ModuleCode {
  if (typeof value !== 'string' || !Object.hasOwn(modules, value)) throw new HttpError('ไม่พบโมดูล', 404)
  return value as ModuleCode
}

export async function dashboard(db: Queryable) {
  const companies = await db.query<Company>(
    `SELECT t.id, t.tenant_code, t.tenant_name,
            COALESCE(jsonb_object_agg(e.module_code, e.granted) FILTER (WHERE e.module_code IS NOT NULL), '{}') AS modules
     FROM dooldoo.tenant t LEFT JOIN dooldoo.tenant_module_entitlement e ON e.tenant_id = t.id
     GROUP BY t.id ORDER BY t.tenant_code`,
  )
  const requests = await db.query<AccessRequest>(
    `SELECT r.id, r.tenant_id, r.module_code, r.requested_at, r.message, u.user_name AS requested_by_name
     FROM dooldoo.module_access_request r LEFT JOIN dooldoo."user" u ON u.id = r.requested_by
     WHERE r.status = 'open' AND r.module_code = ANY($1) ORDER BY r.requested_at, r.id`, [moduleCodes],
  )
  return { companies: companies.rows, requests: requests.rows }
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

async function writeEntitlement(db: Queryable, staff: Staff, tenant: string, code: ModuleCode, action: Action, note: string) {
  await db.query(
    `INSERT INTO dooldoo.tenant_module_entitlement
       (tenant_id, module_code, granted, granted_by, granted_at, revoked_at, note)
     VALUES ($1, $2, $3, $4, CASE WHEN $3 THEN now() END, CASE WHEN NOT $3 THEN now() END, $5)
     ON CONFLICT (tenant_id, module_code) DO UPDATE SET
       granted = EXCLUDED.granted,
       granted_by = CASE WHEN $3 THEN EXCLUDED.granted_by ELSE tenant_module_entitlement.granted_by END,
       granted_at = CASE WHEN $3 THEN EXCLUDED.granted_at ELSE tenant_module_entitlement.granted_at END,
       revoked_at = EXCLUDED.revoked_at, note = EXCLUDED.note`,
    [tenant, code, action === 'grant', staff.display_name, note],
  )
  await db.query(
    `INSERT INTO dooldoo.tenant_module_entitlement_history (tenant_id, module_code, action, actor, note)
     VALUES ($1, $2, $3, $4, $5)`, [tenant, code, action, staff.display_name, note],
  )
  await audit(db, staff, action, { tenant, module: code, note })
}

async function grant(db: Queryable, staff: Staff, tenant: string, code: ModuleCode, note: string) {
  if (code === 'payroll') {
    const hr = await db.query(
      `SELECT 1 FROM dooldoo.tenant_module_entitlement WHERE tenant_id = $1 AND module_code = 'hr' AND granted`, [tenant],
    )
    if (!hr.rowCount) throw new HttpError('อนุญาตเงินเดือนไม่ได้ ต้องอนุญาต HR ก่อน', 409)
  }
  await writeEntitlement(db, staff, tenant, code, 'grant', note)
  const approved = await db.query<{ id: string }>(
    `UPDATE dooldoo.module_access_request SET status = 'approved', decided_by = $3, decided_at = now()
     WHERE tenant_id = $1 AND module_code = $2 AND status = 'open' RETURNING id`,
    [tenant, code, staff.display_name],
  )
  for (const request of approved.rows) {
    await audit(db, staff, 'approve', { request: request.id, tenant, module: code, note })
  }
}

export async function changeEntitlement(db: Queryable, staff: Staff, body: Record<string, unknown>) {
  const tenant = uuid(body.companyId, 'บริษัท')
  const code = moduleCode(body.module)
  const note = requiredText(body.note, 'หมายเหตุ', 500)
  if (body.action !== 'grant' && body.action !== 'revoke') throw new HttpError('การเปลี่ยนสิทธิ์ไม่ถูกต้อง')
  await lockCompany(db, tenant)
  if (body.action === 'grant') return grant(db, staff, tenant, code, note)
  if (code === 'hr') {
    const payroll = await db.query(
      `SELECT 1 FROM dooldoo.tenant_module_entitlement WHERE tenant_id = $1 AND module_code = 'payroll' AND granted`, [tenant],
    )
    if (payroll.rowCount) await writeEntitlement(db, staff, tenant, 'payroll', 'revoke', note)
  }
  await writeEntitlement(db, staff, tenant, code, 'revoke', note)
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
  const code = moduleCode(pending.rows[0].module_code)
  if (body.decision === 'approve') return grant(db, staff, tenant, code, note)
  await db.query(
    `UPDATE dooldoo.module_access_request SET status = 'rejected', decided_by = $2, decided_at = now() WHERE id = $1`,
    [request, staff.display_name],
  )
  await audit(db, staff, 'reject', { request, tenant, module: code, note })
}
