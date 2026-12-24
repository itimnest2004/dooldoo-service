import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import type { Staff, StaffPermission } from '../../src/auth.ts'
import type { Company } from '../../src/entitlements.ts'
// MOD-HR-1224 หน้าจอแสดงตามโมดูลเสริม: HR (รวมเงินเดือน) และขนส่ง
import { addons as moduleLabels, modules as codeLabels, type AddonCode as ModuleCode } from '../../src/modules.ts'
import { Alert, ApiError, Brand, Chip, EmptyState, Icon, Skeleton, api, formValues, useRestoreFocus, type icons } from './common.tsx'
import { SupportAccessPanel } from './support.tsx'

// CON-ADMIN (CON-1223) หน้าจอดูแลลูกค้าของผู้ให้บริการ: หน้าแรกสรุป ข้อมูลบริษัท บันทึก audit จัดการเจ้าหน้าที่ และเปลี่ยนรหัสผ่าน

const dateTime = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short' })
const dateOnly = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium' })
export const formatDate = (value: string | null | undefined, withTime = false) =>
  value ? (withTime ? dateTime : dateOnly).format(new Date(value)) : 'ไม่ทราบ'

const fail = (err: unknown, onSessionEnd: () => void, set: (message: string) => void) => {
  if (err instanceof ApiError && err.status === 401) onSessionEnd()
  else set(err instanceof Error ? err.message : 'ดำเนินการไม่สำเร็จ')
}

export const permissionLabels: Record<StaffPermission, string> = {
  support: 'เข้าช่วยเหลือบริษัท',
  support_approver: 'อนุมัติการเข้าช่วยเหลือฉุกเฉิน',
  customer_admin: 'จัดการบัญชีลูกค้า',
  customer_approver: 'อนุมัติระงับ/เปิดบริษัท',
}
// SVC-REDESIGN คำอธิบายสั้นของแต่ละสิทธิ์ (หน้าทีมผู้ให้บริการ)
export const permissionHints: Record<StaffPermission, string> = {
  support: 'ขอเข้าช่วยเหลือ/แก้ข้อมูลแทนบริษัทตามที่บริษัทอนุญาต และดูผู้ใช้ทั้งระบบ',
  support_approver: 'อนุมัติคำขอเข้าช่วยเหลือแบบฉุกเฉินของเจ้าหน้าที่คนอื่น',
  customer_admin: 'บังคับออกจากระบบ ปลดล็อก ระงับ/คืนสิทธิ์ผู้ใช้ และยื่นคำขอระงับ/เปิดบริษัท',
  customer_approver: 'อนุมัติหรือปฏิเสธคำขอระงับ/เปิดบริษัทของเจ้าหน้าที่คนอื่น (ผู้ขออนุมัติเองไม่ได้)',
}

// ---------------- หน้าแรก ----------------

export type AuditItem = {
  source: 'console' | 'provision', id: string, created_at: string, staff_id: string, staff_name: string, action: string,
  tenant_id: string | null, tenant_code: string | null, tenant_name: string | null, outcome: string | null, request_id: string | null,
  detail: Record<string, unknown>
  // FIX2-1224-B (B-11) รายละเอียดที่แสดง (แปลงที่ Service แล้ว) ไม่แสดง detail ดิบ
  facts?: { label: string, value: string }[]
}

type Overview = {
  companies: number, newCompanies30d: number | null, createdAt: Record<string, string> | null,
  modules: Record<ModuleCode, number>, openRequests: number, oldestRequestAt: string | null,
  staff?: { active: number, disabled: number, support: number }, drafts?: Record<string, number>, recent?: AuditItem[]
}

function Stat({ icon, label, value, hint, onClick, tone }: { icon: keyof typeof icons, label: string, value: ReactNode, hint?: ReactNode, onClick?: () => void, tone?: 'alert' }) {
  const body = <><span className="stat-icon"><Icon name={icon} size={20} /></span>
    <span className="stat-text"><span className="stat-label">{label}</span><strong className="stat-value">{value}</strong>{hint && <span className="meta">{hint}</span>}</span></>
  return onClick
    ? <button type="button" className={tone ? `stat ${tone}` : 'stat'} onClick={onClick}>{body}</button>
    : <div className={tone ? `stat ${tone}` : 'stat'}>{body}</div>
}

const draftLabels: Record<string, string> = { drafted: 'รออนุมัติที่ Core', approved: 'อนุมัติแล้ว รอส่ง', submitting: 'กำลังส่ง', unconfirmed: 'ผลยังไม่ยืนยัน' }

