import { useEffect, useState, type FormEvent, type ReactNode } from 'react'
import { createRoot } from 'react-dom/client'
import type { Staff } from '../../src/auth.ts'
import type { AccessRequest, Company, History } from '../../src/entitlements.ts'
import { moduleCodes as codes, modules as labels, type ModuleCode } from '../../src/modules.ts'
import { Alert, ApiError, Brand, Chip, EmptyState, Icon, Skeleton, api, formValues, icons } from './common.tsx'
import { TenantMembers } from './members.tsx'
import { ProvisionPanel } from './provisioning.tsx'
import './style.css'

const timestamp = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short' })
type Session = { staff: null, setup: boolean } | { staff: Staff, csrf: string }
type StaffRow = Staff & { disabled_at: string | null }
type Dashboard = { companies: Company[], requests: AccessRequest[] }
type Operation = { path: string, body: Record<string, string>, title: string, context: ReactNode, cascade?: boolean, danger?: boolean, hint: string }
type Tab = 'companies' | 'requests' | 'provision' | 'staff'

const shortLabels: Record<ModuleCode, string> = { hr: 'HR', payroll: 'เงินเดือน', transportation: 'ขนส่ง' }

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

  if (session?.staff) {
    return <Console staff={session.staff} csrf={session.csrf} onSessionEnd={() => setSession({ staff: null, setup: false })} />
  }

  return <main className="gate">
    <section className="gate-card">
      <Brand />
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
    </section>
  </main>
}

