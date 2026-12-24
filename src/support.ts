import { randomUUID } from 'node:crypto'
import { audit, hasPermission, type Staff } from './auth.ts'
import { CoreTransportError, notConnectedMessage, safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import type { Queryable } from './db.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { approverLinked, linkedMessage } from './linked.ts'
import { afterLegacyDrain, legacyDrainedAt } from './legacy-drain.ts'

// CON-SUPPORT (CON-1223) คอนโซลผู้ให้บริการ: ขอเข้าช่วยเหลือบริษัท
// - แบบบริษัทอนุญาต (grant): เจ้าหน้าที่ support ขอแล้วได้ลิงก์เข้าทันที Core ตรวจการอนุญาตของบริษัทเอง (≤ 4 ชม.)
// - แบบฉุกเฉิน (break_glass): เจ้าหน้าที่อีกคนที่มี support_approver อนุมัติก่อน (คนละคน ตรวจทั้งที่นี่และที่ Core) แล้วผู้ขอกดเข้า (≤ 2 ชม.)
// Service ไม่เขียนสคีมาบริษัท ทุกการแก้ไขเกิดใน Core ผ่าน route เดิมของ Core (DTC/DVCS) ภายใต้ session ผู้ให้บริการ
// launch code อยู่ในลิงก์ที่คืนให้ browser ของผู้ขอครั้งเดียว ห้ามเก็บลง DB/audit/log

export const supportLimits = { grantMinutes: 240, breakGlassMinutes: 120, pendingMinutes: 30 } as const
type Mode = 'grant' | 'break_glass'
type Scope = 'view' | 'edit'

type RequestRow = {
  id: string, tenant_id: string, tenant_code: string, tenant_name: string, requester_id: string, requester_name: string,
  mode: Mode, scope: Scope, minutes: number, reason: string, status: string, approver_id: string | null, approver_name: string | null,
  decided_at: string | null, core_approval_id: string | null, core_access_id: string | null, core_request_id: string | null,
  created_at: string, updated_at: string, expired?: boolean, decision_reason?: string | null,
  past_start?: boolean, start_by?: string, launch_stale?: boolean, start_enforced?: boolean, claimed_at?: string,
}

function needSupport(staff: Staff) {
  if (!hasPermission(staff, 'support')) throw new HttpError('ต้องมีสิทธิ์เข้าช่วยเหลือบริษัท', 403)
}
function needApprover(staff: Staff) {
  if (!hasPermission(staff, 'support_approver')) throw new HttpError('ต้องมีสิทธิ์อนุมัติการเข้าช่วยเหลือฉุกเฉิน', 403)
}
function needEither(staff: Staff) {
  if (!hasPermission(staff, 'support') && !hasPermission(staff, 'support_approver')) throw new HttpError('ไม่มีสิทธิ์งานเข้าช่วยเหลือบริษัท', 403)
}

export function client(ctx: Context) {
  if (!ctx.core.client) throw new HttpError(notConnectedMessage, 503)
  return ctx.core.client
}

export const safeText = (value: unknown, max = 300) =>
  typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''

// ข้อความจาก Core ส่งต่อเฉพาะข้อความสั้น + รหัสคงที่ สถานะ 403/404/409/429 ส่งต่อตามเดิม อย่างอื่นเป็น 502
function coreFailure(result: CoreResult): never {
  const message = safeText(result.body.error) || 'Core ปฏิเสธคำขอ'
  const code = safeCode(result.body.code)
  const status = [400, 403, 404, 409, 429].includes(result.status) ? result.status : 502
  throw new HttpError(code ? `${message} (${code})` : message, status)
}

export async function viaCore(work: () => Promise<CoreResult>) {
  let result: CoreResult
  try {
    result = await work()
  } catch (err) {
    if (err instanceof HttpError) throw err
    if (err instanceof CoreTransportError) {
      throw new HttpError(err.code === 'TIMEOUT' ? 'Core ตอบช้าเกินกำหนด กรุณาตรวจรายการเข้าช่วยเหลือก่อนลองใหม่' : 'เชื่อมต่อ Core ไม่ได้ กรุณาลองใหม่', 504)
    }
    throw err
  }
  if (result.status >= 400) coreFailure(result)
  return result
}

const uuidText = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOf = (value: unknown) => typeof value === 'string' && uuidText.test(value) ? value.toLowerCase() : null

function reasonOf(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError('กรุณาระบุเหตุผลการเข้าช่วยเหลือ')
  const reason = value.trim()
  if (reason.length > 500 || /[\u0000-\u001f\u007f]/.test(reason)) throw new HttpError('เหตุผลยาวเกิน 500 ตัวอักษรหรือมีอักขระที่ไม่อนุญาต')
  return reason
}

function input(body: Record<string, unknown>) {
  const extra = Object.keys(body).filter((key) => !['tenantId', 'mode', 'scope', 'minutes', 'reason'].includes(key))
  if (extra.length) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
  const tenantId = uuid(body.tenantId, 'บริษัท').toLowerCase()
  const mode = body.mode
  if (mode !== 'grant' && mode !== 'break_glass') throw new HttpError('เลือกวิธีเข้า: ตามที่บริษัทอนุญาต หรือ ฉุกเฉิน')
  const scope = body.scope
  if (scope !== 'view' && scope !== 'edit') throw new HttpError('เลือกขอบเขต: ดูอย่างเดียว หรือ แก้ไขได้')
  const max = mode === 'grant' ? supportLimits.grantMinutes : supportLimits.breakGlassMinutes
  const minutes = body.minutes
  if (!Number.isInteger(minutes) || (minutes as number) < 5 || (minutes as number) > max) throw new HttpError(`ระยะเวลาต้องเป็น 5–${max} นาที`)
  return { tenantId, mode: mode as Mode, scope: scope as Scope, minutes: minutes as number, reason: reasonOf(body.reason) }
}

// ลิงก์เข้า Core: ต้องตั้ง DOOLDOO_CORE_APP_URL (https หรือ http เฉพาะ loopback) ตรวจก่อนขอรหัสจาก Core ไม่ให้รหัสเสียเปล่า
export function coreAppUrl(env: NodeJS.ProcessEnv = process.env) {
  const raw = env.DOOLDOO_CORE_APP_URL?.trim()
  if (!raw) throw new HttpError('ยังไม่ได้ตั้งค่า DOOLDOO_CORE_APP_URL (ที่อยู่หน้าจอ Core)', 503)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new HttpError('DOOLDOO_CORE_APP_URL ไม่ถูกต้อง', 503)
  }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (url.username || url.password || url.search || url.hash || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new HttpError('DOOLDOO_CORE_APP_URL ต้องเป็น https (หรือ http บนเครื่องตัวเอง) ไม่มี query/hash', 503)
  }
  return url
}

