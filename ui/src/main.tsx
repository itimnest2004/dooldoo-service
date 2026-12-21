import { useEffect, useState, type FormEvent } from 'react'
import { createRoot } from 'react-dom/client'
import type { Staff } from '../../src/auth.ts'
import type { AccessRequest, Company, History } from '../../src/entitlements.ts'
import { moduleCodes as codes, modules as labels } from '../../src/modules.ts'
import './style.css'

const timestamp = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short' })
type Session = { staff: null, setup: boolean } | { staff: Staff, csrf: string }
type StaffRow = Staff & { disabled_at: string | null }
type Dashboard = { companies: Company[], requests: AccessRequest[] }
type Operation = { path: string, body: Record<string, string>, title: string, context: string, cascade?: boolean }

class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

async function api<T>(path: string, body?: Record<string, unknown>, csrf?: string): Promise<T> {
  const res = await fetch('/api' + path, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Request': '1', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: JSON.stringify(body),
  })
  const result = await res.json()
  if (!res.ok) throw new ApiError(result.error, res.status)
  return result
}

const formValues = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault()
  return Object.fromEntries(new FormData(event.currentTarget))
}

function Credentials({ add = false }: { add?: boolean }) {
  return <>
    {add && <label>ชื่อเจ้าหน้าที่<input name="displayName" required maxLength={120} /></label>}
    <label>ชื่อผู้ใช้<input name="username" required maxLength={80} autoComplete={add ? 'off' : 'username'} /></label>
    <label>รหัสผ่าน<input name="password" type="password" required minLength={add ? 12 : undefined} maxLength={256} autoComplete={add ? 'new-password' : 'current-password'} /></label>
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
    <section className="panel">
      <div className="brand">Dooldoo <span>Service</span></div>
      {session ? <>
        <h1>{session.setup ? 'ตั้งค่าบัญชีเจ้าของ' : 'เข้าสู่ระบบเจ้าหน้าที่'}</h1>
        <form onSubmit={(event) => void signIn(event)}>
          <Credentials add={session.setup} />
          {session.setup && <label>โทเคนตั้งค่า<input name="token" type="password" required autoComplete="off" /></label>}
          <button className="primary" disabled={busy}>{session.setup ? 'สร้างบัญชีเจ้าของ' : 'เข้าสู่ระบบ'}</button>
        </form>
      </> : !error && <p>กำลังโหลด…</p>}
      {error && <p role="alert" className="error">{error}</p>}
      {!session && error && <button onClick={() => void reloadSession().then(() => setError('')).catch(() => setError('เชื่อมต่อคอนโซลไม่ได้'))}>โหลดใหม่</button>}
    </section>
  </main>
}