export function OverviewPanel({ staff, onNavigate, onSessionEnd }: {
  staff: Staff, onNavigate: (tab: 'companies' | 'requests' | 'provision' | 'audit' | 'staff') => void, onSessionEnd: () => void,
}) {
  const [data, setData] = useState<Overview>()
  const [core, setCore] = useState<{ enabled: boolean, message: string }>()
  const [error, setError] = useState('')
  const owner = staff.role === 'owner'

  useEffect(() => {
    void api<Overview>('/overview').then(setData).catch((err) => fail(err, onSessionEnd, setError))
    if (owner) void api<{ enabled: boolean, message: string }>('/provision/status').then(setCore).catch(() => setCore({ enabled: false, message: 'ตรวจสถานะ Core ไม่ได้' }))
  }, [])

  if (error) return <Alert tone="error">{error}</Alert>
  if (!data) return <section className="panel"><Skeleton rows={5} /></section>
  const draftTotal = Object.values(data.drafts ?? {}).reduce((sum, n) => sum + n, 0)
  return <>
    <section className="panel" aria-label="สรุปภาพรวม">
      <div className="panel-head"><h2>ภาพรวม</h2><span className="meta">สวัสดี {staff.display_name}</span></div>
      <div className="stats">
        <Stat icon="building" label="บริษัทลูกค้า" value={data.companies} onClick={() => onNavigate('companies')}
          hint={data.newCompanies30d === null ? 'ไม่ทราบวันที่สร้าง' : `ใหม่ใน 30 วัน ${data.newCompanies30d} บริษัท`} />
        <Stat icon="inbox" label="คำขอเปิดใช้รอตัดสิน" value={data.openRequests} tone={data.openRequests ? 'alert' : undefined} onClick={() => onNavigate('requests')}
          hint={data.oldestRequestAt ? `เก่าสุด ${formatDate(data.oldestRequestAt, true)}` : 'ไม่มีคำขอค้าง'} />
        {owner && <Stat icon="shield" label="ร่าง Super User ที่ยังไม่ปิด" value={draftTotal} onClick={() => onNavigate('provision')}
          hint={draftTotal ? Object.entries(data.drafts ?? {}).map(([status, n]) => `${draftLabels[status] ?? status} ${n}`).join(' · ') : 'ไม่มีร่างค้าง'} />}
        {owner && data.staff && <Stat icon="users" label="เจ้าหน้าที่ที่ใช้งาน" value={data.staff.active} onClick={() => onNavigate('staff')}
          hint={`ระงับ ${data.staff.disabled} คน · สิทธิ์ช่วยเหลือบริษัท ${data.staff.support} คน`} />}
      </div>
      <h3 className="section-title">บริษัทที่ได้รับอนุญาตโมดูล</h3>
      <ul className="module-bars">{(Object.keys(moduleLabels) as ModuleCode[]).map((code) => {
        const n = data.modules[code] ?? 0
        const pct = data.companies ? Math.round((n / data.companies) * 100) : 0
        return <li key={code}>
          <span className="module-bar-label">{moduleLabels[code]}</span>
          <svg className="module-bar" viewBox="0 0 100 8" preserveAspectRatio="none" aria-hidden="true"><rect width="100" height="8" rx="4" className="track" /><rect width={pct} height="8" rx="4" className="fill" /></svg>
          <span className="code">{n} / {data.companies}</span>
        </li>
      })}</ul>
      {owner && core && <div className={core.enabled ? 'callout ok' : 'callout warn'}><Icon name={core.enabled ? 'check' : 'alert'} />
        <span><strong>{core.enabled ? 'เชื่อมต่อ Core แล้ว' : 'ยังไม่ได้เชื่อมต่อ Core'}</strong>
          <p>{core.enabled ? 'ใช้สร้างบริษัท แต่งตั้ง/ถอน Super User และดูผู้ใช้ในบริษัทได้' : 'ส่วนสร้างบริษัท Super User และรายชื่อผู้ใช้ในบริษัทจะใช้งานไม่ได้จนกว่าจะตั้งค่า'}</p></span></div>}
    </section>
    {owner && data.recent && <section className="panel" aria-label="กิจกรรมล่าสุด">
      <div className="panel-head"><h2>กิจกรรมล่าสุด</h2><button className="btn ghost" onClick={() => onNavigate('audit')}><Icon name="list" size={17} />ดูบันทึกทั้งหมด</button></div>
      {data.recent.length ? <AuditRows items={data.recent} compact /> : <EmptyState icon="history" title="ยังไม่มีกิจกรรม" />}
    </section>}
  </>
}

// ---------------- ข้อมูลบริษัท (ส่วนบนของหน้ารายละเอียด) ----------------

type CompanyDetail = {
  company: { id: string, tenant_code: string, tenant_name: string, created_at: string | null }
  modules: { module_code: ModuleCode, granted: boolean, granted_by: string | null, granted_at: string | null, revoked_at: string | null }[]
  requests: { id: string, module_code: ModuleCode, requested_at: string }[]
  drafts?: { id: string, operation: string, status: string, requested_by_name: string, created_at: string }[]
}
const operationLabels: Record<string, string> = { create_tenant: 'สร้างบริษัท', assign_super_user: 'แต่งตั้ง Super User', revoke_super_user: 'ถอน Super User' }
const draftStatusLabels: Record<string, string> = {
  ...draftLabels, executed: 'สำเร็จ', rejected: 'ถูกปฏิเสธ', expired: 'หมดอายุ', failed: 'ล้มเหลว', cancelled: 'ยกเลิก',
}

export function CompanyFacts({ company, refreshKey, onSessionEnd }: { company: Company, refreshKey: number, onSessionEnd: () => void }) {
  const [detail, setDetail] = useState<CompanyDetail>()
  const [error, setError] = useState('')
  const current = useRef(company.id)
  current.current = company.id

  useEffect(() => {
    const id = company.id
    setDetail(undefined)
    setError('')
    void api<CompanyDetail>(`/companies/${id}`).then((next) => { if (current.current === id) setDetail(next) })
      .catch((err) => { if (current.current === id) fail(err, onSessionEnd, setError) })
  }, [company.id, refreshKey])

  const granted = (Object.keys(moduleLabels) as ModuleCode[]).filter((code) => company.modules[code] === true)
  const openDrafts = detail?.drafts?.filter((draft) => draftLabels[draft.status]) ?? []
  return <div className="company-facts">
    {error && <Alert tone="error">{error}</Alert>}
    <dl className="facts">
      <div><dt>รหัสบริษัท</dt><dd className="code">{company.tenant_code}</dd></div>
      <div><dt>สถานะ</dt><dd><Chip tone="allowed">ใช้งาน</Chip> <span className="meta">ระบบยังไม่รองรับการระงับบริษัทชั่วคราว</span></dd></div>
      <div><dt>วันที่สร้าง</dt><dd>{detail ? formatDate(detail.company.created_at) : '…'}</dd></div>
      <div><dt>โมดูลที่อนุญาต</dt><dd>{granted.length ? granted.map((code) => moduleLabels[code]).join(' · ') : 'ยังไม่มีโมดูลเสริม'}</dd></div>
      <div><dt>คำขอค้าง</dt><dd>{detail ? (detail.requests.length ? detail.requests.map((r) => `${moduleLabels[r.module_code]} (${formatDate(r.requested_at)})`).join(' · ') : 'ไม่มี') : '…'}</dd></div>
      {detail?.drafts && <div><dt>คำขอ Super User</dt><dd>{openDrafts.length
        ? openDrafts.map((d) => `${operationLabels[d.operation] ?? d.operation}: ${draftStatusLabels[d.status] ?? d.status}`).join(' · ')
        : detail.drafts.length ? `ไม่มีร่างค้าง (ล่าสุด ${operationLabels[detail.drafts[0].operation] ?? ''} ${draftStatusLabels[detail.drafts[0].status] ?? ''})` : 'ไม่มี'}</dd></div>}
    </dl>
    {/* CON-SUPPORT แผง "เข้าช่วยเหลือบริษัท" (ui/src/support.tsx) แสดงเฉพาะเจ้าหน้าที่ที่มีสิทธิ์ support/support_approver */}
    <div data-slot="support-access" data-tenant-id={company.id}><SupportAccessPanel tenantId={company.id} onSessionEnd={onSessionEnd} /></div>
  </div>
}