function launchUrl(base: URL, code: unknown, tenantCode: unknown) {
  if (typeof code !== 'string' || !/^[0-9a-f]{64}$/.test(code) || typeof tenantCode !== 'string' || !/^[\w-]{1,32}$/.test(tenantCode)) {
    throw new HttpError('คำตอบจาก Core ไม่ถูกต้อง', 502)
  }
  const url = new URL(base)
  url.hash = new URLSearchParams({ support: code, company: tenantCode }).toString()
  return url.toString()
}

async function supportAudit(db: Queryable, staff: Staff, action: string, detail: Record<string, unknown>) {
  await audit(db, staff, action, detail)
}

// FIX3-1224-B (B-6 รอบ 3) หมดเวลาเฉพาะคำขอ pending · คำขอ approving (อาจบันทึกที่ Core แล้ว) ไม่แสดงเป็นหมดเวลา
// ผู้อนุมัติคนเดิมตรวจผลได้เสมอ (canCheck) พ้นเส้นตายแล้วเป็นการตรวจผลอย่างเดียว ไม่เริ่มอนุมัติใหม่
function requestView(row: RequestRow, staff: Staff) {
  const expired = row.status === 'pending' && row.expired === true
  return {
    id: row.id, tenantId: row.tenant_id, tenantCode: row.tenant_code, tenantName: row.tenant_name,
    requesterId: row.requester_id, requesterName: row.requester_name, mode: row.mode, scope: row.scope, minutes: row.minutes,
    reason: row.reason, status: expired ? 'expired' : row.status, approverName: row.approver_name, decidedAt: row.decided_at,
    decisionReason: row.decision_reason ?? null,
    accessId: row.core_access_id, coreRequestId: row.core_request_id, createdAt: row.created_at,
    mine: row.requester_id === staff.id,
    canCheck: row.status === 'approving' && row.approver_id === staff.id,
    // FIX4-1224-B (R4-04) ค้าง launching เกินเวลากู้ = ผู้ขอกดตรวจสถานะได้ (Service ถามผลจาก Core ตามรหัสคำขอ)
    canRecover: row.status === 'launching' && row.launch_stale === true && row.requester_id === staff.id,
  }
}

// FIX4-1224-B (R4-04) launching ค้างนานกว่านี้ = ถือว่าคำขอ launch รอบนั้นจบแล้ว (รหัสเข้าอายุ 60 วินาที) กู้สถานะจากผลที่ Core ได้
export const LAUNCH_RECOVER_SECONDS = 120

// expired = คำขอ pending พ้นเส้นตายเริ่มอนุมัติ · past_start = พ้นเส้นตายแล้ว (ใช้กับ approving: ตรวจผลอย่างเดียว)
// start_by = เส้นตายเป็นข้อความ ISO ความละเอียดไมโครวินาที (ส่งให้ Core เทียบกับนาฬิกาฐานเดียวกัน)
const requestSelect = `SELECT *, (status = 'pending' AND created_at <= now() - make_interval(mins => ${supportLimits.pendingMinutes})) AS expired,
    created_at <= now() - make_interval(mins => ${supportLimits.pendingMinutes}) AS past_start,
    to_char((created_at + make_interval(mins => ${supportLimits.pendingMinutes})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS start_by,
    (status = 'launching' AND updated_at <= now() - make_interval(secs => ${LAUNCH_RECOVER_SECONDS})) AS launch_stale,
    updated_at::text AS claimed_at
  FROM dooldoo_service.support_request`

