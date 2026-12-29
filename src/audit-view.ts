import { staffPermissions } from './auth.ts'
import { addons, modules } from './modules.ts'
import { definitive, internalTerms } from './provisioning.ts'

// FIX2-1224-B (B-11 รีวิวรอบ 2) รายละเอียดบันทึกที่หน้าจอแสดง: allowlist ต่อคีย์ แปลงรหัสผลเป็นข้อความไทย แสดงเลขอ้างอิง
// บันทึกดิบในฐาน (dooldoo_service.audit / provision_audit) คงเดิมทุกตัวอักษร (หลักฐาน) ไฟล์นี้แปลงเฉพาะตอนส่งให้หน้าจอ
// ห้ามส่ง detail ดิบทั้งก้อน: รหัสภายใน (เช่นรหัสปฏิเสธจาก Core รุ่นก่อน) และคำศัพท์ระบบห้ามขึ้นหน้าจอ

export type AuditFact = { label: string, value: string }

// รหัสผลที่ Service/Core บันทึกใน detail.code → ข้อความที่ผู้ใช้อ่านแล้วรู้ว่าเกิดอะไร (ไม่พบในรายการ = ข้อความกลาง)
const codeTexts: Record<string, string> = {
  ...definitive,
  FORBIDDEN: 'ไม่มีสิทธิ์ทำรายการนี้',
  SAME_PERSON: 'ผู้ขอและผู้อนุมัติเป็นคนเดียวกัน',
  APPROVER_LINKED: 'ผู้อนุมัติเพิ่งถูกผู้ขอสร้างบัญชี รีเซ็ตรหัสผ่าน หรือให้สิทธิ์อนุมัติภายใน 72 ชั่วโมง',
  MISMATCH: 'ผลที่ Core ไม่ตรงกับคำขอ',
  NOT_APPLIED: 'Core ไม่ได้ดำเนินการตามคำขอนี้',
  BAD_RESPONSE: 'คำตอบจาก Core ไม่ถูกต้อง',
  TIMEOUT: 'Core ตอบช้าเกินกำหนด',
  NETWORK: 'เชื่อมต่อ Core ไม่ได้',
  CONFIG: 'ยังไม่ได้เชื่อมต่อ Core',
  RATE_LIMITED: 'ส่งคำขอถี่เกินกำหนด',
  REJECTED: 'Core ปฏิเสธคำขอ',
  ERROR: 'ระบบขัดข้อง',
  NOT_FOUND: 'ไม่พบรายการที่อ้างถึง',
  TENANT_SUSPENDED: 'บริษัทถูกระงับการใช้งานอยู่',
  APPROVAL_REQUIRED: 'ยังไม่ได้รับอนุมัติ หรือการอนุมัติใช้ไม่ได้แล้ว',
  SUPPORT_NOT_ALLOWED: 'บริษัทยังไม่อนุญาตให้เข้าช่วยเหลือในขอบเขตนี้',
  INVALID_REQUEST: 'ข้อมูลคำขอไม่ถูกต้อง',
  TICKET_CLOSED: 'เรื่องนี้ปิดแล้ว',
  STAFF_SESSION_INVALID: 'การเข้าสู่ระบบของเจ้าหน้าที่ใช้ไม่ได้แล้ว',
  PASSWORD_CHANGE_REQUIRED: 'เจ้าหน้าที่ต้องเปลี่ยนรหัสผ่านก่อน',
  // SVC-OPS-1229 แพ็ก 2
  UNKNOWN_RESULT: 'ไม่ทราบผลจาก Core (ไม่มีลิงก์ให้ใช้ ต้องขอใหม่)',
  ALREADY_USED: 'คำขอนี้ใช้ไปแล้ว',
  REQUEST_EXPIRED: 'คำขอหมดเวลาดำเนินการแล้ว',
  // SVC-OPS-APPROVER ปิด/เปิดคืนผู้อนุมัติ และลิงก์ของบัญชีผู้อนุมัติ (ทีมปฏิบัติการดูแลทะเบียนและรหัสผ่าน)
  NOT_REGISTERED: 'ไม่อยู่ในทะเบียนผู้อนุมัติ หรือไม่ได้ถูกปิดจากคอนโซล', OPERATIONS_DISABLED: 'ทีมปฏิบัติการปิดบุคคลนี้ไว้',
  RESET_PENDING: 'บัญชีมีลิงก์ตั้งรหัสผ่านค้าง', RESET_RECENT: 'บัญชีเพิ่งตั้งรหัสผ่านภายใน 72 ชั่วโมง', APPROVER_ACCOUNT: 'บัญชีผู้อนุมัติ ทีมปฏิบัติการดูแลรหัสผ่าน',
}
export const auditCodeText = (code: unknown) =>
  typeof code === 'string' && codeTexts[code] && !internalTerms.test(codeTexts[code]) ? codeTexts[code] : 'ไม่สำเร็จ'