function Console({ staff, csrf, onSessionEnd }: { staff: Staff, csrf: string, onSessionEnd: () => void }) {
  const [tab, setTab] = useState<'companies' | 'requests' | 'staff'>('companies')
  const [data, setData] = useState<Dashboard>()
  const [staffRows, setStaffRows] = useState<StaffRow[]>()
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState('')
  const [history, setHistory] = useState<{ id: string, rows: History[] }>()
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

  const company = data?.companies.find((item) => item.id === selected)
  const matches = data?.companies.filter((item) => `${item.tenant_code} ${item.tenant_name}`.toLowerCase().includes(search.trim().toLowerCase()))

  return <>
    <header>
      <div className="header-inner">
        <div className="brand">Dooldoo <span>Service</span></div>
        <div className="account"><span>{staff.display_name}</span><button disabled={busy} onClick={() => void act('/logout', {})}>ออกจากระบบ</button></div>
      </div>
    </header>
    <main className="workspace">
      <h1>คอนโซลผู้ให้บริการ</h1>
      <nav aria-label="ส่วนงาน" className="tabs">
        <button aria-current={tab === 'companies' ? 'page' : undefined} onClick={() => setTab('companies')}>บริษัท</button>
        <button aria-current={tab === 'requests' ? 'page' : undefined} onClick={() => setTab('requests')}>คำขอเปิดใช้ {data ? `(${data.requests.length})` : ''}</button>
        {staff.role === 'owner' && <button aria-current={tab === 'staff' ? 'page' : undefined} onClick={() => setTab('staff')}>เจ้าหน้าที่</button>}
      </nav>
      {error && <p className="error" role="alert">{error}</p>}
      {status && <p className="success" role="status">{status}</p>}
      {!data && !error && <p>กำลังโหลด…</p>}

      {tab === 'companies' && data && <div className="columns">
        <section className="panel company-list">
          <label>ค้นหาบริษัท<input type="search" value={search} placeholder="ชื่อหรือรหัสบริษัท" onChange={(e) => setSearch(e.target.value)} /></label>
          {matches?.length === 0 && <p>ไม่พบบริษัท</p>}
          <ul>
            {matches?.map((item) => <li key={item.id}><button aria-pressed={item.id === selected} onClick={() => { setSelected(item.id); setHistory(undefined); setOperation(undefined) }}>
              <strong>{item.tenant_name}</strong><span>{item.tenant_code}</span>
            </button></li>)}
          </ul>
        </section>
        {company && <section className="panel">
          <div className="section-heading"><div><h2>{company.tenant_name}</h2><p className="muted">{company.tenant_code}</p></div>
            <button onClick={() => {
              setError('')
              void api<History[]>(`/companies/${company.id}/history`).then((rows) => setHistory({ id: company.id, rows })).catch(fail)
            }}>ดูประวัติ</button>
          </div>
          <div className="table-wrap"><table>
            <thead><tr><th>โมดูล</th><th>สิทธิ์จากผู้ให้บริการ</th><th>จัดการ</th></tr></thead>
            <tbody>{codes.map((code) => {
              const granted = company.modules[code] === true
              const title = granted ? 'ถอนสิทธิ์' : 'อนุญาต'
              return <tr key={code}>
                <th scope="row">{labels[code]}</th>
                <td><span className={granted ? 'pill allowed' : 'pill'}>{granted ? 'อนุญาตแล้ว' : 'ยังไม่ได้อนุญาต'}</span></td>
                <td><button disabled={busy} aria-label={`${title} ${labels[code]}`} onClick={() => setOperation({
                  path: '/entitlements', title, context: `${company.tenant_name} · ${labels[code]}`,
                  body: { companyId: company.id, module: code, action: granted ? 'revoke' : 'grant' },
                  cascade: granted && code === 'hr' && company.modules.payroll,
                })}>{title}</button></td>
              </tr>
            })}</tbody>
          </table></div>
          {history?.id === company.id && <div className="history">
            <h3>ประวัติสิทธิ์โมดูล</h3>
            {history.rows.length ? <ul>{history.rows.map((entry, i) => <li key={i}>
              <strong>{entry.action === 'grant' ? 'อนุญาต' : 'ถอนสิทธิ์'} {labels[entry.module_code] ?? entry.module_code}</strong>
              <div className="muted">{timestamp.format(new Date(entry.created_at))} · {entry.actor}</div>
              {entry.note && <div className="note">{entry.note}</div>}
            </li>)}</ul> : <p>ยังไม่มีประวัติ</p>}
          </div>}
        </section>}
      </div>}

      {tab === 'requests' && data && <section className="panel">
        <h2>คำขอที่รอตัดสิน</h2>
        {data.requests.length === 0 && <p>ไม่มีคำขอที่รอตัดสิน</p>}
        <ul className="queue">{data.requests.map((request) => {
          const tenant = data.companies.find((item) => item.id === request.tenant_id)
          const context = `${tenant?.tenant_name ?? ''} · ${labels[request.module_code]}`
          return <li key={request.id}>
            <div><strong>{context}</strong><div className="muted">{tenant?.tenant_code} · {timestamp.format(new Date(request.requested_at))}{request.requested_by_name && ` · ${request.requested_by_name}`}</div>
              {request.message && <p className="note">{request.message}</p>}
            </div>
            <div className="actions">
              {(['approve', 'reject'] as const).map((decision) => {
                const title = decision === 'approve' ? 'อนุมัติ' : 'ปฏิเสธ'
                return <button key={decision} disabled={busy} className={decision === 'approve' ? 'primary' : ''} onClick={() => setOperation({
                  path: `/requests/${request.id}`, title, context, body: { decision },
                })}>{title}</button>
              })}
            </div>
          </li>
        })}</ul>
      </section>}

      {tab === 'staff' && staffRows && <div className="columns">
        <section className="panel">
          <h2>เพิ่มเจ้าหน้าที่</h2>
          <form onSubmit={(event) => {
            const form = event.currentTarget
            void act('/staff', formValues(event), () => form.reset())
          }}>
            <Credentials add />
            <button className="primary" disabled={busy}>เพิ่มเจ้าหน้าที่</button>
          </form>
        </section>
        <section className="panel">
          <h2>บัญชีเจ้าหน้าที่</h2>
          <ul className="queue">{staffRows.map((entry) => <li key={entry.id}>
            <div><strong>{entry.display_name}</strong><div className="muted">{entry.username} · {entry.role === 'owner' ? 'เจ้าของ' : entry.disabled_at ? 'ปิดบัญชีแล้ว' : 'เจ้าหน้าที่'}</div></div>
            {entry.role === 'staff' && !entry.disabled_at && <button disabled={busy} onClick={() => setOperation({
              path: `/staff/${entry.id}/disable`, title: 'ปิดบัญชี', context: entry.display_name, body: {},
            })}>ปิดบัญชี</button>}
          </li>)}</ul>
        </section>
      </div>}

      {operation && <OperationDialog operation={operation} busy={busy} error={error} onClose={() => { setOperation(undefined); setError('') }}
        onSubmit={(body) => void act(operation.path, { ...operation.body, ...body })} />}
    </main>
  </>
}

function OperationDialog({ operation, busy, error, onClose, onSubmit }: {
  operation: Operation, busy: boolean, error: string, onClose: () => void, onSubmit: (values: Record<string, unknown>) => void,
}) {
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => {
    event.preventDefault()
    if (!busy) onClose()
  }} aria-labelledby="operation-title">
    <h2 id="operation-title">{operation.title}</h2>
    <p>{operation.context}</p>
    {operation.cascade && <p>ระบบจะถอนสิทธิ์เงินเดือนพร้อม HR</p>}
    <form onSubmit={(event) => onSubmit(formValues(event))}>
      {operation.path !== '/entitlements' && !operation.path.startsWith('/requests/') ? null
        : <label>หมายเหตุ<textarea name="note" maxLength={500} rows={3} required /></label>}
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" disabled={busy} onClick={onClose}>ยกเลิก</button>
        <button className="primary" disabled={busy}>{operation.title}</button></div>
    </form>
  </dialog>
}

createRoot(document.getElementById('root')!).render(<App />)