async function requestOf(db: Queryable, id: string, lock = false) {
  const { rows } = await db.query<RequestRow>(`${requestSelect} WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [uuid(id, 'คำขอเข้าช่วยเหลือ').toLowerCase()])
  if (!rows[0]) throw new HttpError('ไม่พบคำขอเข้าช่วยเหลือ', 404)
  return rows[0]
}

async function tenantFromCore(ctx: Context, tenantId: string) {
  const result = await viaCore(() => client(ctx).supportTenant({ sessionToken: ctx.token }, tenantId))
  const tenant = result.body.tenant as Record<string, unknown> | undefined
  const grant = result.body.grant as Record<string, unknown> | null | undefined
  const id = idOf(tenant?.tenantId)
  if (!id || id !== tenantId) throw new HttpError('คำตอบจาก Core ไม่ถูกต้อง', 502)
  return {
    tenantId: id, tenantCode: safeText(tenant?.tenantCode, 32), companyName: safeText(tenant?.companyName, 200),
    grant: grant && (grant.scope === 'view' || grant.scope === 'edit')
      ? { scope: grant.scope as Scope, expiresAt: safeText(grant.expiresAt, 40) } : null,
  }
}

// ขอรหัสเข้าจาก Core แล้วสร้างลิงก์ คืนให้ browser ครั้งเดียว (รหัสหมดอายุ 60 วินาที ใช้ได้ครั้งเดียว)
async function launch(ctx: Context, row: RequestRow) {
  const base = coreAppUrl()
  const body: Record<string, unknown> = {
    tenantId: row.tenant_id, mode: row.mode, scope: row.scope, minutes: row.minutes, reason: row.reason, serviceRequestId: row.id,
  }
  if (row.mode === 'break_glass') body.approvalId = row.core_approval_id
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).supportLaunch({ sessionToken: ctx.token }, body))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    // FIX5-1224-B (R5-02) Core ตอบปฏิเสธจริง (4xx: Core ไม่ได้ออกรหัส) หรือยังไม่ได้ส่ง (503 ยังไม่เชื่อม Core) เท่านั้นที่ปิด/คืนสถานะได้ทันที
    //   คำตอบหาย/timeout/Core ขัดข้อง (504/502) = Core อาจออกรหัสและใช้การอนุมัติแล้ว: คง launching ให้ผู้ขอกู้สถานะหลังรหัสหมดอายุ
    //   (recoverLaunching ค้นการเข้าตามรหัสคำขอ ยุติที่ออกแล้ว แล้วปิดหรือคืนอนุมัติพร้อม audit)
    if (!(status === 503 || (status >= 400 && status < 500))) {
      await supportAudit(ctx.db, ctx.staff, 'support.launch_unknown', { request: row.id, tenantId: row.tenant_id, mode: row.mode, status })
      throw new HttpError(`ยังไม่ทราบผลการเปิดการเข้าช่วยเหลือจาก Core ระบบไม่ส่งลิงก์ซ้ำ รอ ${LAUNCH_RECOVER_SECONDS / 60} นาทีแล้วกด “ตรวจสถานะการเข้า” ระบบจะยุติการเข้าที่ค้าง (ถ้ามี) ก่อน`, 504)
    }
    // คำขอที่ Core ปฏิเสธถาวร (ไม่มีการอนุญาต/อนุมัติหมดอายุ) ปิดเป็น failed ส่วนกรณีอื่นคืนสถานะเดิมให้ลองใหม่ได้
    const final = status === 403 || status === 404 || status === 409
    // FIX3-1224-B (คิว + audit) สถานะกับ audit ในธุรกรรมเดียว เขียน audit เฉพาะเมื่อเปลี่ยนแถวได้
    await ctx.db.transaction(async (tx) => {
      const moved = await tx.query(`UPDATE dooldoo_service.support_request SET status = $2, updated_at = now() WHERE id = $1 AND status = 'launching'`,
        [row.id, final || row.mode === 'grant' ? 'failed' : 'approved'])
      if (moved.rowCount) {
        await supportAudit(tx, ctx.staff, 'support.launch_failed', { request: row.id, tenantId: row.tenant_id, mode: row.mode, status })
      }
    })
    throw err
  }
  const accessId = idOf(result.body.accessId)
  const requestId = safeRequestId(result.body.requestId) ?? null
  const url = launchUrl(base, result.body.launchCode, result.body.tenantCode)
  // SVC-FIX (SVC-SEC M2) บริษัทที่ถูกระงับ Core บังคับขอบเขตดูอย่างเดียว: บันทึก/คืนขอบเขตที่ Core ให้จริง
  const scope = result.body.scope === 'view' || result.body.scope === 'edit' ? result.body.scope : row.scope
  const tenantSuspended = result.body.tenantSuspended === true
  // FIX3-1224-B (คิว + audit) สถานะกับ audit ในธุรกรรมเดียว
  // FIX4-1224-B (R4-04) บันทึกไม่สำเร็จ (เช่น audit ล้ม) = ไม่ส่งลิงก์ให้ผู้ใช้ จึงยุติการเข้าที่ Core ออกให้ทันที (รหัสใช้ไม่ได้อีก)
  //   แถวยังเป็น launching ผู้ขอกู้สถานะได้ภายหลังด้วย recoverLaunching (ถามผลจาก Core ตามรหัสคำขอ แล้วบันทึกสถานะ + audit พร้อมกัน)
  // FIX5-1224-B (R5-01) แถวไม่ใช่รอบ launching นี้แล้ว (ถูกกู้/เปลี่ยนสถานะระหว่างรอ Core) = ไม่คืนลิงก์ ยุติการเข้าที่เพิ่งออกแล้วตอบ 409
  let recorded = false
  try {
    recorded = await ctx.db.transaction(async (tx) => {
      const moved = await tx.query(`UPDATE dooldoo_service.support_request SET status = 'launched', core_access_id = $2, core_request_id = $3, updated_at = now()
        WHERE id = $1 AND status = 'launching' AND updated_at = $4::timestamptz`, [row.id, accessId, requestId, row.claimed_at])
      if (!moved.rowCount) return false
      await supportAudit(tx, ctx.staff, 'support.enter', {
        request: row.id, tenantId: row.tenant_id, tenantCode: row.tenant_code, mode: row.mode, scope, minutes: row.minutes,
        accessId, requestId, ...(tenantSuspended ? { tenantSuspended, requestedScope: row.scope } : {}),
      })
      return true
    })
  } catch (err) {
    if (accessId) await viaCore(() => client(ctx).supportEnd({ sessionToken: ctx.token }, accessId)).catch(() => undefined)
    throw err
  }
  if (!recorded) {
    const ended = accessId ? await viaCore(() => client(ctx).supportEnd({ sessionToken: ctx.token }, accessId)).then(() => true, () => false) : false
    await supportAudit(ctx.db, ctx.staff, 'support.launch_failed', {
      request: row.id, tenantId: row.tenant_id, mode: row.mode, code: 'STATE_CHANGED', accessId, accessEnded: ended,
    }).catch(() => undefined)
    throw new HttpError('คำขอนี้ถูกเปลี่ยนสถานะระหว่างเปิดการเข้า ระบบไม่ส่งลิงก์และยุติการเข้าที่เพิ่งออกแล้ว กรุณาโหลดใหม่', 409)
  }
  return { request: row.id, accessId, endsAt: safeText(result.body.endsAt, 40), launchUrl: url, requestId, scope, tenantSuspended }
}

async function createRequest(ctx: Context, body: Record<string, unknown>) {
  needSupport(ctx.staff)
  const data = input(body)
  if (data.mode === 'grant') coreAppUrl()
  const tenant = await tenantFromCore(ctx, data.tenantId)
  if (data.mode === 'grant' && !tenant.grant) throw new HttpError('บริษัทนี้ยังไม่อนุญาตให้ผู้ให้บริการเข้าช่วยเหลือ ใช้แบบฉุกเฉินซึ่งต้องมีผู้อนุมัติ', 403)
  if (data.mode === 'grant' && tenant.grant?.scope === 'view' && data.scope === 'edit') throw new HttpError('บริษัทอนุญาตเฉพาะดูอย่างเดียว', 403)
  // FIX3-1224-B (คิว + audit) สร้างคำขอกับ audit ในธุรกรรมเดียว (audit ล้ม = ไม่มีคำขอค้าง) แล้วค่อยเรียก Core หลัง commit
  const row = await ctx.db.transaction(async (tx) => {
    const { rows: [created] } = await tx.query<RequestRow>(`INSERT INTO dooldoo_service.support_request
        (tenant_id, tenant_code, tenant_name, requester_id, requester_name, mode, scope, minutes, reason, status)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *, false AS expired, updated_at::text AS claimed_at`,
    [tenant.tenantId, tenant.tenantCode, tenant.companyName, ctx.staff.id, ctx.staff.display_name, data.mode, data.scope, data.minutes, data.reason,
      data.mode === 'grant' ? 'launching' : 'pending'])
    await supportAudit(tx, ctx.staff, 'support.request', {
      request: created.id, tenantId: created.tenant_id, tenantCode: created.tenant_code, mode: created.mode, scope: created.scope, minutes: created.minutes,
    })
    return created
  })
  if (data.mode === 'grant') return launch(ctx, row)
  return { request: requestView(row, ctx.staff) }
}

// FIX-1224-B (B-6) จองคำขอก่อนเรียก Core: pending → approving (เงื่อนไขเดียว คนเดียวได้) แล้วค่อยเรียก Core
// Core คืนผลเดิมเมื่อส่งซ้ำด้วยคำขอ/ข้อมูลเดิม จึงลองซ้ำได้: ผู้อนุมัติคนเดิมกดซ้ำคำขอที่ค้าง approving ได้ (คนอื่นไม่ได้)
// FIX2-1224-B (B-6 รอบ 2) คืนเป็น pending ได้เฉพาะเมื่อยืนยันได้ว่าคำขอนี้ยังไม่ถูกบันทึกที่ Core:
//   - ทุกรอบที่จองตั้ง core_maybe_sent = true และ approve_attempt = รหัสรอบใหม่ (CTE อ่านค่าเดิมใต้ล็อกแถว)
//   - Core ปฏิเสธแน่นอน (400/403/404/429) หรือยังไม่ได้ส่ง (503 ยังไม่เชื่อม Core) และไม่เคยมีรอบก่อนหน้าที่อาจถึง Core
//     และไม่มีรอบใหม่แทรก (approve_attempt ยังเป็นรอบนี้) = คืน pending · กรณีอื่นคง approving (ไม่ทราบผล) ให้ผู้อนุมัติคนเดิมกดซ้ำ
//     (Core replay ตามรหัสคำขอ) · ผลสำเร็จของรอบใดก็ได้ปิดเป็น approved (approvalId ผูกกับรหัสคำขอ)
//   - สถานะคิวกับ audit ของ Service บันทึกในธุรกรรมเดียวกันทุกทาง
// FIX3-1224-B (B-6 รอบ 3) ทุกคำขอไป Core ส่ง startBy · พ้นเส้นตายแล้วคำขอ approving ตรวจผลด้วย checkApproval (resultOnly) จนได้ผลสุดท้าย
async function approve(ctx: Context, id: string) {
  needApprover(ctx.staff)
  const row = await requestOf(ctx.db, id)
  if (row.requester_id === ctx.staff.id) throw new HttpError('ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', 403)
  const retry = row.status === 'approving' && row.approver_id === ctx.staff.id
  // FIX3-1224-B (B-6 รอบ 3) พ้นเส้นตายเริ่มอนุมัติแล้ว: ผู้อนุมัติคนเดิมตรวจผลของรหัสคำขอเดิมได้ (ไม่เริ่มอนุมัติใหม่)
  if (row.mode === 'break_glass' && retry && row.past_start) return checkApproval(ctx, row)
  if (row.mode !== 'break_glass' || !(row.status === 'pending' || retry) || row.expired) throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว', 409)
  // FIX-1224-B (B-3) บัญชีที่ผู้ขอเพิ่งสร้าง/รีเซ็ต/ให้สิทธิ์อนุมัติ อนุมัติให้ผู้ขอไม่ได้ (Core ตรวจซ้ำ)
  if (await approverLinked(ctx.db, row.requester_id, ctx.staff.id, 'support_approver')) {
    await supportAudit(ctx.db, ctx.staff, 'support.approve_denied', { request: row.id, tenantId: row.tenant_id, requester: row.requester_id, code: 'APPROVER_LINKED' })
    throw new HttpError(linkedMessage, 403)
  }
  const attempt = randomUUID()
  // FIX4-1224-B (R4-03) start_enforced คงเป็นจริงเฉพาะเมื่อทุกรอบที่อาจถึง Core ส่ง startBy: รอบแรก (ไม่เคยส่ง) = true
  //   เคยส่งแล้ว = คงค่าเดิม (รอบจาก Service รุ่นก่อนที่ไม่ส่ง startBy ทำให้ค่าเป็น false ตลอด)
  const { rows: [claim] } = await ctx.db.query<{ was_sent: boolean }>(`WITH prev AS (
      SELECT id, core_maybe_sent, start_enforced FROM dooldoo_service.support_request WHERE id = $1 FOR UPDATE)
    UPDATE dooldoo_service.support_request r
      SET status = 'approving', approver_id = $2, approver_name = $3, approve_attempt = $4, core_maybe_sent = true,
        start_enforced = CASE WHEN prev.core_maybe_sent THEN prev.start_enforced ELSE true END, updated_at = now()
    FROM prev WHERE r.id = prev.id AND r.mode = 'break_glass' AND (r.status = 'pending' OR (r.status = 'approving' AND r.approver_id = $2))
      AND r.created_at > now() - make_interval(mins => ${supportLimits.pendingMinutes})
    RETURNING prev.core_maybe_sent AS was_sent`, [row.id, ctx.staff.id, ctx.staff.display_name, attempt])
  if (!claim) throw new HttpError('คำขอนี้อนุมัติไม่ได้แล้ว กรุณาโหลดใหม่', 409)
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).supportApprove({ sessionToken: ctx.token }, approvalBody(row)))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0
    const code = codeOfError(err)
    // รอบนี้ไม่ถูกบันทึกที่ Core แน่นอน: ยังไม่ได้ส่ง (503) Core ปฏิเสธก่อนบันทึก (400/403/404/429) หรือพ้นเส้นตายที่ Core (409 APPROVAL_WINDOW_CLOSED)
    const definite = status === 503 || status === 429 || status === 400 || status === 403 || status === 404
      || (status === 409 && code === 'APPROVAL_WINDOW_CLOSED')
    const outcome = await ctx.db.transaction(async (tx) => {
      if (definite && !claim.was_sent) {
        const released = await tx.query(`UPDATE dooldoo_service.support_request
            SET status = 'pending', approver_id = NULL, approver_name = NULL, approve_attempt = NULL, core_maybe_sent = false, updated_at = now()
          WHERE id = $1 AND status = 'approving' AND approver_id = $2 AND approve_attempt = $3`, [row.id, ctx.staff.id, attempt])
        if (released.rowCount) {
          await supportAudit(tx, ctx.staff, 'support.approve_failed', { request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code })
          return 'released' as const
        }
      } else if (status === 409 && !definite) {
        // Core มีการอนุมัติของรหัสคำขอนี้ด้วยข้อมูลอื่น (ผู้อนุมัติอื่น/ข้อมูลต่าง) คำขอนี้ไปต่อไม่ได้ ต้องขอใหม่
        const closed = await tx.query(`UPDATE dooldoo_service.support_request SET status = 'failed', decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving' AND approver_id = $2`, [row.id, ctx.staff.id])
        if (closed.rowCount) {
          await supportAudit(tx, ctx.staff, 'support.approve_failed', { request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code })
          return 'failed' as const
        }
      }
      // ไม่ทราบผล (คำตอบหาย/Core ขัดข้อง) หรือปฏิเสธรอบนี้แต่รอบก่อนอาจถึง Core แล้ว: คง approving
      await supportAudit(tx, ctx.staff, 'support.approve_unknown', {
        request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code, earlierAttempt: claim.was_sent,
      })
      return 'unknown' as const
    })
    if (outcome === 'unknown') {
      throw new HttpError(definite
        ? 'การอนุมัติครั้งก่อนอาจบันทึกที่ Core แล้ว ระบบจึงยังไม่คืนคำขอ กดตรวจผลอีกครั้งภายหลัง (ระบบไม่อนุมัติซ้ำ)'
        : 'ยังไม่ทราบผลการอนุมัติจาก Core กดตรวจผลอีกครั้ง (ระบบไม่อนุมัติซ้ำ)', definite ? status : 504)
    }
    throw err
  }
  return finishApproval(ctx, row, result, {})
}

