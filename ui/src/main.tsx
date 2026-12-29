import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import type { Staff } from '../../src/auth.ts'
import type { Company } from '../../src/entitlements.ts'
import { Alert, ApiError, EmptyState, Icon, Skeleton, api, formValues } from './common.tsx'
import { ProvisionPanel } from './provisioning.tsx'
import { SupportPage } from './support.tsx'
import { AuditPanel, ForcePasswordChange, PasswordDialog, StaffPanel } from './admin.tsx'
import {
  ApprovalsPage, CompaniesPage, CompanyPage, OverviewPage, PageHeader, PermissionGuide, SystemPage, UserPage, UsersPage, canReadUsers, canSupport, type ConsoleCtx,
} from './console.tsx'
import { ContactSettingsPage, HelpdeskPage, canHelpdesk } from './helpdesk.tsx' // HELP-CONTACT
import { ErrorsPage, canReadErrors } from './ops.tsx' // SVC-OPS-1229 แพ็ก 3
import { BillingPage, canReadBilling } from './billing.tsx' // SVC-OPS-1229 แพ็ก 5
import { NoticePage, canReadNotice } from './notice.tsx' // SVC-OPS-1229 แพ็ก 5
import { ExitDuePage, canReadExit } from './exit.tsx'
import { ApproversPage, canReadApprovers } from './approvers.tsx' // SVC-OPS-APPROVER
import { Gate, Sidebar, type NavGroup } from './shell.tsx'
import './style.css'

type Session = { staff: null, setup: boolean } | { staff: Staff, csrf: string }

function Credentials({ add = false }: { add?: boolean }) {
  return <>
    {add && <label>ชื่อเจ้าหน้าที่<input name="displayName" required maxLength={120} /></label>}
    <label>ชื่อผู้ใช้<input name="username" required maxLength={80} autoComplete={add ? 'off' : 'username'} /></label>
    <label>รหัสผ่าน<input name="password" type="password" required minLength={add ? 12 : undefined} maxLength={256} autoComplete={add ? 'new-password' : 'current-password'} />
      {add && <span className="hint">อย่างน้อย 12 ตัวอักษร</span>}</label>
  </>
}

function App() {
  const [session, setSession] = useState<Session>()
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  function reloadSession() {
    return api<Session>('/session').then(setSession)
  }

  useEffect(() => { void reloadSession().catch(() => setError('เชื่อมต่อคอนโซลไม่ได้')) }, [])

  async function signIn(event: FormEvent<HTMLFormElement>) {
    if (!session || session.staff) return
    const body = formValues(event)
    setBusy(true)
    setError('')
    try {
      setSession(await api<Session>(session.setup ? '/setup' : '/login', body))
    } catch (err) {
      setError(err instanceof Error ? err.message : 'เข้าสู่ระบบไม่สำเร็จ')
    } finally {
      setBusy(false)
    }
  }

  if (session?.staff?.password_must_change) {
    return <ForcePasswordChange staff={session.staff} csrf={session.csrf} onDone={() => void reloadSession()} onLogout={() => setSession({ staff: null, setup: false })} />
  }
  if (session?.staff) {
    return <Console staff={session.staff} csrf={session.csrf} onSessionEnd={() => setSession({ staff: null, setup: false })} />
  }

  return <Gate>
      {session ? <>
        <h1>{session.setup ? 'ตั้งค่าบัญชีเจ้าของ' : 'เข้าสู่ระบบเจ้าหน้าที่'}</h1>
        <p className="lead">{session.setup ? 'สร้างบัญชีเจ้าของคนแรกของคอนโซล ต้องใช้โทเคนตั้งค่าจากผู้ดูแลระบบ' : 'คอนโซลสำหรับเจ้าหน้าที่ผู้ให้บริการ Dooldoo'}</p>
        <form onSubmit={(event) => void signIn(event)}>
          <Credentials add={session.setup} />
          {session.setup && <label>โทเคนตั้งค่า<input name="token" type="password" required autoComplete="off" /></label>}
          {error && <Alert tone="error">{error}</Alert>}
          <button className="btn primary block" disabled={busy}>{busy ? 'กำลังดำเนินการ…' : session.setup ? 'สร้างบัญชีเจ้าของ' : 'เข้าสู่ระบบ'}</button>
        </form>
      </> : error ? <>
        <h1>เชื่อมต่อไม่ได้</h1>
        <Alert tone="error">{error}</Alert>
        <button className="btn block" onClick={() => void reloadSession().then(() => setError('')).catch(() => setError('เชื่อมต่อคอนโซลไม่ได้'))}>โหลดใหม่</button>
      </> : <Skeleton rows={3} />}
  </Gate>
}