export type CompanyFilter = 'all' | ModuleCode | 'requests' | 'none'
export const companyFilters: { id: CompanyFilter, label: string }[] = [
  { id: 'all', label: 'ทั้งหมด' }, { id: 'hr', label: 'มี HR' },
  { id: 'transportation', label: 'มีขนส่ง' }, { id: 'none', label: 'ยังไม่มีโมดูล' }, { id: 'requests', label: 'มีคำขอค้าง' },
]
export function matchesFilter(company: Company, filter: CompanyFilter, hasRequest: boolean) {
  if (filter === 'all') return true
  if (filter === 'requests') return hasRequest
  if (filter === 'none') return !Object.values(company.modules).some((value) => value === true)
  return company.modules[filter] === true
}

// ---------------- บันทึก audit ----------------

export const actionLabels: Record<string, string> = {
  setup: 'ตั้งค่าบัญชีเจ้าของ', login: 'เข้าสู่ระบบ', logout: 'ออกจากระบบ',
  grant: 'อนุญาตโมดูล', revoke: 'ถอนสิทธิ์โมดูล', approve: 'อนุมัติคำขอโมดูล', reject: 'ปฏิเสธคำขอโมดูล',
  add_staff: 'เพิ่มเจ้าหน้าที่', disable_staff: 'ระงับเจ้าหน้าที่', enable_staff: 'เปิดบัญชีเจ้าหน้าที่', rename_staff: 'แก้ชื่อเจ้าหน้าที่',
  staff_permissions: 'แก้สิทธิ์เจ้าหน้าที่', reset_password: 'รีเซ็ตรหัสผ่าน', change_password: 'เปลี่ยนรหัสผ่าน',
  draft_created: 'สร้างร่าง', submit: 'ส่งไป Core', retry: 'ส่งซ้ำไป Core', result: 'ผลจาก Core', executed: 'Core ดำเนินการแล้ว',
  stale_result: 'ผลของรอบเก่า', approval_checked: 'ตรวจสถานะอนุมัติ', cancelled: 'ยกเลิกร่าง', superseded: 'เปลี่ยนผู้ใช้เป้าหมาย', expired: 'ร่างหมดอายุ',
  // CON-SUPPORT / SVC-REDESIGN
  'support.request': 'ขอเข้าช่วยเหลือ', 'support.approve': 'อนุมัติเข้าช่วยเหลือฉุกเฉิน', 'support.reject': 'ปฏิเสธเข้าช่วยเหลือ',
  'support.cancel': 'ยกเลิกคำขอเข้าช่วยเหลือ', 'support.enter': 'เข้าช่วยเหลือบริษัท', 'support.exit': 'ยุติการเข้าช่วยเหลือ', 'support.launch_failed': 'เข้าช่วยเหลือไม่สำเร็จ',
  'tenant.suspend_request': 'ขอระงับบริษัท', 'tenant.resume_request': 'ขอเปิดบริษัทอีกครั้ง',
  'tenant.suspend': 'ระงับบริษัท', 'tenant.resume': 'เปิดบริษัทอีกครั้ง', 'tenant.suspend_failed': 'ระงับบริษัทไม่สำเร็จ', 'tenant.resume_failed': 'เปิดบริษัทไม่สำเร็จ',
  'tenant.suspend_reject': 'ปฏิเสธคำขอระงับบริษัท', 'tenant.resume_reject': 'ปฏิเสธคำขอเปิดบริษัท',
  'tenant.suspend_cancel': 'ยกเลิกคำขอระงับบริษัท', 'tenant.resume_cancel': 'ยกเลิกคำขอเปิดบริษัท',
  'company.note': 'เพิ่มบันทึกการติดต่อ', 'user.sessions_revoke': 'บังคับผู้ใช้ออกจากระบบ', 'user.unlock': 'ปลดล็อกผู้ใช้',
  'user.suspend': 'ระงับผู้ใช้ทั้งระบบ', 'user.resume': 'คืนสิทธิ์ผู้ใช้',
  // UIFIX2 S-M4 action ใหม่ของ SVC-FIX (ไม่มีสิทธิ์/Core ปฏิเสธ = ถูกปฏิเสธ · เชื่อมต่อไม่ได้ = ไม่สำเร็จ · Core ไม่ตอบผล = ยังไม่ทราบผล)
  'tenant.suspend_unknown': 'ระงับบริษัท ยังไม่ทราบผลจาก Core', 'tenant.resume_unknown': 'เปิดบริษัท ยังไม่ทราบผลจาก Core',
  'tenant.suspend_expired': 'คำขอระงับบริษัทหมดอายุ', 'tenant.resume_expired': 'คำขอเปิดบริษัทหมดอายุ',
  'tenant.request_denied': 'ขอระงับ/เปิดบริษัทถูกปฏิเสธ', 'tenant.approve_denied': 'อนุมัติระงับ/เปิดบริษัทถูกปฏิเสธ',
  'tenant.reject_denied': 'ไม่อนุมัติระงับ/เปิดบริษัทถูกปฏิเสธ', 'tenant.cancel_denied': 'ยกเลิกคำขอระงับ/เปิดบริษัทถูกปฏิเสธ',
  'user.sessions_revoke_denied': 'บังคับผู้ใช้ออกจากระบบถูกปฏิเสธ', 'user.unlock_denied': 'ปลดล็อกผู้ใช้ถูกปฏิเสธ',
  'user.suspend_denied': 'ระงับผู้ใช้ถูกปฏิเสธ', 'user.resume_denied': 'คืนสิทธิ์ผู้ใช้ถูกปฏิเสธ',
  'user.sessions_revoke_failed': 'บังคับผู้ใช้ออกจากระบบไม่สำเร็จ', 'user.unlock_failed': 'ปลดล็อกผู้ใช้ไม่สำเร็จ',
  'user.suspend_failed': 'ระงับผู้ใช้ไม่สำเร็จ', 'user.resume_failed': 'คืนสิทธิ์ผู้ใช้ไม่สำเร็จ',
  // HELP-CONTACT เรื่องที่ลูกค้าแจ้ง / ช่องทางติดต่อ
  'helpdesk.reply': 'ตอบเรื่องที่ลูกค้าแจ้ง', 'helpdesk.close': 'ปิดเรื่องที่ลูกค้าแจ้ง', 'helpdesk.reopen': 'เปิดเรื่องที่ลูกค้าแจ้งอีกครั้ง',
  'helpdesk.contact': 'แก้ช่องทางติดต่อที่ลูกค้าเห็น',
}
export const auditActionGroups: { label: string, actions: string[] }[] = [
  { label: 'บริษัทลูกค้า', actions: ['tenant.suspend_request', 'tenant.suspend', 'tenant.suspend_reject', 'tenant.resume_request', 'tenant.resume', 'tenant.resume_reject', 'company.note', 'grant', 'revoke', 'approve', 'reject'] },
  { label: 'ระงับ/เปิดบริษัท: ไม่สำเร็จ ถูกปฏิเสธ หรือหมดอายุ', actions: ['tenant.suspend_failed', 'tenant.resume_failed', 'tenant.suspend_unknown', 'tenant.resume_unknown', 'tenant.suspend_expired', 'tenant.resume_expired', 'tenant.suspend_cancel', 'tenant.resume_cancel', 'tenant.request_denied', 'tenant.approve_denied', 'tenant.reject_denied', 'tenant.cancel_denied'] },
  { label: 'ผู้ใช้ทั้งระบบ', actions: ['user.sessions_revoke', 'user.unlock', 'user.suspend', 'user.resume'] },
  { label: 'ผู้ใช้ทั้งระบบ: ไม่สำเร็จหรือถูกปฏิเสธ', actions: ['user.sessions_revoke_denied', 'user.unlock_denied', 'user.suspend_denied', 'user.resume_denied', 'user.sessions_revoke_failed', 'user.unlock_failed', 'user.suspend_failed', 'user.resume_failed'] },
  { label: 'ช่วยเหลือลูกค้า', actions: ['support.request', 'support.approve', 'support.reject', 'support.enter', 'support.exit'] },
  { label: 'เรื่องที่ลูกค้าแจ้ง', actions: ['helpdesk.reply', 'helpdesk.close', 'helpdesk.reopen', 'helpdesk.contact'] },
  { label: 'ทีมผู้ให้บริการ', actions: ['login', 'logout', 'add_staff', 'disable_staff', 'enable_staff', 'rename_staff', 'staff_permissions', 'reset_password', 'change_password', 'setup'] },
  { label: 'สร้างบริษัท / Super User (Core)', actions: ['draft_created', 'submit', 'retry', 'result', 'executed', 'approval_checked', 'cancelled', 'superseded', 'expired', 'stale_result'] },
]