const codeOfError = (err: unknown) => err instanceof HttpError ? safeCode(/\(([A-Z0-9_]+)\)$/.exec(err.message)?.[1]) ?? null : null
// FIX3-1224-B (B-6 รอบ 3) ส่ง startBy (เส้นตายเริ่มอนุมัติ) ทุกครั้ง Core จึงไม่สร้างการอนุมัติใหม่หลังเส้นตาย แม้คำขอไปถึงช้า
const approvalBody = (row: RequestRow, extra: Record<string, unknown> = {}) => ({
  serviceRequestId: row.id, requesterStaffId: row.requester_id, tenantId: row.tenant_id, scope: row.scope, minutes: row.minutes, reason: row.reason,
  startBy: row.start_by, ...extra,
})

// ผลอนุมัติจาก Core (ทางตรงหรือการตรวจผล) → approved พร้อม audit ในธุรกรรมเดียว ตอบจากสถานะที่ commit แล้ว
async function finishApproval(ctx: Context, row: RequestRow, result: CoreResult, extra: Record<string, unknown>) {
  const approvalId = idOf(result.body.approvalId)
  const requestId = safeRequestId(result.body.requestId) ?? null
  // FIX-1224-B (B-7 รูปเดียวกัน) ผลต้องผูกกับคำขอนี้
  if (!approvalId || idOf(result.body.serviceRequestId) !== row.id) {
    await supportAudit(ctx.db, ctx.staff, 'support.approve_unknown', { request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status: 502, code: 'BAD_RESPONSE' })
    throw new HttpError('คำตอบจาก Core ไม่ตรงกับคำขอ กดตรวจผลอีกครั้ง', 502)
  }
  const done = await ctx.db.transaction(async (tx) => {
    const updated = await tx.query(`UPDATE dooldoo_service.support_request
        SET status = 'approved', decided_at = now(), core_approval_id = $3, core_request_id = $4, updated_at = now()
      WHERE id = $1 AND status = 'approving' AND approver_id = $2`, [row.id, ctx.staff.id, approvalId, requestId])
    if (!updated.rowCount) return false
    await supportAudit(tx, ctx.staff, 'support.approve', {
      request: row.id, tenantId: row.tenant_id, requester: row.requester_id, scope: row.scope, minutes: row.minutes, approvalId, requestId,
      ...(result.body.replay === true ? { replay: true } : {}), ...extra,
    })
    return true
  })
  const now = await requestOf(ctx.db, row.id)
  if (!done && !(now.status === 'approved' && now.core_approval_id === approvalId)) {
    throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างอนุมัติ กรุณาโหลดใหม่', 409)
  }
  return { request: requestView(now, ctx.staff) }
}