const ref = /^[\w.:-]{1,80}$/
const scopes: Record<string, string> = { view: 'ดูอย่างเดียว', edit: 'แก้ไขได้' }
const modes: Record<string, string> = { grant: 'ตามที่บริษัทอนุญาต', break_glass: 'ฉุกเฉิน (อนุมัติสองคน)' }
const reports: Record<string, string> = { audit: 'บันทึกการทำงาน' }
const kinds: Record<string, string> = { phone: 'โทรศัพท์', email: 'อีเมล', line: 'LINE', web: 'เว็บไซต์' }
const yes = (value: unknown) => value === true ? 'ใช่' : null
const count = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? String(value) : null
const refOf = (value: unknown) => typeof value === 'string' && ref.test(value) ? value : null
// SVC-OPS-1229 แพ็ก 5 วันที่ YYYY-MM-DD → วันที่ไทย (พ.ศ.) · ระดับประกาศ
const thaiDay = (value: unknown) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`))
  ? new Date(`${value}T00:00:00Z`).toLocaleDateString('th-TH', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }) : null
const noticeLevels: Record<string, string> = { info: 'ประกาศทั่วไป', warning: 'แจ้งเตือน', maintenance: 'แจ้งปิดปรับปรุง' }

// ลำดับ = ลำดับที่แสดง · คีย์อื่นไม่แสดง
const factRules: [key: string, label: string, format: (value: unknown) => string | null][] = [
  ['code', 'ผล', auditCodeText],
  ['mode', 'วิธีเข้า', (v) => typeof v === 'string' ? modes[v] ?? null : null],
  ['scope', 'ขอบเขต', (v) => typeof v === 'string' ? scopes[v] ?? null : null],
  ['minutes', 'ระยะเวลา', (v) => count(v) ? `${v} นาที` : null],
  ['number', 'เลขเรื่อง', (v) => typeof v === 'string' && /^HD-\d{6,12}$/.test(v) ? v : null],
  ['channels', 'จำนวนช่องทางติดต่อ', count],
  ['kinds', 'ชนิดช่องทาง', (v) => Array.isArray(v) ? v.map((k) => kinds[String(k)] ?? 'อื่น ๆ').join(', ') || null : null],
  ['sessionsRevoked', 'จำนวนการเข้าสู่ระบบที่ถูกปิด', count],
  ['supportAccessesEnded', 'จำนวนการเข้าช่วยเหลือที่ยุติ', count],
  ['ended', 'จำนวนการเข้าช่วยเหลือที่ยุติ', count],
  ['replay', 'Core คืนผลเดิมของคำขอนี้', yes],
  ['reconciled', 'ตรวจผลย้อนหลังจาก Core', yes],
  ['retry', 'ลองใหม่ได้ด้วยคำขอเดิม', yes],
  ['earlierAttempt', 'มีรอบก่อนหน้าที่อาจถึง Core', yes],
  ['requestId', 'เลขอ้างอิงคำขอที่ Core', refOf],
  ['request', 'เลขคำขอ', refOf],
  ['draftId', 'เลขคำขอสร้างบริษัท/Super User', refOf],
  ['approvalId', 'เลขการอนุมัติ', refOf],
  ['accessId', 'เลขการเข้าช่วยเหลือ', refOf],
  // SVC-P2 ส่งออกรายงาน
  ['report', 'รายงาน', (v) => typeof v === 'string' ? reports[v] ?? null : null],
  ['rows', 'จำนวนแถวที่ส่งออก', count],
  // SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ (ไม่มีลิงก์ในบันทึก)
  ['superUser', 'ผู้ใช้เป็น Super User', yes],
  ['twoPerson', 'อนุมัติสองคน', yes],
  ['replacedLiveLink', 'ลิงก์เดิมที่ยังใช้ได้ถูกยกเลิก', yes],
  ['expiresAt', 'ลิงก์หมดอายุ', (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? new Date(v).toLocaleString('th-TH', { timeZone: 'Asia/Bangkok' }) : null],
  // SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ/ประกาศ (ไม่มีหมายเหตุหรือเนื้อความประกาศในบันทึก)
  ['planName', 'แพ็กเกจ', auditText],
  ['expiresOn', 'วันหมดอายุ', thaiDay],
  ['amount', 'จำนวนเงิน', (v) => typeof v === 'string' && /^\d{1,12}(?:\.\d{1,2})?$/.test(v)
    ? `${Number(v).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} บาท` : null],
  ['coversFrom', 'งวดเริ่ม', thaiDay],
  ['coversTo', 'งวดสิ้นสุด', thaiDay],
  ['expiresAfter', 'วันหมดอายุหลังบันทึก', thaiDay],
  ['level', 'ระดับประกาศ', (v) => typeof v === 'string' ? noticeLevels[v] ?? null : null],
  ['tenantCount', 'จำนวนบริษัทเป้าหมาย', count],
  ['coreRequestId', 'เลขอ้างอิงคำขอที่ Core', refOf],
]

// detail ที่หน้าจอใช้สรุปบรรทัดเดียว (detailSummary ใน ui/src/admin.tsx) เท่านั้น
// FIX3-1224-B (B-11 รอบ 3) ตรวจค่าตามชนิดและชุดค่าที่อนุญาตของแต่ละคีย์ (ไม่ใช่แค่ชื่อคีย์):
//   รหัส (module/operation/kind/after) ที่ไม่อยู่ในชุดที่แปลได้ = null หน้าจอแสดงป้ายกลาง ไม่ส่งรหัสดิบ
//   ข้อความอิสระ (note/reason) ตัดอักขระควบคุม ยาวไม่เกิน 500 และปิดคำศัพท์ภายใน/รหัสงานด้วย "…" (กฎเดียวกับค่าอื่นใน audit)
const knownModules = new Set<string>([...Object.keys(addons), ...Object.keys(modules)])
const knownOperations = new Set(['create_tenant', 'assign_super_user', 'revoke_super_user', 'reissue_super_user_invite']) // SVC-OPS-1229 แพ็ก 1 เพิ่มร่างออกลิงก์เชิญใหม่
const knownNoteKinds = new Set(['call', 'email', 'chat', 'meeting', 'note'])
const knownPermissions = new Set<string>(staffPermissions)
// รหัสงานรูปแบบ ABC-123 / FIX2-1224-B / CON-SUPPORT (ยกเว้นเลขเรื่อง HD-000123 ที่ผู้ใช้เห็นอยู่แล้ว)
const taskCode = /\b(?!HD-\d)[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)+\b/g
const internalGlobal = new RegExp(internalTerms.source, 'gi')
export function auditText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim().slice(0, 500)
  if (!text) return null
  return text.replace(taskCode, '…').replace(internalGlobal, '…')
}
const codeIn = (set: Set<string>) => (value: unknown) => typeof value === 'string' && set.has(value) ? value : null
const summaryRules: Record<string, (value: unknown) => unknown> = {
  module: codeIn(knownModules),
  includes: (v) => Array.isArray(v) ? v.filter((code) => typeof code === 'string' && knownModules.has(code)) : null,
  username: (v) => typeof v === 'string' && /^[A-Za-z0-9._@-]{1,64}$/.test(v) && !internalTerms.test(v) ? v : null,
  after: (v) => Array.isArray(v) ? v.slice(0, 20).map((p) => typeof p === 'string' && knownPermissions.has(p) ? p : null) : null,
  operation: codeIn(knownOperations),
  kind: codeIn(knownNoteKinds),
  note: auditText,
  reason: auditText,
}

export function auditView<T extends { detail: Record<string, unknown> | null }>(item: T) {
  const raw = item.detail && typeof item.detail === 'object' ? item.detail : {}
  const facts: AuditFact[] = []
  for (const [key, label, format] of factRules) {
    if (!(key in raw)) continue
    const value = format(raw[key])
    if (value && !internalTerms.test(value)) facts.push({ label, value })
  }
  const detail: Record<string, unknown> = {}
  for (const [key, rule] of Object.entries(summaryRules)) {
    if (raw[key] === undefined) continue
    detail[key] = rule(raw[key])
  }
  return { ...item, detail, facts }
}