const noteKindLabels: Record<string, string> = { call: 'โทรศัพท์', email: 'อีเมล', chat: 'แชต', meeting: 'ประชุม', note: 'บันทึกทั่วไป' }

// FIX3-1224-B (B-11 รอบ 3) เซิร์ฟเวอร์ส่งเฉพาะรหัสในชุดที่แปลได้ (อื่น ๆ = null) หน้าจอไม่พิมพ์รหัสดิบ: ไม่มีคำแปล = ป้ายกลาง
const labelOr = (labels: Record<string, string>, value: unknown, neutral: string) => typeof value === 'string' && Object.hasOwn(labels, value) ? labels[value] : neutral
function detailSummary(item: AuditItem) {
  const d = item.detail
  const parts: string[] = []
  if ('module' in d) parts.push(labelOr({ ...codeLabels, ...moduleLabels }, d.module, 'โมดูลอื่น'))
  if (typeof d.username === 'string') parts.push(`บัญชี ${d.username}`)
  if (Array.isArray(d.after)) parts.push(`สิทธิ์: ${d.after.length ? d.after.map((p) => labelOr(permissionLabels, p, 'สิทธิ์อื่น')).join(', ') : 'ไม่มี'}`)
  if ('operation' in d) parts.push(labelOr(operationLabels, d.operation, 'รายการอื่น'))
  if (item.outcome) parts.push(`ผล ${labelOr(draftStatusLabels, item.outcome, 'อื่น ๆ')}`)
  // company.note เก็บเพียงรหัสบันทึก (ไม่เก็บเนื้อความใน audit) แสดงช่องทางแทน
  if (item.action === 'company.note') parts.push(`ช่องทาง ${noteKindLabels[String(d.kind)] ?? 'อื่น ๆ'}`)
  else if (typeof d.note === 'string') parts.push(`“${d.note}”`)
  if (typeof d.reason === 'string') parts.push(`เหตุผล “${d.reason}”`)
  return parts.join(' · ')
}