// FIX3-1224-B (B-6 รอบ 3) ตรวจผลหลังพ้นเส้นตาย: Core ตอบจากรหัสคำขอเดิมใต้ล็อกของคำขอ ไม่สร้างการอนุมัติใหม่
//   พบ = approved (เลขอ้างอิงของการอนุมัติครั้งแรก) · ไม่พบ (404 APPROVAL_NOT_FOUND = ผลสุดท้าย) = failed
//   อย่างอื่น = ยังไม่ทราบผล คง approving · สถานะกับ audit อยู่ในธุรกรรมเดียวทุกทาง
// FIX4-1224-B (R4-03) ไม่พบเป็นผลสุดท้ายเฉพาะเมื่อทุกรอบที่อาจถึง Core ส่ง startBy (start_enforced) หรือตรวจหลังขั้นระบายงานรุ่นเดิม
//   (รอบจาก Service รุ่นก่อนไม่มีเส้นตาย Core อาจบันทึกภายหลัง) ยืนยันไม่ได้ = คง approving ให้ตรวจซ้ำภายหลัง
async function checkApproval(ctx: Context, row: RequestRow) {
  // เวลาของฐาน (นาฬิกาเดียวกับ Core) ก่อนส่งคำขอตรวจ: Core ตรวจหลังจากนี้เสมอ
  const { rows: [drain] } = await ctx.db.query<{ drained: boolean }>(`SELECT ${afterLegacyDrain('now()', '$1')} AS drained`, [legacyDrainedAt()])
  const finalNotFound = row.start_enforced === true || drain.drained === true
  let result: CoreResult
  try {
    result = await viaCore(() => client(ctx).supportApprove({ sessionToken: ctx.token }, approvalBody(row, { resultOnly: true })))
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 0
    const code = codeOfError(err)
    if (status === 404 && code === 'APPROVAL_NOT_FOUND' && !finalNotFound) {
      await supportAudit(ctx.db, ctx.staff, 'support.approve_unknown', {
        request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code: 'LEGACY_UNCONFIRMED', checked: true,
      })
      throw new HttpError('คำขอนี้เริ่มอนุมัติจากระบบรุ่นก่อน ยังยืนยันไม่ได้ว่า Core จะไม่บันทึกการอนุมัติภายหลัง ระบบคงสถานะไว้ กรุณาตรวจผลอีกครั้งภายหลัง', 409)
    }
    if (status === 404 && code === 'APPROVAL_NOT_FOUND') {
      const closed = await ctx.db.transaction(async (tx) => {
        const done = await tx.query(`UPDATE dooldoo_service.support_request SET status = 'failed', decided_at = now(), updated_at = now()
          WHERE id = $1 AND status = 'approving' AND approver_id = $2`, [row.id, ctx.staff.id])
        if (!done.rowCount) return false
        await supportAudit(tx, ctx.staff, 'support.approve_failed', {
          request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code: 'NOT_APPROVED', checked: true,
        })
        return true
      })
      throw new HttpError(closed ? 'Core ไม่ได้บันทึกการอนุมัตินี้และพ้นเวลาอนุมัติแล้ว คำขอนี้ปิดเป็นไม่สำเร็จ ต้องขอใหม่'
        : 'คำขอถูกเปลี่ยนสถานะระหว่างตรวจผล กรุณาโหลดใหม่', 409)
    }
    await supportAudit(ctx.db, ctx.staff, 'support.approve_unknown', {
      request: row.id, tenantId: row.tenant_id, requester: row.requester_id, status, code, checked: true,
    })
    throw new HttpError('ยังตรวจผลการอนุมัติจาก Core ไม่ได้ กรุณาลองอีกครั้งภายหลัง', status >= 400 && status < 500 ? 409 : 504)
  }
  return finishApproval(ctx, row, result, { checked: true })
}