function Console({ staff, csrf, onSessionEnd }: { staff: Staff, csrf: string, onSessionEnd: () => void }) {
  const [tab, setTab] = useState<Tab>('companies')
  const [data, setData] = useState<Dashboard>()
  const [staffRows, setStaffRows] = useState<StaffRow[]>()
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState('')
  const [detailTab, setDetailTab] = useState<'modules' | 'members'>('modules')
  const [history, setHistory] = useState<{ id: string, rows: History[] }>()
  const [historyLoading, setHistoryLoading] = useState(false)
  const [operation, setOperation] = useState<Operation>()
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [busy, setBusy] = useState(false)

  function fail(err: unknown) {
    if (err instanceof ApiError && err.status === 401) onSessionEnd()
    else setError(err instanceof Error ? err.message : 'ดำเนินการไม่สำเร็จ')
  }

  async function reload() {
    const next = await api<Dashboard>('/dashboard')
    setData(next)
    setSelected((id) => next.companies.some((company) => company.id === id) ? id : next.companies[0]?.id ?? '')
    if (staff.role === 'owner') setStaffRows(await api<StaffRow[]>('/staff'))
  }

  useEffect(() => { void reload().catch(fail) }, [])

  async function act(path: string, body: Record<string, unknown>, after?: () => void) {
    setBusy(true)
    setError('')
    setStatus('')
    try {
      await api(path, body, csrf)
      if (path === '/logout') return onSessionEnd()
      after?.()
      setOperation(undefined)
      setHistory(undefined)
      setStatus('บันทึกแล้ว')
      await reload()
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  function loadHistory(id: string) {
    setError('')
    setHistoryLoading(true)
    void api<History[]>(`/companies/${id}/history`).then((rows) => setHistory({ id, rows })).catch(fail).finally(() => setHistoryLoading(false))
  }

  const company = data?.companies.find((item) => item.id === selected)
  const needle = search.trim().toLowerCase()
  const matches = data?.companies.filter((item) => `${item.tenant_code} ${item.tenant_name}`.toLowerCase().includes(needle))
  const pending = (tenantId: string, code: ModuleCode) => data?.requests.some((request) => request.tenant_id === tenantId && request.module_code === code) === true
  const pendingCount = data?.requests.length

  const nav: { id: Tab, label: string, icon: keyof typeof icons, count?: number, alert?: boolean }[] = [
    { id: 'companies', label: 'บริษัท', icon: 'building', count: data?.companies.length },
    { id: 'requests', label: 'คำขอเปิดใช้', icon: 'inbox', count: pendingCount, alert: !!pendingCount },
    ...(staff.role === 'owner' ? [{ id: 'provision' as const, label: 'Super User', icon: 'shield' as const }] : []),
    ...(staff.role === 'owner' ? [{ id: 'staff' as const, label: 'เจ้าหน้าที่', icon: 'users' as const, count: staffRows?.length }] : []),
  ]

  return <div className="shell">
    <a className="skip" href="#content">ข้ามไปยังเนื้อหา</a>
    <header className="topbar">
      <Brand />
      <div className="account">
        <span className="avatar" aria-hidden="true"><Icon name="user" size={18} /></span>
        <span className="account-text"><strong>{staff.display_name}</strong><small>{staff.role === 'owner' ? 'เจ้าของ' : 'เจ้าหน้าที่'}</small></span>
        <button className="btn ghost" disabled={busy} onClick={() => void act('/logout', {})}><Icon name="logout" size={17} /><span>ออกจากระบบ</span></button>
      </div>
    </header>
    <div className="frame">
      <nav aria-label="ส่วนงาน" className="nav">
        {nav.map((item) => <button key={item.id} className="nav-item" aria-current={tab === item.id ? 'page' : undefined} onClick={() => setTab(item.id)}>
          <Icon name={item.icon} /><span>{item.label}</span>
          {item.count !== undefined && <span className={item.alert ? 'count alert' : 'count'}>{item.count}</span>}
        </button>)}
      </nav>
      <main className="content" id="content" tabIndex={-1}>
        {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
        {status && <Alert tone="success" onClose={() => setStatus('')}>{status}</Alert>}
        {!data && error && <EmptyState icon="alert" title="โหลดข้อมูลไม่สำเร็จ" hint="ตรวจการเชื่อมต่อแล้วลองใหม่อีกครั้ง" />}
        {!data && !error && <Skeleton rows={6} />}

        {tab === 'companies' && data && <div className="split">
          <section className="panel list-panel" aria-label="รายชื่อบริษัท">
            <div className="search"><Icon name="search" size={17} />
              <input type="search" aria-label="ค้นหาบริษัท" value={search} placeholder="ค้นหาชื่อหรือรหัสบริษัท" onChange={(e) => setSearch(e.target.value)} /></div>
            <p className="list-meta" aria-live="polite">{needle ? `พบ ${matches?.length ?? 0} จาก ${data.companies.length} บริษัท` : `${data.companies.length} บริษัท`}</p>
            {matches?.length === 0 && <EmptyState icon="search" title={data.companies.length ? 'ไม่พบบริษัท' : 'ยังไม่มีบริษัท'} hint={data.companies.length ? 'ลองค้นด้วยชื่อหรือรหัสอื่น' : undefined} />}
            <ul className="company-list">
              {matches?.map((item) => <li key={item.id}><button aria-pressed={item.id === selected} onClick={() => { setSelected(item.id); setHistory(undefined); setOperation(undefined) }}>
                <strong>{item.tenant_name}</strong>
                <span className="code">{item.tenant_code}</span>
                <span className="mini">{codes.map((code) => <span key={code} className={item.modules[code] === true ? 'mini-chip allowed' : pending(item.id, code) ? 'mini-chip pending' : 'mini-chip'}>{shortLabels[code]}</span>)}</span>
              </button></li>)}
            </ul>
          </section>

          {company ? <section className="panel detail" aria-label={`สิทธิ์โมดูลของ ${company.tenant_name}`}>
            <div className="detail-head">
              <div><h2>{company.tenant_name}</h2><p className="code">{company.tenant_code}</p></div>
              <button className="btn" disabled={historyLoading} onClick={() => loadHistory(company.id)}><Icon name="history" size={17} />{historyLoading ? 'กำลังโหลด…' : history?.id === company.id ? 'โหลดประวัติใหม่' : 'ดูประวัติ'}</button>
            </div>
            <div className="seg detail-tabs" role="tablist" aria-label="ข้อมูลบริษัท">
              <button role="tab" aria-selected={detailTab === 'modules'} onClick={() => setDetailTab('modules')}>สิทธิ์โมดูล</button>
              <button role="tab" aria-selected={detailTab === 'members'} onClick={() => setDetailTab('members')}>ผู้ใช้ในบริษัท</button>
            </div>
            {detailTab === 'members' && <TenantMembers tenantId={company.id} companyName={company.tenant_name} onSessionEnd={onSessionEnd} />}
            {detailTab === 'modules' && <>
            <h3 className="section-title">สิทธิ์โมดูล</h3>
            <ul className="modules">{codes.map((code) => {
              const granted = company.modules[code] === true
              const waiting = !granted && pending(company.id, code)
              const title = granted ? 'ถอนสิทธิ์' : 'อนุญาต'
              return <li key={code}>
                <div className="module-name"><strong>{labels[code]}</strong>
                  {code === 'payroll' && !granted && company.modules.hr !== true && <small>ต้องอนุญาต HR ก่อน</small>}
                  {waiting && <small>บริษัทส่งคำขอไว้ · ตอบได้ที่แท็บคำขอเปิดใช้</small>}
                </div>
                <Chip tone={granted ? 'allowed' : waiting ? 'pending' : 'denied'}>{granted ? 'อนุญาต' : waiting ? 'รออนุมัติ' : 'ไม่อนุญาต'}</Chip>
                <button className={granted ? 'btn danger-outline' : 'btn primary'} disabled={busy} aria-label={`${title} ${labels[code]}`} onClick={() => setOperation({
                  path: '/entitlements', title, context: <><b>{company.tenant_name}</b> · {labels[code]}</>,
                  hint: 'หมายเหตุจะบันทึกไว้ในประวัติสิทธิ์ของบริษัท',
                  body: { companyId: company.id, module: code, action: granted ? 'revoke' : 'grant' },
                  cascade: granted && code === 'hr' && company.modules.payroll,
                  danger: granted,
                })}>{title}</button>
              </li>
            })}</ul>

            {history?.id === company.id && <div className="history">
              <h3 className="section-title">ประวัติสิทธิ์โมดูล</h3>
              {history.rows.length ? <ol className="timeline">{history.rows.map((entry, i) => <li key={i} className={entry.action === 'grant' ? 'grant' : 'revoke'}>
                <span className="tl-dot" aria-hidden="true"><Icon name={entry.action === 'grant' ? 'check' : 'x'} size={12} /></span>
                <div>
                  <strong>{entry.action === 'grant' ? 'อนุญาต' : 'ถอนสิทธิ์'} {labels[entry.module_code] ?? entry.module_code}</strong>
                  <div className="meta">{timestamp.format(new Date(entry.created_at))} · {entry.actor}</div>
                  {entry.note && <div className="note">{entry.note}</div>}
                </div>
              </li>)}</ol> : <EmptyState icon="history" title="ยังไม่มีประวัติ" />}
            </div>}
            </>}
          </section> : <section className="panel detail"><EmptyState icon="building" title="เลือกบริษัทจากรายการ" hint="ดูและเปลี่ยนสิทธิ์โมดูล และดูผู้ใช้ในบริษัทได้ที่นี่" /></section>}
        </div>}

        {tab === 'requests' && data && <section className="panel" aria-label="คำขอที่รอตัดสิน">
          <div className="panel-head"><h2>คำขอที่รอตัดสิน</h2><span className="meta">{data.requests.length} รายการ</span></div>
          {data.requests.length === 0 && <EmptyState icon="inbox" title="ไม่มีคำขอที่รอตัดสิน" hint="คำขอเปิดใช้โมดูลจากบริษัทจะมาแสดงที่นี่" />}
          <ul className="rows">{data.requests.map((request) => {
            const tenant = data.companies.find((item) => item.id === request.tenant_id)
            const context = <><b>{tenant?.tenant_name ?? ''}</b> · {labels[request.module_code]}</>
            return <li key={request.id}>
              <div className="row-main">
                <div className="row-title"><strong>{tenant?.tenant_name}</strong><Chip tone="pending">ขอ{labels[request.module_code]}</Chip></div>
                <div className="meta"><span className="code">{tenant?.tenant_code}</span> · {timestamp.format(new Date(request.requested_at))}{request.requested_by_name && ` · ${request.requested_by_name}`}</div>
                {request.message && <p className="note quote">{request.message}</p>}
              </div>
              <div className="actions">
                {(['reject', 'approve'] as const).map((decision) => {
                  const title = decision === 'approve' ? 'อนุมัติ' : 'ปฏิเสธ'
                  return <button key={decision} disabled={busy} className={decision === 'approve' ? 'btn primary' : 'btn danger-outline'} aria-label={`${title} ${tenant?.tenant_name ?? ''} ${labels[request.module_code]}`} onClick={() => setOperation({
                    path: `/requests/${request.id}`, title, context, body: { decision }, danger: decision === 'reject',
                    hint: 'หมายเหตุจะบันทึกไว้พร้อมผลการตัดสิน',
                  })}><Icon name={decision === 'approve' ? 'check' : 'x'} size={16} />{title}</button>
                })}
              </div>
            </li>
          })}</ul>
        </section>}

        {tab === 'provision' && staff.role === 'owner' && <ProvisionPanel csrf={csrf} onSessionEnd={onSessionEnd} />}

        {tab === 'staff' && staffRows && <div className="split staff-split">
          <section className="panel">
            <div className="panel-head"><h2>เพิ่มเจ้าหน้าที่</h2></div>
            <form onSubmit={(event) => {
              const form = event.currentTarget
              void act('/staff', formValues(event), () => form.reset())
            }}>
              <Credentials add />
              <button className="btn primary block" disabled={busy}><Icon name="plus" size={17} />เพิ่มเจ้าหน้าที่</button>
            </form>
          </section>
          <section className="panel">
            <div className="panel-head"><h2>บัญชีเจ้าหน้าที่</h2><span className="meta">{staffRows.length} บัญชี</span></div>
            <ul className="rows">{staffRows.map((entry) => <li key={entry.id} className={entry.disabled_at ? 'is-disabled' : undefined}>
              <span className="avatar" aria-hidden="true"><Icon name="user" size={18} /></span>
              <div className="row-main"><div className="row-title"><strong>{entry.display_name}</strong>
                {entry.role === 'owner' ? <span className="role owner">เจ้าของ</span> : entry.disabled_at ? <span className="role off">ปิดบัญชีแล้ว</span> : <span className="role">เจ้าหน้าที่</span>}</div>
                <div className="meta">{entry.username}</div></div>
              {entry.role === 'staff' && !entry.disabled_at && <button className="btn danger-outline" disabled={busy} aria-label={`ปิดบัญชี ${entry.display_name}`} onClick={() => setOperation({
                path: `/staff/${entry.id}/disable`, title: 'ปิดบัญชี', context: <b>{entry.display_name}</b>, body: {}, danger: true,
                hint: 'บัญชีที่ปิดแล้วจะเข้าสู่ระบบไม่ได้',
              })}>ปิดบัญชี</button>}
            </li>)}</ul>
          </section>
        </div>}
      </main>
    </div>

    {operation && <OperationDialog operation={operation} busy={busy} error={error} onClose={() => { setOperation(undefined); setError('') }}
      onSubmit={(body) => void act(operation.path, { ...operation.body, ...body })} />}
  </div>
}

function OperationDialog({ operation, busy, error, onClose, onSubmit }: {
  operation: Operation, busy: boolean, error: string, onClose: () => void, onSubmit: (values: Record<string, unknown>) => void,
}) {
  const [length, setLength] = useState(0)
  const needsNote = operation.path === '/entitlements' || operation.path.startsWith('/requests/')
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => {
    event.preventDefault()
    if (!busy) onClose()
  }} aria-labelledby="operation-title" aria-describedby="operation-context">
    <form onSubmit={(event) => onSubmit(formValues(event))}>
      <div className="dialog-head">
        <span className={operation.danger ? 'dialog-icon danger' : 'dialog-icon'}><Icon name={operation.danger ? 'alert' : 'check'} size={20} /></span>
        <div><h2 id="operation-title">{operation.title}</h2><p id="operation-context" className="dialog-context">{operation.context}</p></div>
      </div>
      {operation.cascade && <div className="callout"><Icon name="info" /><span>ระบบจะถอนสิทธิ์เงินเดือนพร้อม HR</span></div>}
      {needsNote && <label><span>หมายเหตุ <span className="req">(จำเป็น)</span></span>
        <textarea name="note" maxLength={500} rows={3} required onChange={(e) => setLength(e.target.value.length)} />
        <span className="hint split-hint"><span>{operation.hint}</span><span>{length}/500</span></span></label>}
      {!needsNote && <p className="hint">{operation.hint}</p>}
      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end"><button type="button" className="btn" disabled={busy} onClick={onClose}>ยกเลิก</button>
        <button className={operation.danger ? 'btn danger' : 'btn primary'} disabled={busy}>{busy ? 'กำลังบันทึก…' : operation.title}</button></div>
    </form>
  </dialog>
}

createRoot(document.getElementById('root')!).render(<App />)
