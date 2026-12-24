import { audit, type Staff } from './auth.ts'
import { actionLabels } from './audit-labels.ts'
import type { Queryable } from './db.ts'
import { HttpError } from './input.ts'
import { addons, modules } from './modules.ts'
import { requireAdminOwner, searchAudit, type AuditItem } from './admin.ts'
import type { AuditFact } from './audit-view.ts'

// SVC-P2 ส่งออกรายงานบันทึกการทำงาน (หน้า "บันทึกตรวจสอบ") เป็น CSV
// - สิทธิ์เดียวกับหน้าจอ (/api/audit = เจ้าของเท่านั้น) และตัวกรองชุดเดียวกัน (ผ่าน searchAudit ตัวเดิม ไม่มี SQL ใหม่)
// - ข้อมูลผ่าน auditView (allowlist) เท่านั้น: ไม่มี detail ดิบ token hash หรือรหัสผ่าน
// - UTF-8 BOM + CRLF ให้ Excel ภาษาไทยเปิดได้ · กันสูตร (CSV injection) ด้วยการนำหน้า ' เมื่อขึ้นต้นด้วย = + - @ tab CR
// - บันทึก audit report.export ว่าใครส่งออก ตัวกรองอะไร กี่แถว (ไม่เก็บคำค้นตรง ๆ เก็บแค่ความยาว เพราะอาจเป็นชื่อบุคคล)

export const exportFilterKeys = ['source', 'action', 'staff', 'tenant', 'from', 'to', 'q'] as const
export const EXPORT_PAGE = 100
export const EXPORT_MAX_ROWS = 5000

const sourceLabels: Record<string, string> = { console: 'คอนโซล', provision: 'คำขอ Core (Super User/บริษัท)' }
const outcomeLabels: Record<string, string> = {
  drafted: 'รออนุมัติที่ Core', approved: 'อนุมัติแล้ว รอส่ง', submitting: 'กำลังส่ง', unconfirmed: 'ผลยังไม่ยืนยัน',
  executed: 'สำเร็จ', rejected: 'ถูกปฏิเสธ', expired: 'หมดอายุ', failed: 'ล้มเหลว', cancelled: 'ยกเลิก',
}
const moduleLabels: Record<string, string> = { ...modules, ...addons }
const headers = ['วันเวลา (เวลาไทย)', 'แหล่ง', 'การกระทำ', 'เจ้าหน้าที่', 'รหัสบริษัท', 'บริษัท', 'ผล', 'รหัสอ้างอิง', 'รายละเอียด']

// ตัวกรองจาก body ของคำขอ: รับเฉพาะคีย์ที่หน้าจอใช้ ค่าต้องเป็นข้อความ (ตรวจค่าจริงใน searchAudit เหมือนหน้าจอ)
export function exportFilters(body: Record<string, unknown>) {
  const params = new URLSearchParams()
  for (const key of Object.keys(body)) {
    if (!(exportFilterKeys as readonly string[]).includes(key)) throw new HttpError('ตัวกรองไม่ถูกต้อง')
  }
  for (const key of exportFilterKeys) {
    const value = body[key]
    if (value === undefined || value === null || value === '') continue
    if (typeof value !== 'string' || value.length > 200) throw new HttpError('ตัวกรองไม่ถูกต้อง')
    if (value.trim()) params.set(key, value.trim())
  }
  return params
}

export function csvCell(value: unknown) {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

const bangkok = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Bangkok', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})
export const bangkokTime = (value: string | Date) => bangkok.format(new Date(value))

type ViewItem = AuditItem & { facts: AuditFact[] }

function detailText(item: ViewItem) {
  const d = item.detail
  const parts: string[] = []
  if (typeof d.module === 'string') parts.push(moduleLabels[d.module] ?? 'โมดูลอื่น')
  if (typeof d.username === 'string') parts.push(`บัญชี ${d.username}`)
  if (typeof d.note === 'string' && item.action !== 'company.note') parts.push(`หมายเหตุ “${d.note}”`)
  if (typeof d.reason === 'string') parts.push(`เหตุผล “${d.reason}”`)
  for (const fact of item.facts) parts.push(`${fact.label}: ${fact.value}`)
  return parts.join(' · ')
}

export function auditCsvRows(items: ViewItem[]) {
  const lines = [headers.map(csvCell).join(',')]
  for (const item of items) {
    lines.push([
      bangkokTime(item.created_at),
      sourceLabels[item.source] ?? 'อื่น ๆ',
      Object.hasOwn(actionLabels, item.action) ? actionLabels[item.action] : 'รายการบันทึกอื่น',
      item.staff_name,
      item.tenant_code ?? '',
      item.tenant_name ?? '',
      item.outcome ? outcomeLabels[item.outcome] ?? 'อื่น ๆ' : '',
      item.request_id ?? '',
      detailText(item),
    ].map(csvCell).join(','))
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n'
}

export async function exportAuditCsv(db: Queryable, staff: Staff, body: Record<string, unknown>) {
  requireAdminOwner(staff)
  const params = exportFilters(body)
  const items: ViewItem[] = []
  let cursor: string | null = null
  do {
    const page = new URLSearchParams(params)
    page.set('limit', String(EXPORT_PAGE))
    if (cursor) page.set('cursor', cursor)
    const result = await searchAudit(db, page)
    items.push(...(result.items as ViewItem[]))
    cursor = result.nextCursor
    if (items.length > EXPORT_MAX_ROWS || (cursor && items.length >= EXPORT_MAX_ROWS)) {
      throw new HttpError(`รายการมากเกิน ${EXPORT_MAX_ROWS.toLocaleString('en-US')} แถว กรุณาจำกัดช่วงวันที่หรือตัวกรองก่อนส่งออก`, 422)
    }
  } while (cursor)
  const filters = Object.fromEntries([...params].filter(([key]) => key !== 'q'))
  await audit(db, staff, 'report.export', {
    report: 'audit', rows: items.length, filters, ...(params.get('q') ? { queryLength: params.get('q')!.length } : {}),
  })
  return { csv: auditCsvRows(items), rows: items.length }
}