// SVC-REDESIGN ปฏิเสธต้องมีเหตุผล (กล่องรออนุมัติ) เก็บใน decision_reason และ audit
async function reject(ctx: Context, id: string, body: Record<string, unknown>) {
  needApprover(ctx.staff)
  if (Object.keys(body).some((key) => key !== 'reason')) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
  if (typeof body.reason !== 'string' || !body.reason.trim()) throw new HttpError('กรุณาระบุเหตุผลที่ปฏิเสธ')
  const reason = reasonOf(body.reason)
  const row = await requestOf(ctx.db, id)
  if (row.requester_id === ctx.staff.id) throw new HttpError('ผู้ขอและผู้อนุมัติต้องเป็นคนละคน', 403)
  // FIX3-1224-B (คิว + audit) เปลี่ยนสถานะกับ audit ในธุรกรรมเดียว เขียน audit เฉพาะเมื่อเปลี่ยนแถวได้
  const changed = await ctx.db.transaction(async (tx) => {
    const updated = await tx.query(`UPDATE dooldoo_service.support_request
        SET status = 'rejected', approver_id = $2, approver_name = $3, decided_at = now(), updated_at = now(), decision_reason = $4
      WHERE id = $1 AND status = 'pending'`, [row.id, ctx.staff.id, ctx.staff.display_name, reason])
    if (!updated.rowCount) return false
    await supportAudit(tx, ctx.staff, 'support.reject', { request: row.id, tenantId: row.tenant_id, requester: row.requester_id, reason })
    return true
  })
  if (!changed) throw new HttpError('คำขอนี้ปฏิเสธไม่ได้แล้ว', 409)
  return { request: requestView(await requestOf(ctx.db, row.id), ctx.staff) }
}

async function cancel(ctx: Context, id: string) {
  const row = await requestOf(ctx.db, id)
  if (row.requester_id !== ctx.staff.id) throw new HttpError('ไม่พบคำขอเข้าช่วยเหลือ', 404)
  // FIX3-1224-B (คิว + audit) เปลี่ยนสถานะกับ audit ในธุรกรรมเดียว เขียน audit เฉพาะเมื่อเปลี่ยนแถวได้
  const changed = await ctx.db.transaction(async (tx) => {
    const updated = await tx.query(`UPDATE dooldoo_service.support_request SET status = 'cancelled', updated_at = now()
      WHERE id = $1 AND status IN ('pending', 'approved')`, [row.id])
    if (!updated.rowCount) return false
    await supportAudit(tx, ctx.staff, 'support.cancel', { request: row.id, tenantId: row.tenant_id })
    return true
  })
  if (!changed) throw new HttpError('คำขอนี้ยกเลิกไม่ได้แล้ว', 409)
  return { ok: true }
}

