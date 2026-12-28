import { audit, hasPermission, type Staff } from './auth.ts'
import { safeCode, safeRequestId } from './core-client.ts'
import { HttpError, uuid } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, safeText, viaCore } from './support.ts'

// SVC-OPS-1229 แพ็ก 4 ความพร้อมและสุขภาพข้อมูลรายบริษัท (อ่านอย่างเดียว ผ่าน Core) docs/plan/artifact/SVC-OPS-1229/PACK-4.md ใน repo หลัก
// - GET /api/health/companies/{tenantId} → Core GET /admin/tenants/{id}/diagnostics (mTLS) · ไม่มีเส้นทางเขียน
// - สิทธิ์: เจ้าของ หรือ customer_admin (Core ตรวจซ้ำ) · ทุกการเรียกบันทึก audit ฝั่ง Service (สำเร็จ/ถูกปฏิเสธ/ไม่สำเร็จ) และ Core บันทึก provider_admin_event
// - Service ไม่อ่านสคีมาบริษัทเอง ข้อมูลกิจการ (ชื่อ เลขภาษีปิดเหลือ 4 หลักท้าย จังหวัด) มาจาก Core
// - กรองคำตอบของ Core ด้วย allowlist: รหัสข้อ ผล ยอดต่าง จำนวน ตัวเลขรวม เท่านั้น (ข้อมูลอื่นจาก Core ถูกทิ้ง) ไม่ log คำตอบดิบ

export type HealthStatus = 'pass' | 'warn' | 'fail' | 'skip' | 'timeout' | 'error'
export type HealthItem = {
  key: string, group: 'onboarding' | 'data' | 'close', label: string, status: HealthStatus,
  difference: string | null, count: number | null, value: number | null, severity: 'block' | 'warn' | null,
}

// ชื่อข้อฝั่ง Service (ไม่ใช้ข้อความจาก Core สำหรับข้อที่รู้จัก) · ข้อเช็กลิสต์ปิดงวด (close.*) ใช้ชื่อจากเช็กลิสต์เดิมของ Core ที่ผ่านการกรอง
export const healthLabels: Record<string, { group: HealthItem['group'], label: string }> = {
  periods: { group: 'onboarding', label: 'มีงวดบัญชีครอบวันนี้' },
  chart: { group: 'onboarding', label: 'ผังบัญชีและบทบาทบัญชีหลักพร้อม' },
  opening_clearing: { group: 'onboarding', label: 'บัญชีพักยอดยกมาเป็นศูนย์' },
  opening_locked: { group: 'onboarding', label: 'ล็อกยอดยกมาแล้ว (งวดก่อนวันตัดยอด)' },
  active_users: { group: 'onboarding', label: 'มีผู้ใช้ที่ใช้งานอยู่' },
  super_user: { group: 'onboarding', label: 'มี Super User ที่ใช้งานได้' },
  trial_balance: { group: 'data', label: 'งบทดลองดุล (เดบิตเท่ากับเครดิตทั้งสมุด)' },
  ar_tieout: { group: 'data', label: 'ยอดลูกหนี้ตรงกับบัญชีคุมลูกหนี้' },
  ap_tieout: { group: 'data', label: 'ยอดเจ้าหนี้ตรงกับบัญชีคุมเจ้าหนี้' },
  stock_fifo_dated: { group: 'data', label: 'คงเหลือสต็อกตามชั้น FIFO ตามวันที่ตรงกับสมุด' },
  stock_value_dated: { group: 'data', label: 'มูลค่าสต็อกสิ้นวันไม่ผิดหลักราคาทุน' },
  stock_split_stale: { group: 'data', label: 'ไม่มีส่วนแบ่งต้นทุนอัตโนมัติค้างจากเอกสารที่ยกเลิก' },
  stock_issue_cost: { group: 'data', label: 'ต้นทุนใบจ่ายสินค้าตรงกับต้นทุนตามวันที่' },
  asset_accounts: { group: 'data', label: 'ทรัพย์สินลงบัญชีตรงกับชุดบัญชีทรัพย์สิน' },
  close: { group: 'close', label: 'เช็กลิสต์ปิดงวด' },
}

const STATUSES: readonly HealthStatus[] = ['pass', 'warn', 'fail', 'skip', 'timeout', 'error']
const CLOSE_KEY = /^close\.[a-z_]{1,40}$/
const MONEY = /^\d{1,15}\.\d{2}$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const int = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000_000 ? value : null

export const BUSY_MESSAGE = 'ระบบกำลังตรวจบริษัทอื่นอยู่ ลองใหม่อีกสักครู่'

export const canCheckHealth = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'customer_admin')