// UIFIX2 S-N1 hideTenant: อยู่ในหน้าของบริษัทนั้นแล้ว ไม่ต้องพิมพ์ชื่อ/รหัสบริษัทซ้ำทุกแถว
export function AuditRows({ items, compact = false, hideTenant = false }: { items: AuditItem[], compact?: boolean, hideTenant?: boolean }) {
  return <ol className={compact ? 'timeline audit-list compact' : 'timeline audit-list'}>{items.map((item) => <li key={`${item.source}:${item.id}`} className="neutral">
    <span className="tl-dot" aria-hidden="true"><Icon name={item.source === 'provision' ? 'shield' : 'history'} size={12} /></span>
    <div>
      <strong>{labelOr(actionLabels, item.action, 'รายการบันทึกอื่น')}</strong>{!hideTenant && item.tenant_name && <> · {item.tenant_name}</>}
      <div className="meta">{formatDate(item.created_at, true)} · {item.staff_name}{!hideTenant && item.tenant_code && <> · <span className="code">{item.tenant_code}</span></>}
        {item.request_id && <> · รหัสอ้างอิง <span className="code">{item.request_id}</span></>}</div>
      {detailSummary(item) && <div className="note">{detailSummary(item)}</div>}
      {!compact && item.facts && item.facts.length > 0 && <details className="fold"><summary>รายละเอียดบันทึก</summary>
        <dl className="confirm-facts">{item.facts.map((fact) => <div key={fact.label}><dt>{fact.label}</dt><dd>{fact.value}</dd></div>)}</dl></details>}
    </div>
  </li>)}</ol>
}

type StaffRow = Staff & { disabled_at: string | null, password_must_change: boolean, created_at: string, last_login_at: string | null, active_sessions: number }