// FIX4-1224-B (R4-04) กู้คำขอที่ค้าง launching (Service บันทึกผล launch ไม่สำเร็จ/ล่มกลางทาง) จากผลที่ Core ผูกกับรหัสคำขอ
//   Core มีการเข้าของคำขอนี้ = ลิงก์ไม่เคยถึงผู้ใช้ (ส่งได้ครั้งเดียว): ยุติทุกรายการที่ยังไม่ยุติก่อน แล้วปิดคำขอเป็น failed
//     (break-glass: การอนุมัติถูกใช้ไปแล้วที่ Core ต้องขอใหม่ · grant: สร้างคำขอใหม่ได้) · ยุติไม่สำเร็จ = คง launching ลองใหม่ได้
//   Core ไม่มีการเข้า = Core ไม่ได้ออกรหัส: break-glass คืนเป็น approved (การอนุมัติยังไม่ถูกใช้ Core บังคับใช้ครั้งเดียวเอง) · grant = failed
//   สถานะกับ audit อยู่ในธุรกรรมเดียว (audit ล้ม = คง launching กู้ใหม่ได้ ผลที่ Core ไม่เปลี่ยน)
// FIX6-1224-B (R6-01) จองสิทธิ์กู้ก่อนเรียก Core: เขียน updated_at ใหม่แบบ compare-and-set กับรอบที่ค้างอยู่ (คำขอที่จองไม่ได้ = 409 ไม่ค้น/ไม่ยุติ)
//   การกู้อีกคำขอ (หรือการจองรอบใหม่หลังกู้) จึงไม่ถูกยุติ access ของรอบที่เพิ่งได้ลิงก์ · ล้มกลางทาง = คืนค่าเดิม ให้กู้ใหม่ได้ทันที
//   ยุติ access แล้วแต่ CAS ปลายทางไม่ผ่าน = บันทึก audit การยุติฝั่ง Service ด้วย
async function recoverLaunching(ctx: Context, row: RequestRow): Promise<'approved' | 'failed'> {
  const { rows: [reserved] } = await ctx.db.query<{ at: string }>(`UPDATE dooldoo_service.support_request SET updated_at = now()
    WHERE id = $1 AND status = 'launching' AND updated_at = $2::timestamptz
      AND updated_at <= now() - make_interval(secs => ${LAUNCH_RECOVER_SECONDS})
    RETURNING updated_at::text AS at`, [row.id, row.claimed_at])
  if (!reserved) throw new HttpError('กำลังตรวจหรือเปิดการเข้าของคำขอนี้อยู่ รอสักครู่แล้วโหลดใหม่', 409)
  let ended = 0
  let mine: Record<string, unknown>[] = []
  try {
    const listed = await viaCore(() => client(ctx).supportAccesses({ sessionToken: ctx.token }, row.id))
    const items = Array.isArray(listed.body.items) ? listed.body.items as Record<string, unknown>[] : null
    if (!items) throw new HttpError('คำตอบจาก Core ไม่ถูกต้อง', 502)
    mine = items.filter((item) => idOf(item.serviceRequestId) === row.id && idOf(item.accessId))
    for (const item of mine) {
      if (item.state === 'ended') continue
      await viaCore(() => client(ctx).supportEnd({ sessionToken: ctx.token }, idOf(item.accessId)!))
      ended++
    }
    const next = mine.length || row.mode === 'grant' ? 'failed' : 'approved'
    const changed = await ctx.db.transaction(async (tx) => {
      // FIX5-1224-B (R5-01) compare-and-set กับค่าที่จองไว้ (แถวยังเป็นรอบที่การกู้นี้ถืออยู่)
      const updated = await tx.query(`UPDATE dooldoo_service.support_request SET status = $2, core_access_id = COALESCE($3, core_access_id), updated_at = now()
        WHERE id = $1 AND status = 'launching' AND updated_at = $4::timestamptz`, [row.id, next, mine[0] ? idOf(mine[0].accessId) : null, reserved.at])
      if (!updated.rowCount) return false
      await supportAudit(tx, ctx.staff, 'support.launch_failed', {
        request: row.id, tenantId: row.tenant_id, mode: row.mode, recovered: true,
        code: mine.length ? 'LINK_NOT_DELIVERED' : 'NOT_STARTED', accessesEnded: ended,
        ...(mine.length ? { accessId: idOf(mine[0].accessId) } : {}),
      })
      return true
    })
    if (!changed) {
      if (ended) {
        await supportAudit(ctx.db, ctx.staff, 'support.launch_failed', {
          request: row.id, tenantId: row.tenant_id, mode: row.mode, recovered: true, code: 'STATE_CHANGED', accessesEnded: ended,
          accessId: idOf(mine[0].accessId),
        }).catch(() => undefined)
      }
      throw new HttpError('คำขอถูกเปลี่ยนสถานะระหว่างตรวจ กรุณาโหลดใหม่', 409)
    }
    return next
  } catch (err) {
    // ล้มกลางทาง (Core ตอบไม่ได้/ยุติไม่ได้/บันทึกไม่ได้): คืนการจอง ให้กู้ใหม่ได้ทันที (ไม่ต้องรออีก 2 นาที)
    await ctx.db.query(`UPDATE dooldoo_service.support_request SET updated_at = $3::timestamptz
      WHERE id = $1 AND status = 'launching' AND updated_at = $2::timestamptz`, [row.id, reserved.at, row.claimed_at]).catch(() => undefined)
    throw err
  }
}

async function launchApproved(ctx: Context, id: string) {
  needSupport(ctx.staff)
  const row = await requestOf(ctx.db, id)
  if (row.requester_id !== ctx.staff.id) throw new HttpError('ไม่พบคำขอเข้าช่วยเหลือ', 404)
  coreAppUrl()
  if (row.status === 'launching') {
    if (!row.launch_stale) throw new HttpError('กำลังเปิดการเข้าช่วยเหลือของคำขอนี้ รอสักครู่แล้วลองอีกครั้ง', 409)
    if (await recoverLaunching(ctx, row) === 'failed') {
      throw new HttpError('ลิงก์เข้าของคำขอนี้ไม่ได้ส่งถึงผู้ขอ ระบบยุติการเข้าที่ค้างไว้ (ถ้ามี) และปิดคำขอแล้ว กรุณาสร้างคำขอใหม่', 409)
    }
  }
  const { rows: [claimed] } = await ctx.db.query<RequestRow>(`UPDATE dooldoo_service.support_request SET status = 'launching', updated_at = now()
    WHERE id = $1 AND status = 'approved' AND mode = 'break_glass' RETURNING *, updated_at::text AS claimed_at`, [row.id])
  if (!claimed) throw new HttpError('คำขอนี้ยังไม่ได้รับอนุมัติหรือใช้ไปแล้ว', 409)
  return launch(ctx, claimed)
}