function itemOf(raw: unknown): HealthItem | null {
  if (!raw || typeof raw !== 'object') return null
  const row = raw as Record<string, unknown>
  const key = typeof row.key === 'string' ? row.key : ''
  const known = healthLabels[key]
  if (!known && !CLOSE_KEY.test(key)) return null
  const status = STATUSES.includes(row.status as HealthStatus) ? row.status as HealthStatus : null
  if (!status) return null
  const label = known?.label ?? (safeText(row.label, 120) || 'ข้อในเช็กลิสต์ปิดงวด')
  return {
    key, group: known?.group ?? 'close', label, status,
    difference: typeof row.difference === 'string' && MONEY.test(row.difference) ? row.difference : null,
    count: int(row.count), value: int(row.value),
    severity: row.severity === 'block' || row.severity === 'warn' ? row.severity : null,
  }
}

export function healthView(body: Record<string, any>) {
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 80).map(itemOf).filter((item: HealthItem | null): item is HealthItem => item !== null)
  const profile = body.profile && typeof body.profile === 'object' ? {
    companyName: safeText(body.profile.companyName, 200) || null,
    // Core ส่งมาแบบปิดแล้ว Service ยอมรับเฉพาะรูป •…•dddd (เห็นไม่เกิน 4 หลัก) กันกรณี Core ส่งเลขเต็มมาโดยผิดพลาด
    taxIdMasked: typeof body.profile.taxIdMasked === 'string' && /^•{0,20}\d{0,4}$/.test(body.profile.taxIdMasked) ? body.profile.taxIdMasked : null,
    province: safeText(body.profile.province, 60) || null,
  } : null
  const period = body.period && typeof body.period === 'object' && typeof body.period.code === 'string' ? {
    code: safeText(body.period.code, 20), startDate: DATE.test(body.period.startDate) ? body.period.startDate : null,
    endDate: DATE.test(body.period.endDate) ? body.period.endDate : null, locked: body.period.locked === true,
  } : null
  const count = (status: HealthStatus) => items.filter((item: HealthItem) => item.status === status).length
  return {
    tenantId: typeof body.tenantId === 'string' && UUID.test(body.tenantId) ? body.tenantId : null,
    tenantCode: typeof body.tenantCode === 'string' && /^C[0-9]{6}$/.test(body.tenantCode) ? body.tenantCode : null,
    profile, ready: body.ready === true, healthy: body.healthy === true, period,
    asOf: typeof body.asOf === 'string' && DATE.test(body.asOf) ? body.asOf : null,
    items, summary: { pass: count('pass'), warn: count('warn'), fail: count('fail'), skip: count('skip'), timeout: count('timeout'), error: count('error') },
    checkedAt: when(body.checkedAt), durationMs: int(body.durationMs),
  }
}

export async function companyHealth(ctx: Context, tenantId: string) {
  if (!canCheckHealth(ctx.staff)) {
    await audit(ctx.db, ctx.staff, 'health.check_denied', { tenantId })
    throw new HttpError('ไม่มีสิทธิ์ตรวจความพร้อมและข้อมูลของบริษัท', 403)
  }
  let result
  try {
    result = await viaCore(async () => {
      const reply = await client(ctx).adminTenantDiagnostics({ sessionToken: ctx.token }, tenantId)
      // Core กำลังตรวจบริษัทอื่นเต็มจำนวน (503 BUSY) → บอกให้ลองใหม่ ไม่ใช่ "เชื่อมต่อไม่ได้" และไม่แสดงรหัส
      if (reply.status === 503 && reply.body.code === 'BUSY') throw new HttpError(BUSY_MESSAGE, 503)
      return reply
    })
  } catch (err) {
    // ไม่สำเร็จ (Core ปฏิเสธ/เชื่อมต่อไม่ได้/หมดเวลา) ก็บันทึก เก็บแค่สถานะ ไม่เก็บข้อความ
    await audit(ctx.db, ctx.staff, 'health.check_failed', { tenantId, status: err instanceof HttpError ? err.status : null }).catch(() => undefined)
    throw err
  }
  const view = healthView(result.body as Record<string, any>)
  // audit ฝั่ง Service (E4) ผลรวม + รหัสข้อที่ไม่ผ่าน + requestId ของ Core ไม่มียอดเงิน/ข้อมูลกิจการ
  await audit(ctx.db, ctx.staff, 'health.check', {
    tenantId, tenantCode: view.tenantCode, ready: view.ready, healthy: view.healthy, ...view.summary,
    failed: view.items.filter((item: HealthItem) => item.status !== 'pass' && item.status !== 'skip').map((item: HealthItem) => item.key).slice(0, 40),
    coreRequestId: safeRequestId(result.requestId) ?? null, coreCode: safeCode(result.body.code) ?? null,
  })
  // ปุ่ม "ขอเข้าช่วยเหลือ" ใช้เกณฑ์เดียวกับแท็บช่วยเหลือ (console.ts can.support)
  return { ...view, canSupport: hasPermission(ctx.staff, 'support') }
}

export async function healthGet(ctx: Context, path: string, params: URLSearchParams) {
  const match = /^\/api\/health\/companies\/([^/]+)$/.exec(path)
  if (!match) return undefined
  if ([...params.keys()].length) throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
  const tenantId = uuid(match[1], 'บริษัท').toLowerCase()
  return companyHealth(ctx, tenantId)
}