type Route = { page: string, id: string, tab: string, params: URLSearchParams }

function parseRoute(hash: string): Route {
  const [path, query = ''] = hash.replace(/^#\/?/, '').split('?')
  const [page = 'overview', id = '', tab = ''] = path.split('/').map((part) => decodeURIComponent(part))
  return { page: page || 'overview', id, tab, params: new URLSearchParams(query) }
}

function useRoute() {
  const [route, setRoute] = useState(() => parseRoute(location.hash))
  useEffect(() => {
    const onChange = () => setRoute(parseRoute(location.hash))
    window.addEventListener('hashchange', onChange)
    return () => window.removeEventListener('hashchange', onChange)
  }, [])
  return route
}

// เปลือกคอนโซล สีและฟอนต์ชุดเดียวกับ Dooldoo หลัก (shell.tsx): แถบข้างจัดกลุ่ม งานประจำ / ลูกค้า / ระบบและทีม · เส้นทางแบบ hash (#/companies/<id>/<แท็บ>)
function Console({ staff, csrf, onSessionEnd }: { staff: Staff, csrf: string, onSessionEnd: () => void }) {
  const route = useRoute()
  const [badges, setBadges] = useState<{ approvals: number, support: number }>({ approvals: 0, support: 0 })
  const [helpdeskCount, setHelpdeskCount] = useState(0) // HELP-CONTACT เรื่องที่รอเจ้าหน้าที่ตอบ
  const [notice, setNotice] = useState('')
  const [passwordOpen, setPasswordOpen] = useState(false)
  const [companies, setCompanies] = useState<Company[]>()
  const owner = staff.role === 'owner'
  const content = useRef<HTMLElement>(null)

  const refreshBadges = useCallback(() => {
    void api<{ approvals: number, support: number }>('/console/badges').then(setBadges).catch((err) => {
      if (err instanceof ApiError && err.status === 401) onSessionEnd()
    })
    if (canHelpdesk(staff)) void api<{ open: number }>('/helpdesk/badge').then((b) => setHelpdeskCount(b.open)).catch(() => undefined) // HELP-CONTACT
  }, [onSessionEnd])
  useEffect(() => {
    refreshBadges()
    const timer = setInterval(refreshBadges, 60_000)
    return () => clearInterval(timer)
  }, [refreshBadges])
  // เปลี่ยนหน้า: ล้างข้อความ เลื่อนขึ้นบน ย้ายโฟกัสไปเนื้อหา (ผู้ใช้คีย์บอร์ด/โปรแกรมอ่านจอรู้ว่าหน้าเปลี่ยน)
  const lastPage = useRef(`${route.page}/${route.id}`)
  useEffect(() => {
    const key = `${route.page}/${route.id}`
    if (key === lastPage.current) return
    lastPage.current = key
    setNotice('')
    refreshBadges()
    window.scrollTo({ top: 0 })
    content.current?.focus({ preventScroll: true })
  }, [route.page, route.id])
  useEffect(() => {
    if (route.page === 'audit' && owner && !companies) void api<{ companies: Company[] }>('/dashboard').then((d) => setCompanies(d.companies)).catch(() => setCompanies([]))
  }, [route.page])

  const ctx = useMemo<ConsoleCtx>(() => ({
    staff, csrf, onSessionEnd, refreshBadges, notify: setNotice, go: (hash: string) => { location.hash = hash },
  }), [staff, csrf, onSessionEnd, refreshBadges])

  async function logout() {
    try {
      await api('/logout', {}, csrf)
    } finally {
      onSessionEnd()
    }
  }

  const groups: NavGroup[] = [
    { label: 'งานประจำ', items: [
      { id: 'overview', label: 'ภาพรวม', icon: 'home' },
      { id: 'approvals', label: 'รออนุมัติ', icon: 'inbox', count: badges.approvals },
      // UIFIX2 S-S3 เมนูช่วยเหลือลูกค้าแสดงเฉพาะผู้มีสิทธิ์ support / support_approver (แบบเดียวกับเมนูผู้ใช้ทั้งระบบ)
      ...(canSupport(staff) ? [{ id: 'support', label: 'ช่วยเหลือลูกค้า', icon: 'lifebuoy' as const, count: badges.support }] : []),
      // HELP-CONTACT เรื่องที่ลูกค้าแจ้ง (เจ้าของ/สิทธิ์ support) ตัวนับ = รอเจ้าหน้าที่ตอบ
      ...(canHelpdesk(staff) ? [{ id: 'helpdesk', label: 'เรื่องที่ลูกค้าแจ้ง', icon: 'chat' as const, count: helpdeskCount }] : []),
    ] },
    { label: 'ลูกค้า', items: [
      { id: 'companies', label: 'บริษัทลูกค้า', icon: 'building' },
      ...(canReadUsers(staff) ? [{ id: 'users', label: 'ผู้ใช้ทั้งระบบ', icon: 'users' as const }] : []),
      ...(canReadBilling(staff) ? [{ id: 'billing', label: 'แพ็กเกจและการชำระ', icon: 'chart' as const }] : []), // SVC-OPS-1229 แพ็ก 5
      ...(canReadNotice(staff) ? [{ id: 'notice', label: 'ประกาศถึงลูกค้า', icon: 'note' as const }] : []), // SVC-OPS-1229 แพ็ก 5
      ...(canReadExit(staff) ? [{ id: 'exit', label: 'บริษัทครบกำหนดเก็บข้อมูล', icon: 'clock' as const }] : []), // SVC-OPS-1229 แพ็ก 6
      ...(owner ? [{ id: 'provision', label: 'สร้างบริษัท / Super User', icon: 'shield' as const }] : []),
      ...(canReadApprovers(staff) ? [{ id: 'approvers', label: 'ผู้อนุมัติ', icon: 'key' as const }] : []), // SVC-OPS-APPROVER
    ] },
    { label: 'ระบบและทีม', items: [
      ...(owner ? [{ id: 'audit', label: 'บันทึกตรวจสอบ', icon: 'list' as const }, { id: 'team', label: 'ทีมผู้ให้บริการ', icon: 'key' as const }] : []),
      ...(owner ? [{ id: 'contact', label: 'ช่องทางติดต่อ', icon: 'phone' as const }] : []), // HELP-CONTACT
      { id: 'system', label: 'สถานะระบบ', icon: 'server' },
      ...(canReadErrors(staff) ? [{ id: 'errors', label: 'ข้อผิดพลาดของระบบ', icon: 'alert' as const }] : []), // SVC-OPS-1229 แพ็ก 3
    ] },
  ]
  const known = groups.flatMap((g) => g.items.map((i) => i.id))
  const page = known.includes(route.page) ? route.page : 'missing'

  return <div className="app">
    <a className="skip" href="#content" onClick={(event) => { event.preventDefault(); content.current?.focus() }}>ข้ามไปยังเนื้อหา</a>
    <Sidebar groups={groups} page={page} staff={staff} onPassword={() => setPasswordOpen(true)} onLogout={() => void logout()} />
    <main className="main" id="content" tabIndex={-1} ref={content}>
      <div className="main-inner">
        {notice && <div className="notice"><Alert tone="success" onClose={() => setNotice('')}>{notice}</Alert></div>}
        {page === 'overview' && <OverviewPage ctx={ctx} />}
        {page === 'approvals' && <ApprovalsPage ctx={ctx} />}
        {page === 'support' && <>
          <PageHeader title="ช่วยเหลือลูกค้า" purpose="คิวคำขอเข้าช่วยเหลือ เซสชันที่กำลังเปิดอยู่ และประวัติ เริ่มขอเข้าได้จากแท็บ ช่วยเหลือ ของแต่ละบริษัท"
            action={<a className="btn" href="#/companies"><Icon name="building" size={16} />เลือกบริษัท</a>} />
          <SupportPage onSessionEnd={onSessionEnd} />
        </>}
        {page === 'companies' && (route.id ? <CompanyPage key={route.id} ctx={ctx} id={route.id} tab={route.tab} /> : <CompaniesPage ctx={ctx} />)}
        {page === 'users' && (route.id ? <UserPage key={route.id} ctx={ctx} id={route.id} /> : <UsersPage key={route.params.get('q') ?? ''} ctx={ctx} q={route.params.get('q') ?? ''} />)}
        {page === 'provision' && owner && <>
          <PageHeader title="สร้างบริษัท / Super User" purpose="ร่างคำขอสร้างบริษัทหรือเปลี่ยน Super User แล้วส่งให้ผู้อนุมัติยืนยันที่ Core (ขั้นตอนเดิม ไม่อนุมัติในคอนโซล)" />
          <ProvisionPanel csrf={csrf} onSessionEnd={onSessionEnd} />
        </>}
        {page === 'audit' && owner && <>
          <PageHeader title="บันทึกตรวจสอบ" purpose="ใครทำอะไร กับบริษัทไหน เมื่อไร กรองตามบริษัท เจ้าหน้าที่ การกระทำ หรือช่วงวันที่" />
          {companies ? <AuditPanel companies={companies} csrf={csrf} onSessionEnd={onSessionEnd} /> : <Skeleton rows={5} />}
        </>}
        {page === 'team' && owner && <>
          <PageHeader title="ทีมผู้ให้บริการ" purpose="เพิ่มเจ้าหน้าที่ กำหนดสิทธิ์ และรีเซ็ตรหัสผ่านแบบรหัสชั่วคราว" />
          <PermissionGuide />
          <StaffPanel me={staff} csrf={csrf} onSessionEnd={onSessionEnd} />
        </>}
        {page === 'system' && <SystemPage ctx={ctx} />}
        {page === 'errors' && <ErrorsPage ctx={ctx} />}{/* SVC-OPS-1229 แพ็ก 3 */}
        {page === 'billing' && <BillingPage ctx={ctx} id={route.id} />}{/* SVC-OPS-1229 แพ็ก 5 */}
        {page === 'notice' && <NoticePage ctx={ctx} />}{/* SVC-OPS-1229 แพ็ก 5 */}
        {page === 'exit' && <ExitDuePage ctx={ctx} />}{/* SVC-OPS-1229 แพ็ก 6 */}
        {page === 'approvers' && <ApproversPage ctx={ctx} />}{/* SVC-OPS-APPROVER */}
        {page === 'helpdesk' && <HelpdeskPage key={`${route.id}|${route.params.get('tenant') ?? ''}`} ctx={ctx} id={route.id} params={route.params} />}
        {page === 'contact' && owner && <ContactSettingsPage ctx={ctx} />}
        {page === 'missing' && <>
          <PageHeader title="ไม่พบหน้านี้" purpose="ลิงก์อาจเก่า หรือคุณยังไม่มีสิทธิ์ใช้หน้านี้" />
          <section className="panel"><EmptyState icon="info" title="กลับไปที่ภาพรวม" hint="เลือกเมนูจากแถบด้านซ้าย" /><div className="actions end"><a className="btn primary" href="#/overview">ไปหน้าภาพรวม</a></div></section>
        </>}
      </div>
    </main>
    {passwordOpen && <PasswordDialog csrf={csrf} onSessionEnd={onSessionEnd} onClose={(changed) => { setPasswordOpen(false); if (changed) setNotice('เปลี่ยนรหัสผ่านแล้ว') }} />}
  </div>
}

createRoot(document.getElementById('root')!).render(<App />)