// FIX-1224-B (B-8) เรียกหลังเจ้าของรีเซ็ตรหัสผ่าน/ปิดบัญชี commit แล้ว: Core ยุติการเข้าช่วยเหลือที่เปิดอยู่ทั้งหมดของคนนั้น
// best-effort (ไม่ทำให้การรีเซ็ต/ปิดบัญชีล้ม) ถ้าไม่สำเร็จ Core ยังยุติเองที่คำขอถัดไปเพราะ session ต้นทางถูกลบแล้ว
export async function endStaffSupport(ctx: Context, staffId: string, reason: 'password_reset' | 'staff_disabled') {
  if (!ctx.core.client) return
  try {
    const result = await viaCore(() => client(ctx).supportStaffEnd({ sessionToken: ctx.token }, staffId, reason))
    await supportAudit(ctx.db, ctx.staff, 'support.staff_end', {
      staff: staffId, reason, ended: num(result.body.ended), requestId: safeRequestId(result.body.requestId) ?? null,
    })
  } catch (err) {
    await supportAudit(ctx.db, ctx.staff, 'support.staff_end_failed', { staff: staffId, reason, status: err instanceof HttpError ? err.status : 0 })
      .catch(() => undefined)
  }
}
const num = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0

async function endAccess(ctx: Context, accessId: string) {
  needEither(ctx.staff)
  const result = await viaCore(() => client(ctx).supportEnd({ sessionToken: ctx.token }, uuid(accessId, 'การเข้าช่วยเหลือ')))
  const requestId = safeRequestId(result.body.requestId) ?? null
  await supportAudit(ctx.db, ctx.staff, 'support.exit', {
    accessId: idOf(result.body.accessId), ended: result.body.ended === true, endReason: safeCode(String(result.body.endReason ?? '').toUpperCase()) ?? null, requestId,
  })
  return { ended: result.body.ended === true, endReason: safeText(result.body.endReason, 40) || null, requestId }
}

async function accesses(ctx: Context) {
  needEither(ctx.staff)
  const result = await viaCore(() => client(ctx).supportAccesses({ sessionToken: ctx.token }))
  const items = Array.isArray(result.body.items) ? result.body.items as Record<string, unknown>[] : []
  return {
    items: items.map((item) => ({
      accessId: idOf(item.accessId), tenantId: idOf(item.tenantId), tenantCode: safeText(item.tenantCode, 32),
      staffId: idOf(item.staffId), staffName: safeText(item.staffName, 120), mode: item.mode === 'break_glass' ? 'break_glass' : 'grant',
      scope: item.scope === 'edit' ? 'edit' : 'view', startsAt: safeText(item.startsAt, 40), endsAt: safeText(item.endsAt, 40),
      endedAt: safeText(item.endedAt, 40) || null, endReason: safeText(item.endReason, 40) || null,
      // FIX-1224-B (B-12) แยก "เปิดใช้อยู่" (ใช้รหัสแล้วและ session ยังใช้ได้) จาก "รอเปิด" และ "หมดอายุ"
      state: stateOf(item.state, item.endedAt), active: item.state === 'active' || (item.state === undefined && item.active === true),
      mine: idOf(item.staffId) === ctx.staff.id,
      // FIX-1224-B (B-13) ยุติได้เฉพาะรายการของตัวเองหรือเจ้าของแพลตฟอร์ม และยังไม่จบ (หน้าจอซ่อนปุ่มเมื่อ false Core ตรวจซ้ำ)
      canEnd: !item.endedAt && (idOf(item.staffId) === ctx.staff.id || ctx.staff.role === 'owner'),
    })),
  }
}

const STATES = new Set(['active', 'pending_open', 'expired', 'ended'])
function stateOf(value: unknown, endedAt: unknown) {
  if (typeof value === 'string' && STATES.has(value)) return value
  return endedAt ? 'ended' : 'expired'
}

async function requests(ctx: Context, params: URLSearchParams) {
  needEither(ctx.staff)
  const tenant = params.get('tenantId')
  const { rows } = tenant
    ? await ctx.db.query<RequestRow>(`${requestSelect} WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 50`, [uuid(tenant, 'บริษัท').toLowerCase()])
    : await ctx.db.query<RequestRow>(`${requestSelect} ORDER BY (status = 'pending') DESC, created_at DESC LIMIT 100`)
  return {
    items: rows.map((row) => requestView(row, ctx.staff)),
    can: { support: hasPermission(ctx.staff, 'support'), approve: hasPermission(ctx.staff, 'support_approver') },
    limits: supportLimits,
  }
}

export async function supportGet(ctx: Context, path: string, params: URLSearchParams) {
  if (path === '/api/support/requests') return requests(ctx, params)
  if (path === '/api/support/accesses') return accesses(ctx)
  const tenant = /^\/api\/support\/tenants\/([^/]+)$/.exec(path)
  if (tenant) {
    needSupport(ctx.staff)
    return tenantFromCore(ctx, uuid(tenant[1], 'บริษัท').toLowerCase())
  }
  return undefined
}

export async function supportPost(ctx: Context, path: string, body: Record<string, unknown>) {
  if (path === '/api/support/requests') return createRequest(ctx, body)
  const action = /^\/api\/support\/requests\/([^/]+)\/(approve|reject|cancel|launch)$/.exec(path)
  if (action?.[2] === 'reject') return reject(ctx, action[1], body)
  if (action || /^\/api\/support\/accesses\/[^/]+\/end$/.test(path)) {
    if (Object.keys(body).length) throw new HttpError('มีข้อมูลที่ไม่อนุญาต')
  }
  if (action?.[2] === 'approve') return approve(ctx, action[1])
  if (action?.[2] === 'cancel') return cancel(ctx, action[1])
  if (action?.[2] === 'launch') return launchApproved(ctx, action[1])
  const end = /^\/api\/support\/accesses\/([^/]+)\/end$/.exec(path)
  if (end) return endAccess(ctx, end[1])
  return undefined
}