export function AuditPanel({ companies, onSessionEnd }: { companies: Company[], onSessionEnd: () => void }) {
  const [items, setItems] = useState<AuditItem[]>()
  const [next, setNext] = useState<string | null>(null)
  const [query, setQuery] = useState<URLSearchParams>(new URLSearchParams())
  const [staffRows, setStaffRows] = useState<StaffRow[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function load(params: URLSearchParams, cursor?: string) {
    setLoading(true)
    setError('')
    try {
      const page = new URLSearchParams(params)
      if (cursor) page.set('cursor', cursor)
      const result = await api<{ items: AuditItem[], nextCursor: string | null }>(`/audit${page.size ? `?${page}` : ''}`)
      setItems((before) => cursor && before ? [...before, ...result.items] : result.items)
      setNext(result.nextCursor)
    } catch (err) {
      fail(err, onSessionEnd, setError)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load(query)
    void api<StaffRow[]>('/staff').then(setStaffRows).catch(() => undefined)
  }, [])

  function search(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event)
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (typeof value === 'string' && value.trim()) params.set(key, value.trim())
    setQuery(params)
    void load(params)
  }

  return <section className="panel" aria-label="บันทึกการทำงาน">
    <div className="panel-head wrap"><h2>บันทึกการทำงาน</h2><span className="meta">บันทึกแบบเพิ่มอย่างเดียว ของคอนโซลและคำขอที่ส่ง Core</span></div>
    <form className="audit-filters" onSubmit={search}>
      <label className="wide">ค้นหา<input type="search" name="q" maxLength={100} placeholder="ชื่อเจ้าหน้าที่ บริษัท หรือรหัสอ้างอิงคำขอ" /></label>
      <label>แหล่ง<select name="source" defaultValue=""><option value="">ทั้งหมด</option><option value="console">คอนโซล</option><option value="provision">คำขอ Core (Super User/บริษัท)</option></select></label>
      <label>การกระทำ<select name="action" defaultValue=""><option value="">ทั้งหมด</option>
        {auditActionGroups.map((group) => <optgroup key={group.label} label={group.label}>{group.actions.map((a) => <option key={a} value={a}>{actionLabels[a]}</option>)}</optgroup>)}
      </select></label>
      <label>เจ้าหน้าที่<select name="staff" defaultValue=""><option value="">ทุกคน</option>{staffRows.map((s) => <option key={s.id} value={s.id}>{s.display_name}</option>)}</select></label>
      <label>บริษัท<select name="tenant" defaultValue=""><option value="">ทุกบริษัท</option>{companies.map((c) => <option key={c.id} value={c.id}>{c.tenant_code} · {c.tenant_name}</option>)}</select></label>
      <label>ตั้งแต่วันที่ (ค.ศ.)<input type="date" name="from" /></label>
      <label>ถึงวันที่ (ค.ศ.)<input type="date" name="to" /></label>
      <div className="actions end filter-actions">
        <button type="reset" className="btn" onClick={() => { const empty = new URLSearchParams(); setQuery(empty); void load(empty) }}>ล้างตัวกรอง</button>
        <button className="btn primary" disabled={loading}><Icon name="search" size={17} />ค้นหา</button>
      </div>
    </form>
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {/* UIFIX2 S-S2 โหลดครั้งแรกพลาด: ไม่ค้าง Skeleton ให้ปุ่มลองใหม่แทน */}
    {!items && !error && <Skeleton rows={5} />}
    {!items && error && <button type="button" className="btn" disabled={loading} onClick={() => void load(query)}><Icon name="refresh" size={16} />ลองอีกครั้ง</button>}
    {items && <p className="list-meta" aria-live="polite">{items.length ? `แสดง ${items.length} รายการ${next ? ' (มีต่อ)' : ''}` : ''}</p>}
    {items?.length === 0 && <EmptyState icon="history" title="ไม่พบบันทึกตามเงื่อนไข" hint="ลองล้างตัวกรองหรือขยายช่วงวันที่" />}
    {items && items.length > 0 && <AuditRows items={items} />}
    {next && <button className="btn block" disabled={loading} onClick={() => void load(query, next)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button>}
  </section>
}

// ---------------- เจ้าหน้าที่ ----------------

type StaffDialog =
  | { kind: 'permissions', row: StaffRow }
  | { kind: 'reset', row: StaffRow }
  | { kind: 'temporary', row: StaffRow, password: string }
  | { kind: 'disable', row: StaffRow }
  | { kind: 'enable', row: StaffRow }
  | { kind: 'rename', row: StaffRow }

export function StaffPanel({ me, csrf, onSessionEnd }: { me: Staff, csrf: string, onSessionEnd: () => void }) {
  const [rows, setRows] = useState<StaffRow[]>()
  const [dialog, setDialog] = useState<StaffDialog>()
  const [error, setError] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)
  const inflight = useRef(false)
  // CON-UIFIX M3 รหัสชั่วคราวแสดงครั้งเดียว: ต้องคัดลอกหรือยืนยันก่อนปิด · S8 ปิดกล่องแล้วคืนโฟกัสให้ปุ่มที่เปิด
  const [copied, setCopied] = useState(false)
  const [copyNote, setCopyNote] = useState<{ ok: boolean, text: string }>()
  const [leaving, setLeaving] = useState(false)
  const [addError, setAddError] = useState('')
  const opener = useRef<HTMLElement | null>(null)
  const hasDialog = Boolean(dialog)
  useEffect(() => {
    if (hasDialog) {
      if (!opener.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement
      return
    }
    const back = opener.current
    opener.current = null
    if (back?.isConnected) requestAnimationFrame(() => back.focus())
  }, [hasDialog])
  useEffect(() => { setCopied(false); setCopyNote(undefined); setLeaving(false) }, [dialog])

  function closeDialog() {
    if (dialog?.kind === 'temporary' && !copied) { setLeaving(true); return }
    setDialog(undefined)
    setDialogError('')
  }

  async function copyPassword(password: string) {
    try {
      if (!navigator.clipboard) throw new Error('no clipboard')
      await navigator.clipboard.writeText(password)
      setCopied(true)
      setLeaving(false)
      setCopyNote({ ok: true, text: 'คัดลอกรหัสผ่านแล้ว' })
    } catch {
      setCopyNote({ ok: false, text: 'คัดลอกอัตโนมัติไม่ได้ กรุณาลากคลุมรหัสด้านบนเพื่อคัดลอกเอง' })
    }
  }

  const reload = () => api<StaffRow[]>('/staff').then(setRows)
  useEffect(() => { void reload().catch((err) => fail(err, onSessionEnd, setError)) }, [])

  // UIFIX2 S-S2 onError: ผู้เรียกเลือกที่แสดงข้อผิดพลาดเอง (ฟอร์มเพิ่มเจ้าหน้าที่แสดงในฟอร์มของตัวเอง)
  async function post<T>(path: string, body: Record<string, unknown>, done: string, inDialog = true, onError?: (message: string) => void) {
    if (inflight.current) return undefined
    inflight.current = true
    setBusy(true)
    setError('')
    setAddError('')
    setDialogError('')
    setStatus('')
    try {
      const result = await api<T>(path, body, csrf)
      setStatus(done)
      await reload()
      return result
    } catch (err) {
      fail(err, onSessionEnd, onError ?? (inDialog ? setDialogError : setError))
      return undefined
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }

  async function add(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget
    const values = formValues(event)
    const permissions = (Object.keys(permissionLabels) as StaffPermission[]).filter((p) => values[`perm_${p}`] === 'on')
    const created = await post<{ id: string }>('/staff', { displayName: values.displayName, username: values.username, password: values.password }, 'เพิ่มเจ้าหน้าที่แล้ว', false, setAddError)
    if (!created) return
    form.reset()
    if (permissions.length) await post(`/staff/${created.id}/permissions`, { permissions }, 'เพิ่มเจ้าหน้าที่และตั้งสิทธิ์แล้ว', false, setAddError)
  }

  async function submitDialog(event: FormEvent<HTMLFormElement>) {
    if (!dialog) return
    const values = formValues(event)
    const { row } = dialog
    if (dialog.kind === 'permissions') {
      const permissions = (Object.keys(permissionLabels) as StaffPermission[]).filter((p) => values[p] === 'on')
      if (await post(`/staff/${row.id}/permissions`, { permissions }, `บันทึกสิทธิ์ของ ${row.display_name} แล้ว`)) setDialog(undefined)
    } else if (dialog.kind === 'reset') {
      const result = await post<{ temporaryPassword: string }>(`/staff/${row.id}/reset-password`, {}, `รีเซ็ตรหัสผ่านของ ${row.display_name} แล้ว`)
      if (result) setDialog({ kind: 'temporary', row, password: result.temporaryPassword })
    } else if (dialog.kind === 'disable') {
      if (await post(`/staff/${row.id}/disable`, {}, `ระงับบัญชี ${row.display_name} แล้ว`)) setDialog(undefined)
    } else if (dialog.kind === 'enable') {
      if (await post(`/staff/${row.id}/enable`, {}, `เปิดบัญชี ${row.display_name} แล้ว`)) setDialog(undefined)
    } else if (dialog.kind === 'rename') {
      if (await post(`/staff/${row.id}/rename`, { displayName: values.displayName }, 'แก้ชื่อแล้ว')) setDialog(undefined)
    } else {
      closeDialog()
    }
  }

  return <div className="split staff-split">
    <section className="panel">
      <div className="panel-head"><h2>เพิ่มเจ้าหน้าที่</h2></div>
      <form onSubmit={(event) => void add(event)}>
        <label>ชื่อเจ้าหน้าที่<input name="displayName" required maxLength={120} /></label>
        <label>ชื่อผู้ใช้<input name="username" required maxLength={80} autoComplete="off" /></label>
        <label>รหัสผ่านเริ่มต้น<input name="password" type="password" required minLength={12} maxLength={256} autoComplete="new-password" />
          <span className="hint">อย่างน้อย 12 ตัวอักษร แจ้งเจ้าหน้าที่ทางช่องทางที่ปลอดภัย</span></label>
        <fieldset className="perm-set"><legend>สิทธิ์เพิ่ม (ไม่บังคับ)</legend>
          {(Object.keys(permissionLabels) as StaffPermission[]).map((p) => <label key={p} className="check"><input type="checkbox" name={`perm_${p}`} />{permissionLabels[p]}</label>)}
        </fieldset>
        {addError && <Alert tone="error" onClose={() => setAddError('')}>{addError}</Alert>}
        <button className="btn primary block" disabled={busy}><Icon name="plus" size={17} />เพิ่มเจ้าหน้าที่</button>
      </form>
    </section>
    <section className="panel">
      <div className="panel-head"><h2>บัญชีเจ้าหน้าที่</h2><span className="meta">{rows?.length ?? 0} บัญชี</span></div>
      {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
      {status && <Alert tone="success" onClose={() => setStatus('')}>{status}</Alert>}
      {!rows && <Skeleton rows={4} />}
      <ul className="rows staff-rows">{rows?.map((row) => {
        const self = row.id === me.id
        return <li key={row.id} className={row.disabled_at ? 'is-disabled' : undefined}>
          <span className="avatar" aria-hidden="true"><Icon name="user" size={18} /></span>
          <div className="row-main">
            <div className="row-title"><strong>{row.display_name}</strong>
              {row.role === 'owner' ? <span className="role owner">เจ้าของ</span> : row.disabled_at ? <span className="role off">ระงับแล้ว</span> : <span className="role">เจ้าหน้าที่</span>}
              {row.password_must_change && !row.disabled_at && <Chip tone="pending">รอตั้งรหัสใหม่</Chip>}
              {self && <span className="meta">(คุณ)</span>}
            </div>
            <div className="meta">{row.username} · เข้าสู่ระบบล่าสุด {row.last_login_at ? formatDate(row.last_login_at, true) : 'ยังไม่เคย'}{row.active_sessions ? ` · ออนไลน์ ${row.active_sessions} เซสชัน` : ''}</div>
            {(row.permissions?.length ?? 0) > 0 && <div className="role-list">{row.permissions!.map((p) => <span key={p} className="role-tag">{permissionLabels[p] ?? p}</span>)}</div>}
          </div>
          <div className="actions wrap">
            {!row.disabled_at && <button className="btn" disabled={busy} aria-label={`แก้สิทธิ์ ${row.display_name}`} onClick={() => setDialog({ kind: 'permissions', row })}>กำหนดสิทธิ์</button>}
            <button className="btn" disabled={busy} aria-label={`แก้ชื่อ ${row.display_name}`} onClick={() => setDialog({ kind: 'rename', row })}>แก้ชื่อ</button>
            {row.role === 'staff' && !row.disabled_at && <>
              <button className="btn" disabled={busy} aria-label={`รีเซ็ตรหัสผ่าน ${row.display_name}`} onClick={() => setDialog({ kind: 'reset', row })}><Icon name="key" size={16} />รีเซ็ตรหัส</button>
              <button className="btn danger-outline" disabled={busy} aria-label={`ระงับ ${row.display_name}`} onClick={() => setDialog({ kind: 'disable', row })}>ระงับ</button>
            </>}
            {row.role === 'staff' && row.disabled_at && <button className="btn primary" disabled={busy} aria-label={`เปิดบัญชี ${row.display_name}`} onClick={() => setDialog({ kind: 'enable', row })}>เปิดบัญชี</button>}
          </div>
        </li>
      })}</ul>
    </section>
    {dialog && <dialog ref={(element) => { if (element && !element.open) element.showModal() }} aria-labelledby="staff-dialog-title"
      onCancel={(event) => { event.preventDefault(); if (!busy) closeDialog() }}>
      <form onSubmit={(event) => void submitDialog(event)}>
        <div className="dialog-head">
          <span className={dialog.kind === 'disable' || dialog.kind === 'reset' ? 'dialog-icon danger' : 'dialog-icon'}><Icon name={dialog.kind === 'reset' || dialog.kind === 'temporary' ? 'key' : dialog.kind === 'disable' ? 'alert' : 'users'} size={20} /></span>
          <div><h2 id="staff-dialog-title">{{
            permissions: 'สิทธิ์เจ้าหน้าที่', reset: 'รีเซ็ตรหัสผ่าน', temporary: 'รหัสผ่านชั่วคราว', disable: 'ระงับบัญชี', enable: 'เปิดบัญชี', rename: 'แก้ชื่อเจ้าหน้าที่',
          }[dialog.kind]}</h2><p className="dialog-context"><b>{dialog.row.display_name}</b> · {dialog.row.username}</p></div>
        </div>
        {dialog.kind === 'permissions' && <fieldset className="perm-set"><legend>สิทธิ์เพิ่มจากงานเจ้าหน้าที่ทั่วไป</legend>
          {(Object.keys(permissionLabels) as StaffPermission[]).map((p) => <label key={p} className="check">
            <input type="checkbox" name={p} defaultChecked={dialog.row.permissions?.includes(p)} />
            <span>{permissionLabels[p]}<span className="hint">{permissionHints[p]}</span></span>
          </label>)}
          <p className="hint">ถอนสิทธิ์แล้วมีผลกับคำขอถัดไปทันที เก็บในบันทึกการทำงานพร้อมค่าก่อน/หลัง</p>
        </fieldset>}
        {dialog.kind === 'reset' && <div className="callout warn"><Icon name="alert" /><span><strong>ระบบจะสุ่มรหัสผ่านชั่วคราวและแสดงครั้งเดียว</strong>
          <p>เซสชันทั้งหมดของเจ้าหน้าที่คนนี้จะถูกยกเลิกทันที และต้องตั้งรหัสผ่านใหม่เมื่อเข้าสู่ระบบครั้งถัดไป</p></span></div>}
        {dialog.kind === 'temporary' && <>
          <div className="callout warn"><Icon name="alert" /><span><strong>รหัสผ่านนี้แสดงครั้งเดียว</strong>
            <p>ปิดหน้าต่างนี้แล้วจะดูรหัสผ่านนี้ซ้ำไม่ได้อีก กรุณาคัดลอกและส่งให้เจ้าหน้าที่ทางช่องทางที่ปลอดภัย (ระบบไม่เก็บรหัสนี้ไว้ในบันทึก)</p></span></div>
          <div className="temp-password"><code data-private="true">{dialog.password}</code>
            <button type="button" className={copied ? 'btn' : 'btn primary'} onClick={() => void copyPassword(dialog.password)}><Icon name={copied ? 'check' : 'copy'} size={16} />{copied ? 'คัดลอกแล้ว' : 'คัดลอก'}</button></div>
          {copyNote && <p className={copyNote.ok ? 'copy-note ok' : 'copy-note bad'} role="status" aria-live="polite">{copyNote.text}</p>}
          {leaving && <div className="callout warn" role="alert" data-testid="temp-password-leave"><Icon name="alert" /><span><strong>ปิดหน้าต่างโดยยังไม่ได้คัดลอกรหัสผ่านชั่วคราว?</strong>
            <p>รหัสผ่านนี้แสดงครั้งเดียว ปิดแล้วจะดูซ้ำไม่ได้อีก (ต้องรีเซ็ตใหม่)</p></span></div>}
        </>}
        {dialog.kind === 'disable' && <div className="callout warn"><Icon name="alert" /><span><strong>บัญชีที่ระงับจะเข้าสู่ระบบไม่ได้</strong>
          <p>เซสชันที่เปิดอยู่ (รวมการเข้าช่วยเหลือบริษัท) สิ้นสุดทันที เปิดบัญชีคืนได้ภายหลัง</p></span></div>}
        {dialog.kind === 'enable' && <p className="hint">เจ้าหน้าที่เข้าสู่ระบบด้วยรหัสผ่านเดิมได้อีกครั้ง สิทธิ์เพิ่มคงเดิม</p>}
        {dialog.kind === 'rename' && <label>ชื่อเจ้าหน้าที่<input name="displayName" required maxLength={120} defaultValue={dialog.row.display_name} /></label>}
        {dialogError && <Alert tone="error">{dialogError}</Alert>}
        {dialog.kind === 'temporary' ? <div className="actions end">
          {leaving
            ? <>
              <button key="back" type="button" className="btn primary" autoFocus onClick={() => setLeaving(false)}>กลับไปคัดลอก</button>
              <button key="leave" type="button" className="btn danger-outline" onClick={() => { setDialog(undefined); setDialogError('') }}>ปิดโดยไม่คัดลอก</button>
            </>
            : <button key="close" className={copied ? 'btn primary' : 'btn'}>ปิด</button>}
        </div> : <div className="actions end">
          <button type="button" className="btn" disabled={busy} onClick={closeDialog}>ยกเลิก</button>
          <button className={dialog.kind === 'disable' || dialog.kind === 'reset' ? 'btn danger' : 'btn primary'} disabled={busy}>{busy ? 'กำลังบันทึก…' : {
            permissions: 'บันทึกสิทธิ์', reset: 'รีเซ็ตรหัสผ่าน', disable: 'ระงับบัญชี', enable: 'เปิดบัญชี', rename: 'บันทึกชื่อ',
          }[dialog.kind]}</button>
        </div>}
      </form>
    </dialog>}
  </div>
}

// ---------------- รหัสผ่าน ----------------

function PasswordFields() {
  return <>
    <label>รหัสผ่านปัจจุบัน<input name="currentPassword" type="password" required maxLength={256} autoComplete="current-password" /></label>
    <label>รหัสผ่านใหม่<input name="newPassword" type="password" required minLength={12} maxLength={256} autoComplete="new-password" />
      <span className="hint">อย่างน้อย 12 ตัวอักษร และต้องไม่ซ้ำรหัสเดิม</span></label>
    <label>ยืนยันรหัสผ่านใหม่<input name="confirmPassword" type="password" required minLength={12} maxLength={256} autoComplete="new-password" /></label>
  </>
}

async function changePassword(event: FormEvent<HTMLFormElement>, csrf: string) {
  const values = formValues(event)
  if (values.newPassword !== values.confirmPassword) throw new Error('รหัสผ่านใหม่สองช่องไม่ตรงกัน')
  await api('/password', { currentPassword: values.currentPassword, newPassword: values.newPassword }, csrf)
}

export function PasswordDialog({ csrf, onClose, onSessionEnd }: { csrf: string, onClose: (changed: boolean) => void, onSessionEnd: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  useRestoreFocus() // UIFIX2 S-M5
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} aria-labelledby="password-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(false) }}>
    <form onSubmit={(event) => {
      setBusy(true)
      setError('')
      void changePassword(event, csrf).then(() => onClose(true)).catch((err) => fail(err, onSessionEnd, setError)).finally(() => setBusy(false))
    }}>
      <div className="dialog-head"><span className="dialog-icon"><Icon name="key" size={20} /></span>
        <div><h2 id="password-title">เปลี่ยนรหัสผ่าน</h2><p className="dialog-context">เซสชันอื่นของคุณจะถูกออกจากระบบ</p></div></div>
      <PasswordFields />
      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end"><button type="button" className="btn" disabled={busy} onClick={() => onClose(false)}>ยกเลิก</button>
        <button className="btn primary" disabled={busy}>{busy ? 'กำลังบันทึก…' : 'เปลี่ยนรหัสผ่าน'}</button></div>
    </form>
  </dialog>
}

// หลังเจ้าของรีเซ็ตรหัส: ต้องตั้งรหัสใหม่ก่อนเข้าคอนโซล (backend กันทุกเส้นทางอื่นด้วย)
export function ForcePasswordChange({ staff, csrf, onDone, onLogout }: { staff: Staff, csrf: string, onDone: () => void, onLogout: () => void }) {
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  return <main className="gate">
    <section className="gate-card">
      <Brand />
      <h1>ตั้งรหัสผ่านใหม่</h1>
      <p className="lead">{staff.display_name} · เจ้าของคอนโซลรีเซ็ตรหัสผ่านของคุณ กรุณาตั้งรหัสใหม่ก่อนใช้งาน (ใช้รหัสชั่วคราวเป็นรหัสผ่านปัจจุบัน)</p>
      <form onSubmit={(event) => {
        setBusy(true)
        setError('')
        void changePassword(event, csrf).then(onDone).catch((err) => {
          if (err instanceof ApiError && err.status === 401) onLogout()
          else setError(err instanceof Error ? err.message : 'ตั้งรหัสผ่านไม่สำเร็จ')
        }).finally(() => setBusy(false))
      }}>
        <PasswordFields />
        {error && <Alert tone="error">{error}</Alert>}
        <button className="btn primary block" disabled={busy}>{busy ? 'กำลังบันทึก…' : 'ตั้งรหัสผ่านใหม่'}</button>
      </form>
      <button className="btn ghost block" disabled={busy} onClick={() => void api('/logout', {}, csrf).finally(onLogout)}><Icon name="logout" size={17} />ออกจากระบบ</button>
    </section>
  </main>
}
