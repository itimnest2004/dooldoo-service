import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react'
import type { Staff, StaffPermission } from '../../src/auth.ts'
import type { AccessRequest, Company, History } from '../../src/entitlements.ts'
import { addonCodes as codes, addonGrantImpact, addonRevokeImpact, addons as addonLabels, addonShort, modules as moduleLabels, type AddonCode, type ModuleCode } from '../../src/modules.ts'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, formValues, useRestoreFocus, type ConfirmState, type icons } from './common.tsx'
import { AuditRows, formatDate, permissionHints, permissionLabels, type AuditItem } from './admin.tsx'
import { TenantMembers, type Member } from './members.tsx'
import { SupportAccessPanel } from './support.tsx'
import { OpsChecks, opsTodoIcons, type OpsCheck } from './ops.tsx' // SVC-OPS-1229 แพ็ก 3
import { billingTodoIcons } from './billing.tsx' // SVC-OPS-1229 แพ็ก 5
import { CompanyHealth } from './company-health.tsx' // SVC-OPS-1229 แพ็ก 4
import { ResetLinkOnce, type ResetLink } from './reset-link.tsx' // SVC-OPS-1229 แพ็ก 2
import { ExitPanel, ExportLinkOnce, exitTodoIcons, type Closure, type ExportLink } from './exit.tsx' // SVC-OPS-1229 แพ็ก 6

// SVC-REDESIGN หน้าจอคอนโซลผู้ให้บริการแบบใหม่ (แถบข้าง + หน้าแยก) ใช้ส่วนประกอบเดิม: ConfirmDialog (CON-UIFIX), TenantMembers,
// SupportAccessPanel, AuditRows · ปุ่มที่ต้องมีสิทธิ์แสดงเฉพาะผู้มีสิทธิ์ (server ตรวจซ้ำทุกคำขอ)

export type ConsoleCtx = {
  staff: Staff, csrf: string, onSessionEnd: () => void, notify: (message: string) => void, refreshBadges: () => void, go: (hash: string) => void,
}

const has = (staff: Staff, permission: StaffPermission) => staff.permissions?.includes(permission) === true
export const canSupport = (staff: Staff) => has(staff, 'support') || has(staff, 'support_approver')
export const canReadUsers = (staff: Staff) => staff.role === 'owner' || (['customer_admin', 'customer_approver', 'support'] as const).some((p) => has(staff, p))

const relative = new Intl.RelativeTimeFormat('th-TH', { numeric: 'auto' })
// UIFIX2 S-S1 emptyLabel: ค่าว่างที่แปลว่า "ยังไม่เคย" ไม่ใช่ "ไม่ทราบ"
export function ago(value: string | null | undefined, emptyLabel = 'ไม่ทราบ') {
  if (!value) return emptyLabel
  const seconds = (new Date(value).getTime() - Date.now()) / 1000
  const abs = Math.abs(seconds)
  if (abs < 60) return 'เมื่อสักครู่'
  if (abs < 3600) return relative.format(Math.round(seconds / 60), 'minute')
  if (abs < 86_400) return relative.format(Math.round(seconds / 3600), 'hour')
  if (abs < 86_400 * 30) return relative.format(Math.round(seconds / 86_400), 'day')
  return formatDate(value)
}
const number = new Intl.NumberFormat('th-TH')
const n = (value: number | null | undefined) => value === null || value === undefined ? '–' : number.format(value)

function errorText(err: unknown) {
  return err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'
}

// โหลดข้อมูลของหน้า: 401 = หมดเซสชัน · ข้อความผิดพลาดแสดงในหน้า (ไม่ล้มทั้งคอนโซล)
function useLoad<T>(path: string | null, ctx: ConsoleCtx) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(!!path)
  const seq = useRef(0)
  const reload = useCallback(async () => {
    if (!path) return
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const result = await api<T>(path)
      if (mine === seq.current) setData(result)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else if (mine === seq.current) setError(errorText(err))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [path])
  useEffect(() => { void reload() }, [reload])
  return { data, error, loading, reload, setData }
}

// ส่งคำขอเขียน: คืน true เมื่อสำเร็จ แจ้งผลด้านบนของหน้า
function useAct(ctx: ConsoleCtx, setError: (message: string) => void) {
  const [busy, setBusy] = useState(false)
  const run = useCallback(async <T,>(path: string, body: Record<string, unknown>, done: string): Promise<T | undefined> => {
    setBusy(true)
    setError('')
    try {
      const result = await api<T>(path, body, ctx.csrf)
      ctx.notify(done)
      ctx.refreshBadges()
      return result
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
      return undefined
    } finally {
      setBusy(false)
    }
  }, [ctx])
  return { busy, run }
}

export function PageHeader({ title, purpose, action, back }: { title: ReactNode, purpose: ReactNode, action?: ReactNode, back?: { href: string, label: string } }) {
  return <header className="page-head">
    <div className="page-head-text">
      {back && <a className="back-link" href={back.href}><Icon name="back" size={16} />{back.label}</a>}
      <h1>{title}</h1>
      <p className="purpose">{purpose}</p>
    </div>
    {action && <div className="page-actions">{action}</div>}
  </header>
}

function LoadError({ error, onRetry }: { error: string, onRetry: () => void }) {
  return <div className="load-error" role="alert">
    <EmptyState icon="alert" title="โหลดข้อมูลไม่สำเร็จ" hint={error} />
    <button type="button" className="btn" onClick={onRetry}><Icon name="refresh" size={16} />ลองอีกครั้ง</button>
  </div>
}

function StatusChip({ status }: { status: string }) {
  if (status === 'suspended') return <Chip tone="bad">ระงับอยู่</Chip>
  if (status === 'active') return <Chip tone="allowed">ใช้งาน</Chip>
  if (status === 'closed') return <Chip tone="denied">ปิดแล้ว</Chip> // SVC-OPS-1229 แพ็ก 6 ดู/ส่งออกได้ บันทึกไม่ได้
  return <Chip tone="pending">ไม่ทราบสถานะ</Chip>
}

// MOD-HR-1224 โมดูลเสริมที่แสดงคือ HR (รวมเงินเดือน) และขนส่ง
const shortModules = addonShort

// ---------------- ภาพรวม ----------------

type Overview = {
  core: { connected: boolean, error: string | null }
  kpi: {
    tenants: { total: number | null, active: number | null, suspended: number | null, new30d: number | null } | null
    users: { total: number | null, suspended: number | null, online: number | null } | null
    activeSupportSessions: number | null
    pendingSupportSessions?: number | null
    pendingApprovals: number
  }
  todo: { key: string, count: number, label: string, href: string, level?: 'warn' | 'error' }[] // SVC-OPS-1229 แพ็ก 3 level เฉพาะรายการตรวจระบบ
  recent: AuditItem[]
  recentScope: 'all' | 'mine'
}

const todoIcons: Record<string, keyof typeof icons> = {
  helpdesk: 'chat', // HELP-CONTACT
  admin_requests: 'ban', support_requests: 'lifebuoy', drafts: 'shield', unconfirmed: 'alert', module_requests: 'inbox', password_change: 'key',
}

export function OverviewPage({ ctx }: { ctx: ConsoleCtx }) {
  const { data, error, loading, reload } = useLoad<Overview>('/console/overview', ctx)
  const owner = ctx.staff.role === 'owner'
  return <>
    <PageHeader title="ภาพรวม" purpose="งานที่รอคุณวันนี้ และตัวเลขสำคัญของลูกค้าทั้งหมด"
      action={owner && <a className="btn primary" href="#/provision"><Icon name="plus" size={17} />สร้างบริษัท</a>} />
    {error && !data && <LoadError error={error} onRetry={() => void reload()} />}
    {!data && loading && <Skeleton rows={5} />}
    {data && <>
      {!data.core.connected && <div className="callout warn"><Icon name="alert" /><span><strong>ยังดึงตัวเลขจาก Core ไม่ได้</strong>
        <p>{data.core.error ?? 'Core ไม่ตอบ'} · รายการงานด้านล่างยังใช้ได้ ดูรายละเอียดที่ <a href="#/system">สถานะระบบ</a></p></span></div>}
      <section className="ledger" aria-label="ตัวเลขสำคัญ">
        <a className="ledger-item" href="#/companies">
          <span className="ledger-label">บริษัทลูกค้า</span>
          <strong className="ledger-value">{n(data.kpi.tenants?.total)}</strong>
          <span className="ledger-sub">ใช้งาน {n(data.kpi.tenants?.active)} · <span className={data.kpi.tenants?.suspended ? 'tone-bad' : undefined}>ระงับ {n(data.kpi.tenants?.suspended)}</span> · ใหม่ 30 วัน {n(data.kpi.tenants?.new30d)}</span>
        </a>
        {/* UIFIX2 S-S3 ไม่มีสิทธิ์เปิดหน้าผู้ใช้: แสดงเป็นการ์ดเฉย ๆ ไม่ทำเป็นลิงก์ที่กดแล้วไม่ไปไหน */}
        {canReadUsers(ctx.staff) ? <a className="ledger-item" href="#/users">
          <span className="ledger-label">ผู้ใช้ทั้งระบบ</span>
          <strong className="ledger-value">{n(data.kpi.users?.total)}</strong>
          <span className="ledger-sub">ออนไลน์ 15 นาที {n(data.kpi.users?.online)} · ระงับ {n(data.kpi.users?.suspended)}</span>
        </a> : <div className="ledger-item is-static">
          <span className="ledger-label">ผู้ใช้ทั้งระบบ</span>
          <strong className="ledger-value">{n(data.kpi.users?.total)}</strong>
          <span className="ledger-sub">ออนไลน์ 15 นาที {n(data.kpi.users?.online)} · ระงับ {n(data.kpi.users?.suspended)}</span>
        </div>}
        {canSupport(ctx.staff) ? <a className="ledger-item" href="#/support">
          <span className="ledger-label">กำลังช่วยเหลือลูกค้า</span>
          <strong className="ledger-value">{n(data.kpi.activeSupportSessions)}</strong>
          <span className="ledger-sub">เซสชันผู้ให้บริการที่เปิดใช้อยู่{data.kpi.pendingSupportSessions ? ` · รอเปิด ${n(data.kpi.pendingSupportSessions)}` : ''}</span>
        </a> : <div className="ledger-item is-static">
          <span className="ledger-label">กำลังช่วยเหลือลูกค้า</span>
          <strong className="ledger-value">{n(data.kpi.activeSupportSessions)}</strong>
          <span className="ledger-sub">เซสชันผู้ให้บริการที่เปิดใช้อยู่{data.kpi.pendingSupportSessions ? ` · รอเปิด ${n(data.kpi.pendingSupportSessions)}` : ''}</span>
        </div>}
        <a className={data.kpi.pendingApprovals ? 'ledger-item attention' : 'ledger-item'} href="#/approvals">
          <span className="ledger-label">รอคุณอนุมัติ</span>
          <strong className="ledger-value">{n(data.kpi.pendingApprovals)}</strong>
          <span className="ledger-sub">{data.kpi.pendingApprovals ? 'มีเรื่องรอคนที่สอง' : 'ไม่มีเรื่องค้าง'}</span>
        </a>
      </section>
      <div className="overview-grid">
        <section className="panel" aria-labelledby="todo-title">
          <div className="panel-head"><h2 id="todo-title">สิ่งที่ต้องทำ</h2><span className="meta">{data.todo.length ? `${data.todo.length} เรื่อง` : ''}</span></div>
          {data.todo.length === 0 ? <EmptyState icon="check" title="ไม่มีงานค้าง" hint="คำขอใหม่จากลูกค้าและเพื่อนร่วมทีมจะขึ้นที่นี่" />
            : <ul className="todo">{data.todo.map((item) => <li key={item.key} data-level={item.level}><a href={item.href}>
              <span className="todo-icon"><Icon name={todoIcons[item.key] ?? opsTodoIcons[item.key] ?? billingTodoIcons[item.key] ?? exitTodoIcons[item.key] ?? 'inbox'} size={18} /></span>{/* exitTodoIcons: SVC-OPS-1229 แพ็ก 6 */}
              <span className="todo-label">{item.label}</span>
              <span className="count hot">{item.count}</span>
              <Icon name="arrow" size={16} />
            </a></li>)}</ul>}
        </section>
        <section className="panel" aria-labelledby="recent-title">
          <div className="panel-head"><h2 id="recent-title">เหตุการณ์ล่าสุด</h2>{owner ? <a className="text-link" href="#/audit">ดูบันทึกทั้งหมด</a> : <span className="meta">เฉพาะงานของคุณ</span>}</div>
          {data.recent.length ? <AuditRows items={data.recent} compact /> : <EmptyState icon="history" title="ยังไม่มีเหตุการณ์" />}
        </section>
      </div>
    </>}
  </>
}

// ---------------- บริษัทลูกค้า: รายชื่อ ----------------

type TenantItem = {
  tenantId: string, tenantCode: string, companyName: string, createdAt: string | null, status: string, suspendedAt: string | null,
  entitlements: Record<AddonCode, boolean>, activeMembers: number | null,
}
type Dashboard = { companies: Company[], requests: AccessRequest[] }

export function CompaniesPage({ ctx }: { ctx: ConsoleCtx }) {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<TenantItem[]>()
  const [next, setNext] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const requests = useLoad<Dashboard>('/dashboard', ctx)
  const [operation, setOperation] = useState<Operation>()
  const [opError, setOpError] = useState('')
  const { busy, run } = useAct(ctx, setOpError)

  async function load(params: string, cursor?: string) {
    setLoading(true)
    setError('')
    try {
      const page = new URLSearchParams(params)
      if (cursor) page.set('cursor', cursor)
      const result = await api<{ items: TenantItem[], nextCursor: string | null }>(`/console/companies${page.size ? `?${page}` : ''}`)
      setItems((before) => cursor && before ? [...before, ...result.items] : result.items)
      setNext(result.nextCursor)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { void load('') }, [])

  function search(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event)
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (typeof value === 'string' && value.trim()) params.set(key, value.trim())
    setQuery(params.toString())
    void load(params.toString())
  }

  const open = requests.data?.requests ?? []
  const nameOf = (id: string) => requests.data?.companies.find((c) => c.id === id)
  return <>
    <PageHeader title="บริษัทลูกค้า" purpose="ค้นหาบริษัท ดูสถานะ การใช้งาน และจัดการบัญชีของลูกค้าแต่ละราย"
      action={ctx.staff.role === 'owner' && <a className="btn primary" href="#/provision"><Icon name="plus" size={17} />สร้างบริษัท</a>} />
    {open.length > 0 && <section className="panel" aria-labelledby="module-requests-title">
      <div className="panel-head"><h2 id="module-requests-title">บริษัทขอเปิดโมดูล</h2><span className="meta">{open.length} คำขอ · ตัดสินได้ทันที ไม่ต้องใช้คนที่สอง</span></div>
      {opError && !operation && <Alert tone="error" onClose={() => setOpError('')}>{opError}</Alert>}
      <ul className="rows">{open.map((request) => {
        const tenant = nameOf(request.tenant_id)
        return <li key={request.id}>
          <div className="row-main">
            <div className="row-title"><a className="strong-link" href={`#/companies/${request.tenant_id}/modules`}>{tenant?.tenant_name ?? 'บริษัท'}</a><Chip tone="pending">ขอ{addonLabels[request.module_code]}</Chip></div>
            <div className="meta"><span className="code">{tenant?.tenant_code}</span> · {ago(request.requested_at)}{request.requested_by_name && ` · โดย ${request.requested_by_name}`}</div>
            {request.message && <p className="note quote">{request.message}</p>}
          </div>
          <div className="actions">
            {(['reject', 'approve'] as const).map((decision) => {
              const title = decision === 'approve' ? 'อนุมัติ' : 'ปฏิเสธ'
              return <button key={decision} type="button" disabled={busy} className={decision === 'approve' ? 'btn primary' : 'btn danger-outline'}
                aria-label={`${title} ${tenant?.tenant_name ?? ''} ${addonLabels[request.module_code]}`}
                onClick={() => setOperation({ path: `/requests/${request.id}`, title, context: <><b>{tenant?.tenant_name}</b> · {addonLabels[request.module_code]}</>, body: { decision }, danger: decision === 'reject', hint: 'หมายเหตุจะบันทึกไว้พร้อมผลการตัดสิน',
                  impact: decision === 'reject' ? 'บริษัทจะยังใช้โมดูลนี้ไม่ได้ และต้องส่งคำขอใหม่หากต้องการเปิดใช้'
                    : addonGrantImpact[request.module_code] })}>
                <Icon name={decision === 'approve' ? 'check' : 'x'} size={16} />{title}</button>
            })}
          </div>
        </li>
      })}</ul>
    </section>}
    <section className="panel" aria-label="รายชื่อบริษัท">
      <form className="filter-bar" onSubmit={search}>
        <label className="grow">ค้นหา<span className="search"><Icon name="search" size={17} /><input type="search" name="q" maxLength={100} placeholder="ชื่อบริษัทหรือรหัส เช่น C000123" /></span></label>
        <label>สถานะ<select name="status" defaultValue=""><option value="">ทั้งหมด</option><option value="active">ใช้งาน</option><option value="suspended">ระงับอยู่</option></select></label>
        <label>โมดูล<select name="module" defaultValue=""><option value="">ทั้งหมด</option>{codes.map((code) => <option key={code} value={code}>{addonLabels[code]}</option>)}<option value="none">ยังไม่มีโมดูล</option></select></label>
        <label>สร้างตั้งแต่ (ค.ศ.)<input type="date" name="createdFrom" /></label>
        <label>ถึง (ค.ศ.)<input type="date" name="createdTo" /></label>
        <div className="filter-buttons">
          <button type="reset" className="btn ghost" onClick={() => { setQuery(''); void load('') }}>ล้าง</button>
          <button className="btn primary" disabled={loading}><Icon name="search" size={16} />ค้นหา</button>
        </div>
      </form>
      {error && <LoadError error={error} onRetry={() => void load(query)} />}
      {!items && !error && <Skeleton rows={6} />}
      {items && items.length === 0 && <EmptyState icon="building" title={query ? 'ไม่พบบริษัทตามเงื่อนไข' : 'ยังไม่มีบริษัท'} hint={query ? 'ลองล้างตัวกรอง หรือค้นด้วยรหัสบริษัท' : 'เริ่มจากปุ่ม สร้างบริษัท ด้านบน'} />}
      {items && items.length > 0 && <>
        <p className="list-meta" aria-live="polite">แสดง {items.length} บริษัท{next ? ' (มีต่อ)' : ''}</p>
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">บริษัท</th><th scope="col">สถานะ</th><th scope="col">โมดูล</th><th scope="col" className="num">ผู้ใช้</th><th scope="col">สร้างเมื่อ</th><th scope="col"><span className="sr-only">เปิด</span></th></tr></thead>
          <tbody>{items.map((item) => <tr key={item.tenantId} className={item.status === 'suspended' ? 'is-suspended' : undefined}>
            <td><a className="strong-link" href={`#/companies/${item.tenantId}`}>{item.companyName}</a><span className="code block">{item.tenantCode}</span></td>
            <td><StatusChip status={item.status} />{item.suspendedAt && <span className="meta block">ตั้งแต่ {formatDate(item.suspendedAt)}</span>}</td>
            <td><span className="mini">{codes.map((code) => <span key={code} className={item.entitlements[code] ? 'mini-chip allowed' : 'mini-chip'}>{shortModules[code]}</span>)}</span></td>
            <td className="num">{n(item.activeMembers)}</td>
            <td>{formatDate(item.createdAt)}</td>
            <td className="row-go"><a href={`#/companies/${item.tenantId}`} aria-label={`เปิด ${item.companyName}`}><Icon name="arrow" size={16} /></a></td>
          </tr>)}</tbody>
        </table></div>
        {next && <button type="button" className="btn block" disabled={loading} onClick={() => void load(query, next)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button>}
      </>}
    </section>
    {operation && <OperationDialog operation={operation} busy={busy} error={opError} onClose={() => { setOperation(undefined); setOpError('') }}
      onSubmit={(values) => void run(operation.path, { ...operation.body, ...values }, 'บันทึกแล้ว').then((ok) => { if (ok) { setOperation(undefined); void requests.reload() } })} />}
  </>
}

// ---------------- บริษัทลูกค้า: รายละเอียด ----------------

type Usage = {
  members: { active: number | null, suspended: number | null, removed: number | null }, lastActivityAt: string | null, openSessions: number | null,
  lastDocumentAt: string | null, documentsByMonth: { month: string, count: number }[] | null,
  suspension: { reason: string, suspendedAt: string | null, requestedBy: string | null, approvedBy: string | null } | null,
  closure?: Closure | null, // SVC-OPS-1229 แพ็ก 6
  databaseName?: string | null,
}
type CompanyPageData = {
  company: { id: string, tenant_code: string, tenant_name: string, created_at: string | null }
  modules: { module_code: ModuleCode, granted: boolean, granted_by: string | null, granted_at: string | null, revoked_at: string | null, note: string | null }[]
  requests: { id: string, module_code: AddonCode, requested_at: string, message: string | null, requested_by_name: string | null }[]
  status: 'active' | 'suspended' | 'closed' | 'unknown', usage: Usage | null, usageError: string | null // closed: SVC-OPS-1229 แพ็ก 6
  openAdminRequest: { id: string, kind: string, reason: string, requester_name: string, created_at: string, mine: boolean, status?: string, expires_at?: string | null } | null
  openExportRequest?: { id: string, reason: string, requester_name: string, created_at: string, mine: boolean, status?: string, expires_at?: string | null } | null // SVC-OPS-1229 แพ็ก 6
  noteCount: number
  can: { requestSuspension: boolean, approveSuspension: boolean, support: boolean, provision: boolean, readUsers: boolean }
}
const companyTabs = [
  ['info', 'ข้อมูลบริษัท'], ['users', 'ผู้ใช้'], ['modules', 'โมดูล'], ['usage', 'การใช้งาน'], ['support', 'ช่วยเหลือ'], ['notes', 'บันทึกการติดต่อ'], ['history', 'ประวัติ'],
  ['health', 'ความพร้อม/ตรวจข้อมูล'], // SVC-OPS-1229 แพ็ก 4
  ['exit', 'ปิดบริษัท/ส่งออก'], // SVC-OPS-1229 แพ็ก 6
] as const
type CompanyTab = (typeof companyTabs)[number][0]

export function CompanyPage({ ctx, id, tab }: { ctx: ConsoleCtx, id: string, tab: string }) {
  const { data, error, loading, reload } = useLoad<CompanyPageData>(`/console/companies/${id}`, ctx)
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [actError, setActError] = useState('')
  const { busy, run } = useAct(ctx, setActError)
  const current: CompanyTab = companyTabs.some(([key]) => key === tab) ? tab as CompanyTab : 'info'
  const tabRefs = useRef<(HTMLAnchorElement | null)[]>([])

  if (!data) return <>
    <PageHeader title="บริษัทลูกค้า" purpose="กำลังเปิดข้อมูลบริษัท" back={{ href: '#/companies', label: 'บริษัทลูกค้า' }} />
    {error ? <LoadError error={error} onRetry={() => void reload()} /> : loading && <Skeleton rows={6} />}
  </>

  const { company } = data
  const suspended = data.status === 'suspended'
  const affected = data.usage?.members.active
  function askSuspension() {
    const action = suspended ? 'resume' : 'suspend'
    setConfirm({
      title: suspended ? `ขอเปิดใช้ ${company.tenant_name} อีกครั้ง?` : `ขอระงับ ${company.tenant_name}?`,
      tone: suspended ? 'primary' : 'danger',
      description: suspended
        ? 'คำขอจะรอเจ้าหน้าที่อีกคนที่มีสิทธิ์อนุมัติระงับ/เปิดบริษัท เมื่ออนุมัติแล้วผู้ใช้ของบริษัทเข้าระบบได้ตามเดิม'
        : 'คำขอจะรอเจ้าหน้าที่อีกคนอนุมัติ (คุณอนุมัติเองไม่ได้) เมื่ออนุมัติแล้วผู้ใช้ทุกคนของบริษัทถูกออกจากระบบและเข้าไม่ได้จนกว่าจะเปิดคืน (ข้อมูลบริษัทยังอยู่ครบ)',
      details: [{ label: 'บริษัท', value: <>{company.tenant_name} · <span className="code">{company.tenant_code}</span></> }, { label: 'ผู้ใช้ที่ได้รับผล', value: `${n(affected)} คน` }],
      confirmLabel: suspended ? 'ส่งคำขอเปิดใช้' : 'ส่งคำขอระงับ',
      reasonLabel: suspended ? 'เหตุผลที่เปิดใช้อีกครั้ง' : 'เหตุผลที่ระงับ',
      onConfirm: (reason) => void run('/console/admin-requests', { tenantId: company.id, action, reason }, 'ส่งคำขอแล้ว รอผู้อนุมัติคนที่สอง').then((ok) => ok && reload()),
    })
  }
  function cancelOpen() {
    if (!data?.openAdminRequest) return
    const request = data.openAdminRequest
    setConfirm({
      title: 'ยกเลิกคำขอนี้?', confirmLabel: 'ยกเลิกคำขอ', description: 'คำขอจะออกจากกล่องรออนุมัติ ถ้ายังจำเป็นต้องส่งใหม่',
      onConfirm: () => void run(`/console/admin-requests/${request.id}/cancel`, {}, 'ยกเลิกคำขอแล้ว').then((ok) => ok && reload()),
    })
  }
  function onTabKey(event: KeyboardEvent, index: number) {
    if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return
    event.preventDefault()
    const nextIndex = (index + (event.key === 'ArrowRight' ? 1 : -1) + companyTabs.length) % companyTabs.length
    tabRefs.current[nextIndex]?.focus()
    ctx.go(`#/companies/${company.id}/${companyTabs[nextIndex][0]}`)
  }

  return <>
    <PageHeader back={{ href: '#/companies', label: 'บริษัทลูกค้า' }}
      title={<span className="title-with-chip">{company.tenant_name}<StatusChip status={data.status} /></span>}
      purpose={<><span className="code">{company.tenant_code}</span> · สร้างเมื่อ {formatDate(company.created_at)} · ผู้ใช้ที่ใช้งาน {n(data.usage?.members.active)} คน</>}
      action={data.can.requestSuspension && !data.openAdminRequest && data.status !== 'unknown' && <button type="button" disabled={busy}
        className={suspended ? 'btn primary' : 'btn danger-outline'} onClick={askSuspension}>
        <Icon name={suspended ? 'power' : 'ban'} size={17} />{suspended ? 'เปิดใช้อีกครั้ง' : 'ระงับบริษัท'}</button>} />
    {actError && <Alert tone="error" onClose={() => setActError('')}>{actError}</Alert>}
    {suspended && data.usage?.suspension && <div className="callout danger-callout" role="status"><Icon name="ban" /><span><strong>บริษัทนี้ถูกระงับตั้งแต่ {formatDate(data.usage.suspension.suspendedAt, true)}</strong>
      <p>เหตุผล: {data.usage.suspension.reason} · ผู้ใช้ของบริษัทเข้าระบบไม่ได้จนกว่าจะเปิดใช้อีกครั้ง</p></span></div>}
    {data.usage?.closure && <div className="callout warn" role="status"><Icon name="ban" /><span><strong>บริษัทนี้ปิดแล้ว เก็บข้อมูลถึงวันที่ {formatDate(`${data.usage.closure.retainUntil}T12:00:00+07:00`)}</strong>
      <p>ผู้ใช้เข้าระบบ ดู และส่งออกข้อมูลได้ แต่บันทึกหรือแก้ไขไม่ได้ · ดูรายละเอียดที่แท็บ <a href={`#/companies/${company.id}/exit`}>ปิดบริษัท/ส่งออก</a></p></span></div>}{/* SVC-OPS-1229 แพ็ก 6 */}
    {data.openAdminRequest && (data.openAdminRequest.status === 'verifying' || data.openAdminRequest.status === 'approving'
      ? <div className="callout warn" role="status"><Icon name="clock" /><span>
        <strong>{data.openAdminRequest.kind === 'tenant_suspend' ? 'คำขอระงับบริษัทนี้: กำลังตรวจสอบผล' : data.openAdminRequest.kind === 'tenant_close' ? 'คำขอปิดบริษัทนี้: กำลังตรวจสอบผล' : data.openAdminRequest.kind === 'tenant_reopen' ? 'คำขอเปิดบริษัทนี้คืน: กำลังตรวจสอบผล' : 'คำขอเปิดใช้บริษัทนี้: กำลังตรวจสอบผล'}</strong>{/* close/reopen: SVC-OPS-1229 แพ็ก 6 */}
        <p>ส่งคำสั่งไป Core แล้วแต่ยังไม่ได้รับผลยืนยัน ระบบกำลังตรวจสถานะบริษัทจาก Core ให้เอง ไม่ต้องส่งคำขอซ้ำ</p></span>
        <span className="callout-actions"><a className="btn" href="#/approvals">ไปที่รออนุมัติ</a></span></div>
      : <div className="callout" role="status"><Icon name="clock" /><span>
        <strong>{data.openAdminRequest.kind === 'tenant_suspend' ? 'มีคำขอระงับบริษัทนี้รออนุมัติ' : data.openAdminRequest.kind === 'tenant_close' ? 'มีคำขอปิดบริษัทนี้รออนุมัติ' : data.openAdminRequest.kind === 'tenant_reopen' ? 'มีคำขอเปิดบริษัทนี้คืนรออนุมัติ' : 'มีคำขอเปิดใช้บริษัทนี้รออนุมัติ'}</strong>{/* close/reopen: SVC-OPS-1229 แพ็ก 6 */}
        <p>โดย {data.openAdminRequest.requester_name} · {ago(data.openAdminRequest.created_at)} · เหตุผล “{data.openAdminRequest.reason}”
          {data.openAdminRequest.expires_at && <> · หมดอายุ {formatDate(data.openAdminRequest.expires_at, true)} ถ้ายังไม่มีผู้อนุมัติ</>}</p></span>
        <span className="callout-actions">{data.openAdminRequest.mine ? <button type="button" className="btn" disabled={busy} onClick={cancelOpen}>ยกเลิกคำขอ</button>
          : <a className="btn" href="#/approvals">ไปที่รออนุมัติ</a>}</span></div>)}
    {data.usageError && <div className="callout warn"><Icon name="alert" /><span><strong>ดึงสถานะและการใช้งานจาก Core ไม่ได้</strong><p>{data.usageError}</p></span></div>}

    <nav className="tabs" aria-label="ข้อมูลของบริษัท"><div role="tablist">
      {companyTabs.map(([key, label], index) => <a key={key} role="tab" ref={(el) => { tabRefs.current[index] = el }} href={`#/companies/${company.id}/${key}`}
        aria-selected={current === key} tabIndex={current === key ? 0 : -1} onKeyDown={(event) => onTabKey(event, index)}>
        {label}{key === 'notes' && data.noteCount > 0 && <span className="count">{data.noteCount}</span>}</a>)}
    </div></nav>

    <section className="panel tab-panel" role="tabpanel" aria-label={companyTabs.find(([key]) => key === current)?.[1]}>
      {current === 'info' && <CompanyInfo ctx={ctx} data={data} />}
      {current === 'users' && <TenantMembers tenantId={company.id} companyName={company.tenant_name} onSessionEnd={ctx.onSessionEnd} />}
      {current === 'modules' && <CompanyModules ctx={ctx} data={data} onChanged={() => void reload()} />}
      {current === 'usage' && <CompanyUsage usage={data.usage} error={data.usageError} />}
      {current === 'support' && <CompanySupport ctx={ctx} data={data} />}
      {current === 'notes' && <CompanyNotes ctx={ctx} tenantId={company.id} onAdded={() => void reload()} />}
      {current === 'history' && <CompanyHistory ctx={ctx} tenantId={company.id} />}
      {current === 'health' && <CompanyHealth ctx={ctx} tenantId={company.id} companyName={company.tenant_name} canSupportTab={data.can.support} />}{/* SVC-OPS-1229 แพ็ก 4 */}
      {current === 'exit' && <ExitPanel ctx={ctx} data={data} onChanged={() => void reload()} />}{/* SVC-OPS-1229 แพ็ก 6 */}
    </section>
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </>
}

function CompanyInfo({ ctx, data }: { ctx: ConsoleCtx, data: CompanyPageData }) {
  const members = useLoad<{ rbacMode: string, items: Member[], nextCursor?: string | null }>(`/provision/tenants/${data.company.id}/members`, ctx)
  const supers = members.data?.items.filter((m) => m.isSuperUser) ?? []
  // FIX-1224-B (B-14) ข้อมูลหน้าแรกเท่านั้น: ยังมีหน้าถัดไป = สรุปว่า "ไม่มี Super User" ไม่ได้
  const partial = !!members.data?.nextCursor
  return <div className="stack">
    <dl className="facts">
      <div><dt>ชื่อบริษัท</dt><dd>{data.company.tenant_name}</dd></div>
      <div><dt>รหัสบริษัท</dt><dd className="code">{data.company.tenant_code}</dd></div>
      <div><dt>ฐานข้อมูล</dt><dd className="code">{data.usage?.databaseName ?? '–'}</dd></div>
      <div><dt>สถานะ</dt><dd><StatusChip status={data.status} />{data.usage?.suspension && <span className="meta"> · {data.usage.suspension.reason}</span>}</dd></div>
      <div><dt>สร้างเมื่อ</dt><dd>{formatDate(data.company.created_at, true)}</dd></div>
      <div><dt>Super User</dt><dd>
        {members.loading && !members.data && <span className="meta">กำลังโหลด…</span>}
        {members.error && <span className="tone-bad">{members.error}</span>}
        {members.data && (supers.length ? <ul className="inline-list">{supers.map((m) => <li key={m.userId}>
          {canReadUsers(ctx.staff) ? <a href={`#/users/${m.userId}`}>{m.displayName || 'ไม่มีชื่อที่แสดง'}</a> : m.displayName}
          {m.status !== 'active' && <Chip tone="bad">{m.status === 'suspended' ? 'ถูกระงับ' : 'ไม่ใช้งาน'}</Chip>}</li>)}</ul>
          : partial ? <span className="meta">ไม่พบในผู้ใช้หน้าแรก ดูทั้งหมดที่แท็บผู้ใช้</span>
            : <span className="tone-bad">ยังไม่มี Super User</span>)}
        {members.data && partial && supers.length > 0 && <span className="meta block">แสดงจากผู้ใช้หน้าแรกเท่านั้น ดูทั้งหมดที่แท็บผู้ใช้</span>}
      </dd></div>
    </dl>
    {data.can.provision && <div className="actions"><a className="btn" href="#/provision"><Icon name="shield" size={16} />เปลี่ยน Super User</a>
      <span className="meta">ส่งคำขอให้ผู้อนุมัติยืนยันที่ Core (ขั้นตอนเดิม)</span></div>}
  </div>
}

function CompanyModules({ ctx, data, onChanged }: { ctx: ConsoleCtx, data: CompanyPageData, onChanged: () => void }) {
  const [operation, setOperation] = useState<Operation>()
  const [error, setError] = useState('')
  const { busy, run } = useAct(ctx, setError)
  const granted = (code: AddonCode) => data.modules.find((m) => m.module_code === code)?.granted === true
  return <>
    {/* MOD-HR-1224 HR กับเงินเดือนเป็นโมดูลเดียว: กดครั้งเดียวอนุญาต/ถอนทั้งสองเมนู */}
    <ul className="modules">{codes.map((code) => {
      const on = granted(code)
      const request = data.requests.find((r) => r.module_code === code)
      const title = on ? 'ถอนสิทธิ์' : 'อนุญาต'
      return <li key={code}>
        <div className="module-name"><strong>{addonLabels[code]}</strong>
          {code === 'hr' && <small>รวมเมนูพนักงานและเมนูเงินเดือน</small>}
          {request && <small>บริษัทขอเปิดเมื่อ {ago(request.requested_at)}{request.message ? ` · “${request.message}”` : ''}</small>}
        </div>
        <Chip tone={on ? 'allowed' : request ? 'pending' : 'denied'}>{on ? 'อนุญาต' : request ? 'รอตัดสิน' : 'ไม่อนุญาต'}</Chip>
        <button type="button" className={on ? 'btn danger-outline' : 'btn primary'} disabled={busy}
          aria-label={`${title} ${addonLabels[code]}`} onClick={() => setOperation({
          path: '/entitlements', title, context: <><b>{data.company.tenant_name}</b> · {addonLabels[code]}</>, hint: 'หมายเหตุจะบันทึกไว้ในประวัติสิทธิ์ของบริษัท',
          impact: on ? addonRevokeImpact[code] : addonGrantImpact[code],
          body: { companyId: data.company.id, module: code, action: on ? 'revoke' : 'grant' }, danger: on,
        })}>{title}</button>
      </li>
    })}</ul>
    {operation && <OperationDialog operation={operation} busy={busy} error={error} onClose={() => { setOperation(undefined); setError('') }}
      onSubmit={(values) => void run(operation.path, { ...operation.body, ...values }, 'บันทึกสิทธิ์โมดูลแล้ว').then((ok) => { if (ok) { setOperation(undefined); onChanged() } })} />}
  </>
}

function CompanyUsage({ usage, error }: { usage: Usage | null, error: string | null }) {
  if (!usage) return <EmptyState icon="chart" title="ยังไม่มีข้อมูลการใช้งาน" hint={error ?? 'ต้องเชื่อมต่อ Core ก่อน'} />
  const months = usage.documentsByMonth ?? []
  const max = Math.max(1, ...months.map((m) => m.count))
  const monthName = (value: string) => value ? new Intl.DateTimeFormat('th-TH', { month: 'short', year: '2-digit' }).format(new Date(`${value}-01T00:00:00`)) : '–'
  return <div className="stack">
    <dl className="usage-strip">
      <div><dt>ใช้งานล่าสุด</dt><dd>{ago(usage.lastActivityAt, 'ยังไม่เคย')}</dd><span className="meta">{usage.lastActivityAt ? formatDate(usage.lastActivityAt, true) : 'ยังไม่เคยเข้าใช้'}</span></div>
      <div><dt>ผู้ใช้</dt><dd>{n(usage.members.active)}</dd><span className="meta">ระงับ {n(usage.members.suspended)} · ถอนแล้ว {n(usage.members.removed)}</span></div>
      <div><dt>เซสชันที่เปิดอยู่</dt><dd>{n(usage.openSessions)}</dd><span className="meta">รวมแอปแยก HR/ขนส่ง</span></div>
      <div><dt>บันทึกเอกสารล่าสุด</dt><dd>{ago(usage.lastDocumentAt, 'ยังไม่มี')}</dd><span className="meta">{usage.lastDocumentAt ? formatDate(usage.lastDocumentAt, true) : 'ยังไม่มีเอกสาร'}</span></div>
    </dl>
    <div>
      <h3 className="section-title">เอกสารที่บันทึกรายเดือน (6 เดือนล่าสุด)</h3>
      {usage.documentsByMonth === null ? <p className="meta">บริษัทนี้ใช้โครงสร้างข้อมูลรุ่นเก่า จึงนับเอกสารไม่ได้</p>
        : <table className="bar-table"><caption className="sr-only">จำนวนเอกสารที่บันทึกต่อเดือน</caption>
          <thead><tr><th scope="col">เดือน</th><th scope="col" className="num">เอกสาร</th><th scope="col"><span className="sr-only">สัดส่วน</span></th></tr></thead>
          <tbody>{months.map((m) => <tr key={m.month}><th scope="row">{monthName(m.month)}</th><td className="num">{n(m.count)}</td>
            <td>{m.count > 0 && <span className="bar" style={{ inlineSize: `${Math.round((m.count / max) * 100)}%` }} />}</td></tr>)}</tbody></table>}
      <p className="hint">นับเฉพาะจำนวนเอกสารที่บันทึกสำเร็จ ไม่อ่านเนื้อหาเอกสาร</p>
    </div>
  </div>
}

type SupportRequestItem = { id: string, mode: string, scope: string, minutes: number, reason: string, status: string, requesterName: string, approverName: string | null, createdAt: string, decisionReason?: string | null }
const supportStatus: Record<string, string> = {
  pending: 'รออนุมัติ', approved: 'อนุมัติแล้ว รอเข้า', rejected: 'ไม่อนุมัติ', launching: 'กำลังเข้า', launched: 'เข้าแล้ว', cancelled: 'ยกเลิก', failed: 'ไม่สำเร็จ', expired: 'หมดเวลา',
}

function CompanySupport({ ctx, data }: { ctx: ConsoleCtx, data: CompanyPageData }) {
  const canSee = has(ctx.staff, 'support') || has(ctx.staff, 'support_approver')
  // UIFIX2 S-M1 ผู้มีสิทธิ์ support: แผงเข้าช่วยเหลือแสดงรายการคำขอชุดเดียว (กดอนุมัติ/ยกเลิกแล้วอัปเดตในที่เดียว) ไม่ดึงซ้ำ
  const history = useLoad<{ items: SupportRequestItem[] }>(canSee && !data.can.support ? `/support/requests?tenantId=${data.company.id}` : null, ctx)
  if (!canSee) return <EmptyState icon="lifebuoy" title="ต้องมีสิทธิ์เข้าช่วยเหลือบริษัท" hint="เจ้าของกำหนดสิทธิ์ได้ที่หน้า ทีมผู้ให้บริการ" />
  if (data.can.support) return <div className="stack"><SupportAccessPanel tenantId={data.company.id} onSessionEnd={ctx.onSessionEnd} inTab tenantSuspended={data.status === 'suspended'} /></div>
  return <div className="stack">
    <div>
      <h3 className="section-title">คำขอเข้าช่วยเหลือบริษัทนี้</h3>
      {history.error && <Alert tone="error">{history.error}</Alert>}
      {!history.data && history.loading && <Skeleton rows={2} />}
      {history.data && (history.data.items.length ? <ul className="rows">{history.data.items.map((item) => <li key={item.id}><div className="row-main">
        <div className="row-title"><strong>{item.mode === 'break_glass' ? 'ฉุกเฉิน' : 'ตามที่บริษัทอนุญาต'}</strong><span className="meta">{item.scope === 'edit' ? 'แก้ไขได้' : 'ดูอย่างเดียว'} · {item.minutes} นาที</span>
          <Chip tone={item.status === 'launched' || item.status === 'approved' ? 'allowed' : item.status === 'pending' ? 'pending' : 'denied'}>{supportStatus[item.status] ?? item.status}</Chip></div>
        <span className="meta">{item.requesterName} · {formatDate(item.createdAt, true)}{item.approverName ? ` · ผู้อนุมัติ ${item.approverName}` : ''}</span>
        <p className="note">{item.reason}</p>
        {item.decisionReason && <p className="note meta">เหตุผลที่ไม่อนุมัติ: {item.decisionReason}</p>}
      </div></li>)}</ul> : <EmptyState icon="lifebuoy" title="ยังไม่เคยเข้าช่วยเหลือบริษัทนี้" />)}
    </div>
  </div>
}

type Note = { id: string, kind: string, body: string, author_name: string, created_at: string }
const noteKinds: [string, string][] = [['call', 'โทรศัพท์'], ['email', 'อีเมล'], ['chat', 'แชต'], ['meeting', 'ประชุม'], ['note', 'บันทึกทั่วไป']]

function CompanyNotes({ ctx, tenantId, onAdded }: { ctx: ConsoleCtx, tenantId: string, onAdded: () => void }) {
  const notes = useLoad<{ items: Note[] }>(`/console/companies/${tenantId}/notes`, ctx)
  const [error, setError] = useState('')
  const [length, setLength] = useState(0)
  const { busy, run } = useAct(ctx, setError)
  async function add(event: FormEvent<HTMLFormElement>) {
    const form = event.currentTarget
    const values = formValues(event)
    if (await run('/console/companies/' + tenantId + '/notes', { kind: values.kind, body: values.body }, 'บันทึกการติดต่อแล้ว')) {
      form.reset()
      setLength(0)
      void notes.reload()
      onAdded()
    }
  }
  return <div className="notes-layout">
    <form className="note-form" onSubmit={(event) => void add(event)}>
      <h3>เพิ่มบันทึก</h3>
      <label>ช่องทาง<select name="kind" defaultValue="call">{noteKinds.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
      <label>รายละเอียด<textarea name="body" rows={5} maxLength={2000} required onChange={(e) => setLength(e.target.value.length)} placeholder="ลูกค้าแจ้งเรื่องอะไร ตกลงกันอย่างไร ต้องทำอะไรต่อ" />
        <span className="hint split-hint"><span>ห้ามใส่รหัสผ่านหรือข้อมูลบัตร · แก้/ลบภายหลังไม่ได้</span><span>{length}/2000</span></span></label>
      {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
      <button className="btn primary" disabled={busy}><Icon name="note" size={16} />{busy ? 'กำลังบันทึก…' : 'บันทึก'}</button>
    </form>
    <div>
      {notes.error && <Alert tone="error">{notes.error}</Alert>}
      {!notes.data && notes.loading && <Skeleton rows={3} />}
      {notes.data && (notes.data.items.length ? <ol className="note-list">{notes.data.items.map((note) => <li key={note.id}>
        <div className="note-head"><span className="role">{noteKinds.find(([key]) => key === note.kind)?.[1] ?? note.kind}</span><strong>{note.author_name}</strong><span className="meta">{formatDate(note.created_at, true)}</span></div>
        <p className="note">{note.body}</p>
      </li>)}</ol> : <EmptyState icon="note" title="ยังไม่มีบันทึกการติดต่อ" hint="จดสิ่งที่คุยกับลูกค้าไว้ เพื่อนร่วมทีมจะเห็นประวัติเดียวกัน" />)}
    </div>
  </div>
}

function CompanyHistory({ ctx, tenantId }: { ctx: ConsoleCtx, tenantId: string }) {
  const audit = useLoad<{ items: AuditItem[], nextCursor: string | null }>(`/console/companies/${tenantId}/history`, ctx)
  const modules = useLoad<History[]>(`/companies/${tenantId}/history`, ctx)
  return <div className="history-grid">
    <div>
      <h3 className="section-title">การกระทำของผู้ให้บริการ</h3>
      {audit.error && <Alert tone="error">{audit.error}</Alert>}
      {!audit.data && audit.loading && <Skeleton rows={3} />}
      {audit.data && (audit.data.items.length ? <AuditRows items={audit.data.items} compact hideTenant /> : <EmptyState icon="history" title="ยังไม่มีบันทึก" />)}
    </div>
    <div>
      <h3 className="section-title">ประวัติสิทธิ์โมดูล</h3>
      {modules.error && <Alert tone="error">{modules.error}</Alert>}
      {!modules.data && modules.loading && <Skeleton rows={3} />}
      {modules.data && (modules.data.length ? <ol className="timeline compact">{modules.data.map((entry, i) => <li key={i} className={entry.action === 'grant' ? 'grant' : 'revoke'}>
        <span className="tl-dot" aria-hidden="true"><Icon name={entry.action === 'grant' ? 'check' : 'x'} size={12} /></span>
        <div><strong>{entry.action === 'grant' ? 'อนุญาต' : 'ถอนสิทธิ์'} {moduleLabels[entry.module_code] ?? entry.module_code}</strong>
          <div className="meta">{formatDate(entry.created_at, true)} · {entry.actor}</div>{entry.note && <div className="note">{entry.note}</div>}</div>
      </li>)}</ol> : <EmptyState icon="history" title="ยังไม่เคยเปลี่ยนสิทธิ์โมดูล" />)}
    </div>
  </div>
}

// ---------------- ผู้ใช้ทั้งระบบ ----------------

type UserSummary = { userId: string, username: string, displayName: string, createdAt: string | null, status: string, locked: boolean, activeCompanies: number | null, companies: number | null }
type UserPageData = {
  user: UserSummary, status: string, suspension: { reason: string, suspendedAt: string | null } | null
  lock: { locked: boolean, failures: number, until: string | null, limit: number | null }
  sessions: { open: number, lastSeenAt: string | null }
  memberships: { tenantId: string, tenantCode: string, companyName: string, status: string, tenantSuspended: boolean, isSuperUser: boolean }[]
  events: { action: string, reason: string, createdAt: string | null, requestId: string | null }[]
  can: { manage: boolean, resetLink?: boolean }
  resetLink?: { pending: boolean, channel: 'provider' | 'tenant' | null, expiresAt: string | null } // SVC-OPS-1229 แพ็ก 2
  approverAccount?: boolean // SVC-OPS-APPROVER บัญชีผู้อนุมัติ: คอนโซลออกลิงก์ตั้งรหัสผ่านไม่ได้ ทีมปฏิบัติการดูแล
}

export function UsersPage({ ctx, q }: { ctx: ConsoleCtx, q: string }) {
  const [term, setTerm] = useState(q)
  const results = useLoad<{ items: UserSummary[] }>(q.trim().length >= 2 ? `/console/users?${new URLSearchParams({ q: q.trim() })}` : null, ctx)
  function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    ctx.go(`#/users?q=${encodeURIComponent(term.trim())}`)
  }
  if (!canReadUsers(ctx.staff)) return <>
    <PageHeader title="ผู้ใช้ทั้งระบบ" purpose="ค้นหาผู้ใช้ของทุกบริษัท" />
    <section className="panel"><EmptyState icon="users" title="คุณยังไม่มีสิทธิ์ดูผู้ใช้ทั้งระบบ" hint="ต้องมีสิทธิ์จัดการบัญชีลูกค้า อนุมัติระงับ/เปิดบริษัท หรือเข้าช่วยเหลือบริษัท" /></section>
  </>
  return <>
    <PageHeader title="ผู้ใช้ทั้งระบบ" purpose="ค้นหาผู้ใช้ของทุกบริษัทด้วยชื่อหรือชื่อผู้ใช้ ดูว่าอยู่บริษัทไหน และช่วยเมื่อเข้าระบบไม่ได้" />
    <section className="panel">
      <form className="filter-bar" role="search" onSubmit={search}>
        <label className="grow">ชื่อหรือชื่อผู้ใช้<span className="search"><Icon name="search" size={17} />
          <input type="search" name="q" value={term} onChange={(e) => setTerm(e.target.value)} minLength={2} maxLength={100} placeholder="พิมพ์อย่างน้อย 2 ตัวอักษร" autoFocus /></span></label>
        <div className="filter-buttons"><button className="btn primary" disabled={term.trim().length < 2}><Icon name="search" size={16} />ค้นหา</button></div>
      </form>
      {q.trim().length < 2 && <EmptyState icon="users" title="เริ่มจากค้นหาผู้ใช้" hint="ระบบไม่แสดงรายชื่อทั้งหมด เพื่อไม่เปิดข้อมูลผู้ใช้เกินจำเป็น ทุกการค้นหาถูกบันทึก" />}
      {results.error && <LoadError error={results.error} onRetry={() => void results.reload()} />}
      {results.loading && !results.data && <Skeleton rows={4} />}
      {results.data && q.trim().length >= 2 && (results.data.items.length === 0
        ? <EmptyState icon="search" title={`ไม่พบผู้ใช้ “${q}”`} hint="ลองค้นด้วยชื่อผู้ใช้ที่ใช้เข้าระบบ หรือบางส่วนของชื่อ" />
        : <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">ผู้ใช้</th><th scope="col">สถานะ</th><th scope="col" className="num">บริษัทที่ใช้งาน</th><th scope="col">ลงทะเบียน</th><th scope="col"><span className="sr-only">เปิด</span></th></tr></thead>
          <tbody>{results.data.items.map((u) => <tr key={u.userId} className={u.status === 'suspended' ? 'is-suspended' : undefined}>
            <td><a className="strong-link" href={`#/users/${u.userId}`}>{u.displayName}</a><span className="code block">{u.username}</span></td>
            <td><span className="chip-row"><StatusChip status={u.status} />{u.locked && <Chip tone="pending">ล็อกจากรหัสผิด</Chip>}</span></td>
            <td className="num">{n(u.activeCompanies)} <span className="meta">/ {n(u.companies)}</span></td>
            <td>{formatDate(u.createdAt)}</td>
            <td className="row-go"><a href={`#/users/${u.userId}`} aria-label={`เปิด ${u.displayName}`}><Icon name="arrow" size={16} /></a></td>
          </tr>)}</tbody>
        </table></div>)}
    </section>
  </>
}

const eventLabels: Record<string, string> = {
  'user.sessions_revoke': 'บังคับออกจากระบบ', 'user.unlock': 'ปลดล็อก', 'user.suspend': 'ระงับทั้งระบบ', 'user.resume': 'คืนสิทธิ์',
  'user.password_reset_link': 'ออกลิงก์ตั้งรหัสผ่านใหม่', // SVC-OPS-1229 แพ็ก 2
  'approver.disable': 'ปิดผู้อนุมัติ', 'approver.enable': 'เปิดผู้อนุมัติคืน', // SVC-OPS-APPROVER
}

export function UserPage({ ctx, id }: { ctx: ConsoleCtx, id: string }) {
  const { data, error, loading, reload } = useLoad<UserPageData>(`/console/users/${id}`, ctx)
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [actError, setActError] = useState('')
  const { busy, run } = useAct(ctx, setActError)
  const [issued, setIssued] = useState<ResetLink>() // SVC-OPS-1229 แพ็ก 2 ลิงก์ที่เพิ่งออก (อยู่ในหน้านี้เท่านั้น)
  if (!data) return <>
    <PageHeader title="ผู้ใช้" purpose="กำลังเปิดข้อมูลผู้ใช้" back={{ href: '#/users', label: 'ผู้ใช้ทั้งระบบ' }} />
    {error ? <LoadError error={error} onRetry={() => void reload()} /> : loading && <Skeleton rows={5} />}
  </>
  const suspended = data.status === 'suspended'
  const who = <>{data.user.displayName} · <span className="code">{data.user.username}</span></>
  const act = (path: string, extra: Record<string, unknown>, done: string) => (reason?: string) =>
    void run(`/console/users/${id}/${path}`, { ...extra, reason }, done).then((ok) => ok && reload())
  const supers = data.memberships.filter((m) => m.isSuperUser && m.status === 'active' && !m.tenantSuspended)
  // SVC-OPS-1229 แพ็ก 2 ผู้ใช้ที่เป็น Super User ของบริษัทใด ต้องให้ผู้อนุมัติคนที่สองอนุมัติก่อนออกลิงก์ (Core ตรวจซ้ำ)
  const resetNeedsApproval = data.memberships.some((m) => m.isSuperUser && m.status !== 'removed')
  const approverAccount = data.approverAccount === true // SVC-OPS-APPROVER
  const resetDetails = [{ label: 'ผู้ใช้', value: who }, ...(data.resetLink?.pending ? [{ label: 'ลิงก์เดิมที่ยังใช้ได้', value: `หมดอายุ ${formatDate(data.resetLink.expiresAt, true)} จะใช้ไม่ได้ทันที` }] : [])]
  const resetButton = data.can.resetLink && <button type="button" className="btn" disabled={busy || suspended || approverAccount} data-testid="reset-link-button"
    title={approverAccount ? 'บัญชีผู้อนุมัติ: ถ้าลืมรหัสผ่านให้แจ้งทีมปฏิบัติการ' : suspended ? 'คืนสิทธิ์ผู้ใช้ก่อน จึงออกลิงก์ตั้งรหัสผ่านได้' : undefined} onClick={() => setConfirm(resetNeedsApproval ? {
      title: 'ขออนุมัติลิงก์ตั้งรหัสผ่านใหม่?', tone: 'primary', confirmLabel: 'ส่งคำขอ',
      description: 'ผู้ใช้นี้เป็น Super User ต้องให้เจ้าหน้าที่ที่มีสิทธิ์อนุมัติอีกคนอนุมัติก่อน ลิงก์จะแสดงครั้งเดียวกับผู้อนุมัติ',
      details: resetDetails, reasonLabel: 'ยืนยันตัวตนผู้ติดต่ออย่างไร',
      onConfirm: (reason) => void run(`/console/users/${id}/password-reset-request`, { reason }, 'ส่งคำขอให้ผู้อนุมัติแล้ว'),
    } : {
      title: 'ออกลิงก์ตั้งรหัสผ่านใหม่?', tone: 'primary', confirmLabel: 'ออกลิงก์',
      description: 'ลิงก์ใช้ได้ครั้งเดียวภายใน 24 ชั่วโมง แสดงครั้งเดียวให้คัดลอก ระบบไม่ส่งอีเมล ใครถือลิงก์ก็ตั้งรหัสผ่านของบัญชีนี้ได้ ส่งให้เจ้าของบัญชีเองเท่านั้น',
      details: resetDetails, reasonLabel: 'ยืนยันตัวตนผู้ติดต่ออย่างไร',
      onConfirm: (reason) => void run<ResetLink>(`/console/users/${id}/password-reset-link`, { reason }, 'ออกลิงก์แล้ว').then((got) => { if (got) { setIssued(got); void reload() } }),
    })}><Icon name="key" size={16} />{resetNeedsApproval ? 'ขออนุมัติลิงก์ตั้งรหัสผ่าน' : 'ออกลิงก์ตั้งรหัสผ่าน'}</button>
  return <>
    <PageHeader back={{ href: '#/users', label: 'ผู้ใช้ทั้งระบบ' }}
      title={<span className="title-with-chip">{data.user.displayName}<StatusChip status={data.status} />{data.lock.locked && <Chip tone="pending">ล็อกจากรหัสผิด</Chip>}</span>}
      purpose={<><span className="code">{data.user.username}</span> · ลงทะเบียน {formatDate(data.user.createdAt)} · ใช้งานล่าสุด {ago(data.sessions.lastSeenAt, 'ยังไม่เคย')}</>}
      action={data.can.manage && <>
        {resetButton}
        <button type="button" className="btn" disabled={busy} onClick={() => setConfirm({
          title: 'บังคับออกจากระบบทุกอุปกรณ์?', confirmLabel: 'บังคับออก', description: 'ผู้ใช้ต้องเข้าระบบใหม่ทุกเครื่อง ทุกบริษัท รวมแอป HR/ขนส่ง ใช้เมื่อสงสัยว่ามีคนอื่นใช้บัญชีหรือเครื่องหาย',
          details: [{ label: 'ผู้ใช้', value: who }, { label: 'เซสชันที่เปิดอยู่', value: `${data.sessions.open} รายการ` }], reasonLabel: 'เหตุผล',
          onConfirm: act('revoke-sessions', {}, 'บังคับออกจากระบบแล้ว'),
        })}><Icon name="logout" size={16} />บังคับออก</button>
        <button type="button" className="btn" disabled={busy || !data.lock.locked} title={data.lock.locked ? undefined : 'บัญชีนี้ไม่ได้ถูกล็อก'} onClick={() => setConfirm({
          title: 'ปลดล็อกบัญชีนี้?', tone: 'primary', confirmLabel: 'ปลดล็อก', description: 'ล้างตัวนับการใส่รหัสผิด ผู้ใช้ลองเข้าระบบได้ทันที ควรยืนยันตัวตนผู้ติดต่อก่อน',
          details: [{ label: 'ผู้ใช้', value: who }, { label: 'ใส่รหัสผิด', value: `${data.lock.failures} ครั้ง` }], reasonLabel: 'ยืนยันตัวตนอย่างไร',
          onConfirm: act('unlock', {}, 'ปลดล็อกแล้ว'),
        })}><Icon name="unlock" size={16} />ปลดล็อก</button>
        <button type="button" className={suspended ? 'btn primary' : 'btn danger-outline'} disabled={busy} onClick={() => setConfirm(suspended ? {
          title: 'คืนสิทธิ์ให้ผู้ใช้นี้?', tone: 'primary', confirmLabel: 'คืนสิทธิ์', description: 'ผู้ใช้เข้าระบบได้อีกครั้งตามสิทธิ์เดิมในแต่ละบริษัท',
          details: [{ label: 'ผู้ใช้', value: who }], reasonLabel: 'เหตุผลที่คืนสิทธิ์', onConfirm: act('suspension', { action: 'resume' }, 'คืนสิทธิ์แล้ว'),
        } : {
          title: 'ระงับผู้ใช้นี้ทั้งระบบ?', confirmLabel: 'ระงับผู้ใช้', description: <>ผู้ใช้ถูกออกจากระบบทันทีและเข้าไม่ได้ทุกบริษัทจนกว่าจะคืนสิทธิ์ บทบาทในบริษัทไม่ถูกลบ
            {supers.length > 0 && <> · เป็น Super User ของ {supers.map((m) => m.tenantCode).join(', ')} ถ้าเป็นคนสุดท้ายระบบจะไม่ยอมให้ระงับ</>}</>,
          details: [{ label: 'ผู้ใช้', value: who }, { label: 'บริษัทที่ได้รับผล', value: `${data.memberships.filter((m) => m.status === 'active').length} บริษัท` }],
          reasonLabel: 'เหตุผลที่ระงับ', onConfirm: act('suspension', { action: 'suspend' }, 'ระงับผู้ใช้แล้ว'),
        })}><Icon name={suspended ? 'power' : 'ban'} size={16} />{suspended ? 'คืนสิทธิ์' : 'ระงับผู้ใช้'}</button>
      </>} />
    {actError && <Alert tone="error" onClose={() => setActError('')}>{actError}</Alert>}
    {suspended && data.suspension && <div className="callout danger-callout"><Icon name="ban" /><span><strong>ระงับทั้งระบบตั้งแต่ {formatDate(data.suspension.suspendedAt, true)}</strong><p>เหตุผล: {data.suspension.reason}</p></span></div>}
    <div className="user-grid">
      <section className="panel" aria-labelledby="memberships-title">
        <div className="panel-head"><h2 id="memberships-title">บริษัทที่เป็นสมาชิก</h2><span className="meta">{data.memberships.length} บริษัท</span></div>
        {data.memberships.length ? <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">บริษัท</th><th scope="col">สมาชิก</th><th scope="col">บทบาท</th></tr></thead>
          <tbody>{data.memberships.map((m) => <tr key={m.tenantId}>
            <td><a className="strong-link" href={`#/companies/${m.tenantId}`}>{m.companyName}</a><span className="code block">{m.tenantCode}</span></td>
            <td><span className="chip-row"><Chip tone={m.status === 'active' ? 'allowed' : 'denied'}>{m.status === 'active' ? 'ใช้งาน' : m.status === 'suspended' ? 'ถูกระงับในบริษัท' : m.status === 'removed' ? 'ถอนออกแล้ว' : 'ไม่ทราบ'}</Chip>
              {m.tenantSuspended && <Chip tone="bad">บริษัทถูกระงับ</Chip>}</span></td>
            <td>{m.isSuperUser ? <span className="role owner">Super User</span> : <span className="meta">สมาชิก</span>}</td>
          </tr>)}</tbody>
        </table></div> : <EmptyState icon="building" title="ยังไม่ได้อยู่บริษัทใด" />}
      </section>
      <section className="panel" aria-labelledby="signin-title">
        <div className="panel-head"><h2 id="signin-title">การเข้าสู่ระบบ</h2></div>
        <dl className="facts">
          <div><dt>เซสชันที่เปิดอยู่</dt><dd>{data.sessions.open}</dd></div>
          <div><dt>ใช้งานล่าสุด</dt><dd>{data.sessions.lastSeenAt ? formatDate(data.sessions.lastSeenAt, true) : 'ยังไม่เคย'}</dd></div>
          <div><dt>ใส่รหัสผิดติดกัน</dt><dd>{data.lock.failures}{data.lock.limit ? ` จาก ${data.lock.limit} ครั้ง` : ''}{data.lock.locked && data.lock.until && <span className="tone-bad"> · ล็อกถึง {formatDate(data.lock.until, true)}</span>}</dd></div>
        </dl>
        {/* SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านที่ยังใช้ได้ (ไม่แสดงลิงก์) */}
        <dl className="facts"><div><dt>ลิงก์ตั้งรหัสผ่านที่ยังใช้ได้</dt><dd data-testid="reset-link-pending">{data.resetLink?.pending
          ? <>มี · {data.resetLink.channel === 'tenant' ? 'Super User ของบริษัทออกให้' : 'ผู้ให้บริการออกให้'} · หมดอายุ {formatDate(data.resetLink.expiresAt, true)}</> : 'ไม่มี'}</dd></div></dl>
        {approverAccount
          ? <p className="hint" data-testid="reset-link-approver">บัญชีนี้เป็นผู้อนุมัติที่หน้าอนุมัติ คอนโซลออกลิงก์ตั้งรหัสผ่านให้ไม่ได้ ถ้าผู้อนุมัติลืมรหัสผ่านให้แจ้งทีมปฏิบัติการ</p>
          : <p className="hint">ลืมรหัสผ่าน: ยืนยันตัวตนผู้ติดต่อก่อน แล้วกด "ออกลิงก์ตั้งรหัสผ่าน" ลิงก์ใช้ได้ครั้งเดียวภายใน 24 ชั่วโมง (Super User ต้องมีผู้อนุมัติอีกคน)</p>}
      </section>
    </div>
    <section className="panel" aria-labelledby="user-events-title">
      <div className="panel-head"><h2 id="user-events-title">ประวัติการดูแลโดยผู้ให้บริการ</h2></div>
      {data.events.length ? <ol className="timeline compact">{data.events.map((e, i) => <li key={i} className="neutral">
        <span className="tl-dot" aria-hidden="true"><Icon name="history" size={12} /></span>
        <div><strong>{eventLabels[e.action] ?? e.action}</strong><div className="meta">{formatDate(e.createdAt, true)}{e.requestId && <> · รหัสอ้างอิง <span className="code">{e.requestId}</span></>}</div><div className="note">{e.reason}</div></div>
      </li>)}</ol> : <EmptyState icon="history" title="ยังไม่เคยมีการดูแลบัญชีนี้" />}
    </section>
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
    {issued && <ResetLinkOnce issued={issued} who={`${data.user.displayName} · ${data.user.username}`} onClose={() => setIssued(undefined)} />}
  </>
}

// ---------------- รออนุมัติ ----------------

type ApprovalItem = {
  type: string, id: string, tenantId: string | null, tenantCode: string | null, tenantName: string | null, requesterId: string, requesterName: string,
  reason: string, createdAt: string, status: string, mine: boolean, canApprove: boolean, canReject: boolean, canCancel: boolean, canCheck?: boolean,
  expiresAt?: string | null, approverName?: string | null,
  userId?: string | null, userLabel?: string | null, // SVC-OPS-1229 แพ็ก 2
  detail?: { scope?: string, minutes?: number, approvalId?: string, expiresAt?: string },
}
type ApprovalHistory = { type: string, id: string, tenant_code: string | null, tenant_name: string | null, requester_name: string, approver_name: string | null, status: string, reason: string, decision_reason: string | null, failure_code: string | null, decided_at: string }
type Approvals = { items: ApprovalItem[], history: ApprovalHistory[], can: { customerApprover: boolean, supportApprover: boolean, owner: boolean } }

const approvalTypes: Record<string, { label: string, what: (item: { tenantName: string | null, userLabel?: string | null }) => string, group: string }> = {
  tenant_suspend: { label: 'ระงับบริษัท', what: (i) => `ระงับการใช้งานของ ${i.tenantName}`, group: 'tenant' },
  tenant_resume: { label: 'เปิดบริษัทอีกครั้ง', what: (i) => `เปิดให้ ${i.tenantName} ใช้งานอีกครั้ง`, group: 'tenant' },
  support_break_glass: { label: 'ช่วยเหลือฉุกเฉิน', what: (i) => `เข้าช่วยเหลือ ${i.tenantName} โดยบริษัทยังไม่ได้อนุญาต`, group: 'support' },
  create_tenant: { label: 'สร้างบริษัท', what: (i) => `สร้างบริษัทใหม่ ${i.tenantName}`, group: 'provision' },
  assign_super_user: { label: 'แต่งตั้ง Super User', what: (i) => `แต่งตั้ง Super User ของ ${i.tenantName}`, group: 'provision' },
  revoke_super_user: { label: 'ถอน Super User', what: (i) => `ถอน Super User ของ ${i.tenantName}`, group: 'provision' },
  reissue_super_user_invite: { label: 'ออกลิงก์เชิญ Super User ใหม่', what: (i) => `ออกลิงก์เชิญ Super User คนแรกของ ${i.tenantName} ใหม่`, group: 'provision' }, // SVC-OPS-1229 แพ็ก 1
  user_password_reset: { label: 'ลิงก์ตั้งรหัสผ่านใหม่', what: (i) => `ออกลิงก์ตั้งรหัสผ่านใหม่ให้ ${i.userLabel ?? 'ผู้ใช้'} (Super User ของ ${i.tenantName})`, group: 'user' }, // SVC-OPS-1229 แพ็ก 2
  // SVC-OPS-APPROVER ปิด/เปิดคืนผู้อนุมัติของหน้าอนุมัติใน Core (ผู้อนุมัติใหม่ทีมปฏิบัติการลงทะเบียน)
  approver_enable: { label: 'เปิดผู้อนุมัติคืน', what: (i) => `ให้ ${i.userLabel ?? 'บัญชีนี้'} กลับมาเป็นผู้อนุมัติ (เข้าหน้าอนุมัติใน Core ได้)`, group: 'approver' },
  approver_disable: { label: 'ปิดผู้อนุมัติ', what: (i) => `เลิกให้ ${i.userLabel ?? 'บัญชีนี้'} เป็นผู้อนุมัติ และออกจากหน้าอนุมัติทันที`, group: 'approver' },
  // SVC-OPS-1229 แพ็ก 6
  tenant_close: { label: 'ปิดบริษัท', what: (i) => `ปิด ${i.tenantName} (ดู/ส่งออกได้ บันทึกไม่ได้ เก็บข้อมูล 5 ปี)`, group: 'tenant' },
  tenant_reopen: { label: 'เปิดบริษัทคืน', what: (i) => `เปิด ${i.tenantName} ที่ปิดแล้วให้บันทึกได้อีกครั้ง`, group: 'tenant' },
  tenant_export: { label: 'ส่งออกข้อมูลทั้งชุด', what: (i) => `ออกลิงก์ดาวน์โหลดข้อมูลทั้งชุดของ ${i.tenantName}`, group: 'tenant' },
}
const historyStatus: Record<string, [string, 'allowed' | 'denied' | 'bad' | 'pending']> = {
  approved: ['อนุมัติแล้ว', 'allowed'], launched: ['อนุมัติและเข้าแล้ว', 'allowed'], launching: ['อนุมัติแล้ว', 'allowed'], rejected: ['ไม่อนุมัติ', 'bad'],
  cancelled: ['ผู้ขอยกเลิก', 'denied'], failed: ['ไม่สำเร็จ', 'bad'], expired: ['หมดเวลา', 'denied'],
}
// SVC-FIX (SVC-SEC L5/L6) คำขอระงับ/เปิดบริษัท: หมดอายุ 72 ชม. และผลที่ Core ไม่ได้ดำเนินการ
const tenantHistoryStatus: Record<string, [string, 'allowed' | 'denied' | 'bad' | 'pending']> = {
  expired: ['หมดอายุ (ไม่มีผู้อนุมัติใน 72 ชม.)', 'denied'],
}
// UIFIX2 S-S2 รหัสที่ไม่มีคำแปลแสดงเป็น "Core ปฏิเสธ (รหัส …)" ไม่โชว์รหัสอังกฤษลอย ๆ
const failureLabel: Record<string, string> = {
  NOT_APPLIED: 'Core ไม่ได้ดำเนินการ ต้องส่งคำขอใหม่', TENANT_NOT_FOUND: 'ไม่พบบริษัทใน Core', FORBIDDEN: 'Core ไม่อนุญาตคำขอนี้',
  STATE_CONFLICT: 'สถานะใน Core เปลี่ยนไปแล้ว', TIMEOUT: 'Core ตอบช้าเกินกำหนด',
  // SVC-OPS-APPROVER
  UNKNOWN_RESULT: 'ไม่ทราบผลจาก Core ตรวจสถานะจริงในหน้าผู้อนุมัติ แล้วขอใหม่ถ้ายังจำเป็น', BAD_RESPONSE: 'Core ตอบไม่ตรงกับคำขอ ตรวจสถานะจริงก่อนขอใหม่',
  ALREADY_USED: 'คำขอนี้ถูกใช้ที่ Core แล้ว', SAME_PERSON: 'ผู้ขอ ผู้อนุมัติ และบุคคลเป้าหมายต้องเป็นคนละคน', APPROVER_LINKED: 'ผู้อนุมัติเพิ่งได้สิทธิ์จากผู้ขอ ต้องให้คนอื่นอนุมัติ',
  REQUEST_EXPIRED: 'เลยเวลาที่ Core รับคำขอ ต้องขอใหม่', NOT_FOUND: 'ไม่พบบัญชีใน Core', REJECTED: 'Core ไม่รับคำขอนี้',
  NOT_REGISTERED: 'ไม่อยู่ในทะเบียน หรือไม่ได้ถูกปิดจากคอนโซล ทีมปฏิบัติการเป็นผู้ลงทะเบียน', OPERATIONS_DISABLED: 'ทีมปฏิบัติการปิดบุคคลนี้ไว้ เปิดคืนจากคอนโซลไม่ได้',
  RESET_PENDING: 'บัญชีมีลิงก์ตั้งรหัสผ่านค้าง ให้ทีมปฏิบัติการตรวจก่อน', RESET_RECENT: 'บัญชีเพิ่งตั้งรหัสผ่านภายใน 72 ชั่วโมง ให้ทีมปฏิบัติการตรวจก่อน',
  APPROVER_ACCOUNT: 'บัญชีผู้อนุมัติ ลิงก์ตั้งรหัสผ่านให้ทีมปฏิบัติการดูแล',
}
const draftStatus: Record<string, string> = { drafted: 'รอผู้อนุมัติยืนยันที่ Core', approved: 'อนุมัติแล้ว รอส่งไป Core', submitting: 'กำลังส่ง', unconfirmed: 'ยังไม่ทราบผลจาก Core' }

export function ApprovalsPage({ ctx }: { ctx: ConsoleCtx }) {
  const { data, error, loading, reload } = useLoad<Approvals>('/console/approvals', ctx)
  const [filter, setFilter] = useState<'all' | 'tenant' | 'user' | 'support' | 'provision' | 'approver'>('all')
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [actError, setActError] = useState('')
  const { busy, run } = useAct(ctx, setActError)
  const done = (ok: unknown) => { if (ok) void reload() }
  const [issued, setIssued] = useState<{ link: ResetLink, who: string }>() // SVC-OPS-1229 แพ็ก 2 ลิงก์จากการอนุมัติ (แสดงครั้งเดียว)
  const [exportIssued, setExportIssued] = useState<{ link: ExportLink, company: string }>() // SVC-OPS-1229 แพ็ก 6

  function approve(item: ApprovalItem) {
    const info = approvalTypes[item.type]
    const support = item.type === 'support_break_glass'
    if (item.type === 'user_password_reset') return setConfirm({ // SVC-OPS-1229 แพ็ก 2
      title: `อนุมัติ: ${info.label}?`, tone: 'primary', confirmLabel: 'อนุมัติและออกลิงก์',
      description: 'ลิงก์แสดงครั้งเดียวกับคุณ ใช้ได้ครั้งเดียวภายใน 24 ชั่วโมง ส่งให้เจ้าของบัญชีเองเท่านั้น ลิงก์เดิมที่ยังใช้ได้จะใช้ไม่ได้ทันที',
      details: [{ label: 'เรื่อง', value: info.what(item) }, { label: 'ผู้ขอ', value: item.requesterName }, { label: 'เหตุผล', value: `“${item.reason}”` }],
      onConfirm: () => void run<ResetLink>(`/console/admin-requests/${item.id}/approve`, {}, 'อนุมัติแล้ว').then((got) => {
        if (got?.link) setIssued({ link: got, who: item.userLabel ?? '' })
        done(got)
      }),
    })
    if (item.type === 'tenant_export') return setConfirm({ // SVC-OPS-1229 แพ็ก 6 ลิงก์ดาวน์โหลดแสดงครั้งเดียวกับผู้อนุมัติ
      title: `อนุมัติ: ${info.label}?`, tone: 'primary', confirmLabel: 'อนุมัติและออกลิงก์',
      description: 'ลิงก์แสดงครั้งเดียวกับคุณ ใช้ได้ภายใน 24 ชั่วโมง ไม่เกิน 3 ครั้ง ระบบไม่เก็บไฟล์และไม่เก็บลิงก์ ส่งให้ลูกค้าเองทางช่องทางที่ยืนยันตัวตนแล้ว',
      details: [{ label: 'เรื่อง', value: info.what(item) }, { label: 'ผู้ขอ', value: item.requesterName }, { label: 'เหตุผล', value: `“${item.reason}”` }],
      onConfirm: () => void run<ExportLink>(`/console/admin-requests/${item.id}/approve`, {}, 'อนุมัติแล้ว').then((got) => {
        if (got?.link) setExportIssued({ link: got, company: item.tenantName ?? '' })
        done(got)
      }),
    })
    if (item.type === 'approver_enable' || item.type === 'approver_disable') return setConfirm({ // SVC-OPS-APPROVER
      title: `อนุมัติ: ${info.label}?`, tone: item.type === 'approver_disable' ? 'danger' : 'primary', confirmLabel: 'อนุมัติ',
      description: item.type === 'approver_enable'
        ? 'บัญชีนี้จะกลับมายืนยันคำขอสร้างบริษัท/Super User ที่หน้าอนุมัติใน Core ได้ และทุกเซสชันเดิมของบัญชีถูกปิด คุณต้องไม่ใช่ผู้ขอและไม่ใช่เจ้าของบัญชีนี้ Core ตรวจซ้ำทุกเงื่อนไขก่อนบันทึก'
        : 'บัญชีนี้จะยืนยันคำขอที่หน้าอนุมัติไม่ได้อีก และถูกออกจากหน้าอนุมัติทันที การยืนยันที่ยังไม่ถูกใช้จะใช้ไม่ได้',
      details: [{ label: 'เรื่อง', value: info.what(item) }, { label: 'ผู้ขอ', value: item.requesterName }, { label: 'เหตุผล', value: `“${item.reason}”` }],
      onConfirm: () => void run(`/console/admin-requests/${item.id}/approve`, {}, 'อนุมัติแล้ว').then(done),
    })
    setConfirm({
      title: `อนุมัติ: ${info.label}?`, tone: item.type === 'tenant_suspend' || item.type === 'tenant_close' ? 'danger' : 'primary', confirmLabel: 'อนุมัติ', // tenant_close: แพ็ก 6
      description: item.type === 'tenant_suspend' ? 'ผู้ใช้ทุกคนของบริษัทจะถูกออกจากระบบทันทีและเข้าไม่ได้จนกว่าจะเปิดคืน'
        : item.type === 'tenant_close' ? 'ผู้ใช้ยังเข้าระบบ ดู และส่งออกข้อมูลได้ แต่บันทึกหรือแก้ไขไม่ได้ทันที เก็บข้อมูล 5 ปีนับจากวันนี้ คำเชิญที่ยังไม่ได้ใช้จะถูกยกเลิก' // SVC-OPS-1229 แพ็ก 6
        : item.type === 'tenant_reopen' ? 'ผู้ใช้ของบริษัทบันทึกและแก้ไขข้อมูลได้อีกครั้งทันที' // SVC-OPS-1229 แพ็ก 6
        : support ? `${item.requesterName} จะเข้าบริษัทได้ภายในเวลาที่ขอ หลังกดเข้าเอง` : 'ผู้ใช้ของบริษัทเข้าระบบได้อีกครั้งทันที',
      details: [{ label: 'เรื่อง', value: info.what(item) }, { label: 'ผู้ขอ', value: item.requesterName }, { label: 'เหตุผล', value: `“${item.reason}”` },
        ...(support ? [{ label: 'ขอบเขต', value: `${item.detail?.scope === 'edit' ? 'แก้ไขได้' : 'ดูอย่างเดียว'} · ${item.detail?.minutes} นาที` }] : [])],
      onConfirm: () => void run(support ? `/support/requests/${item.id}/approve` : `/console/admin-requests/${item.id}/approve`, {}, 'อนุมัติแล้ว').then(done),
    })
  }
  function reject(item: ApprovalItem) {
    const support = item.type === 'support_break_glass'
    setConfirm({
      title: `ไม่อนุมัติ: ${approvalTypes[item.type].label}?`, confirmLabel: 'ไม่อนุมัติ', reasonLabel: 'เหตุผลที่ไม่อนุมัติ',
      description: `${item.requesterName} จะเห็นเหตุผลนี้ และต้องส่งคำขอใหม่หากยังจำเป็น`,
      details: [{ label: 'เรื่อง', value: approvalTypes[item.type].what(item) }],
      onConfirm: (reason) => void run(support ? `/support/requests/${item.id}/reject` : `/console/admin-requests/${item.id}/reject`, { reason }, 'บันทึกการไม่อนุมัติแล้ว').then(done),
    })
  }
  function cancel(item: ApprovalItem) {
    const support = item.type === 'support_break_glass'
    setConfirm({
      title: 'ยกเลิกคำขอของคุณ?', confirmLabel: 'ยกเลิกคำขอ', description: 'คำขอจะออกจากกล่องรออนุมัติ',
      onConfirm: () => void run(support ? `/support/requests/${item.id}/cancel` : `/console/admin-requests/${item.id}/cancel`, {}, 'ยกเลิกคำขอแล้ว').then(done),
    })
  }
  const check = (item: ApprovalItem) => void run(`/provision/drafts/${item.id}/check`, {}, 'ตรวจสถานะอนุมัติแล้ว').then(done)

  const items = data?.items.filter((item) => filter === 'all' || approvalTypes[item.type]?.group === filter) ?? []
  const count = (group: string) => data?.items.filter((item) => approvalTypes[item.type]?.group === group).length ?? 0
  return <>
    <PageHeader title="รออนุมัติ" purpose="ทุกเรื่องที่ต้องให้คนที่สองตัดสิน อยู่ในที่เดียว ผู้ขออนุมัติคำขอของตัวเองไม่ได้"
      action={<button type="button" className="btn" disabled={loading} onClick={() => void reload()}><Icon name="refresh" size={16} />โหลดใหม่</button>} />
    {actError && <Alert tone="error" onClose={() => setActError('')}>{actError}</Alert>}
    {error && !data && <LoadError error={error} onRetry={() => void reload()} />}
    {!data && loading && <Skeleton rows={4} />}
    {data && <>
      <div className="seg" role="radiogroup" aria-label="กรองประเภทคำขอ">
        {([['all', 'ทั้งหมด', data.items.length], ['tenant', 'ระงับ/ปิด/ส่งออกบริษัท', count('tenant')], ['user', 'ลิงก์ตั้งรหัสผ่าน', count('user')], ['support', 'ช่วยเหลือฉุกเฉิน', count('support')],
          ...(count('approver') ? [['approver', 'ผู้อนุมัติ', count('approver')]] : []), // SVC-OPS-APPROVER
          ...(data.can.owner ? [['provision', 'สร้างบริษัท/Super User', count('provision')]] : [])] as [typeof filter, string, number][]).map(([key, label, c]) =>
          <button key={key} type="button" role="radio" aria-checked={filter === key} onClick={() => setFilter(key)}>{label} <span className="count">{c}</span></button>)}
      </div>
      <section className="panel" aria-label="คำขอที่รอตัดสิน">
        {items.length === 0 ? <EmptyState icon="inbox" title="ไม่มีเรื่องรออนุมัติ" hint="เมื่อเพื่อนร่วมทีมขอระงับบริษัทหรือขอเข้าช่วยเหลือฉุกเฉิน คำขอจะมาที่นี่" />
          : <ul className="approvals">{items.map((item) => {
            const info = approvalTypes[item.type] ?? { label: item.type, what: () => item.tenantName ?? '', group: 'other' }
            const provision = info.group === 'provision'
            return <li key={`${item.type}:${item.id}`} className={item.canApprove ? 'actionable' : undefined}>
              <div className="approval-main">
                <div className="row-title"><span className={`type-tag ${info.group}`}>{info.label}</span>
                  {provision ? <Chip tone={item.status === 'unconfirmed' ? 'bad' : 'pending'}>{draftStatus[item.status] ?? item.status}</Chip>
                    : item.status === 'verifying' ? <Chip tone="pending">กำลังตรวจสอบผล</Chip>
                    : item.status === 'approving' ? <Chip tone="pending">กำลังดำเนินการที่ Core</Chip> : item.mine ? <Chip tone="denied">คำขอของคุณ</Chip> : null}</div>
                <strong className="approval-what">{info.what(item)}</strong>
                <p className="note quote">“{item.reason}”</p>
                <div className="meta">ขอโดย <b>{item.requesterName}</b> · {ago(item.createdAt)} ({formatDate(item.createdAt, true)})
                  {item.tenantCode && <> · <a href={`#/companies/${item.tenantId}`}>{item.tenantCode}</a></>}
                  {info.group === 'approver' && <> · <a href="#/approvers">หน้าผู้อนุมัติ</a></>}
                  {item.detail?.minutes && <> · {item.detail.scope === 'edit' ? 'แก้ไขได้' : 'ดูอย่างเดียว'} {item.detail.minutes} นาที</>}</div>
                {provision && <p className="hint">ผู้อนุมัติยืนยันที่ Core ด้วยบัญชีผู้อนุมัติ (คอนโซลอนุมัติแทนไม่ได้) · คำสั่งส่งต่อและรายละเอียดอยู่ที่หน้า <a href="#/provision">สร้างบริษัท / Super User</a></p>}
                {!provision && item.status === 'verifying' && <p className="hint">อนุมัติโดย {item.approverName ?? '-'} แล้ว แต่ยังไม่ได้รับผลยืนยันจาก Core
                  ระบบกำลังตรวจสถานะบริษัทจาก Core ทุกครั้งที่โหลดหน้านี้ ไม่ต้องอนุมัติซ้ำ (ไม่ทราบผลเกิน 5 นาที = ปิดเป็นไม่สำเร็จ ต้องขอใหม่)</p>}
                {!provision && item.status === 'pending' && item.expiresAt && <p className="hint">หมดอายุ {formatDate(item.expiresAt, true)} ถ้ายังไม่มีผู้อนุมัติ (คำขอมีอายุ 72 ชั่วโมง)</p>}
                {!provision && item.mine && item.status === 'pending' && <p className="hint">รอเจ้าหน้าที่คนอื่นที่มีสิทธิ์อนุมัติ</p>}
              </div>
              <div className="actions approval-actions">
                {item.canCancel && <button type="button" className="btn ghost" disabled={busy} onClick={() => cancel(item)}>ยกเลิก</button>}
                {item.canReject && <button type="button" className="btn danger-outline" disabled={busy} onClick={() => reject(item)}><Icon name="x" size={16} />ไม่อนุมัติ</button>}
                {item.canApprove && <button type="button" className="btn primary" disabled={busy} onClick={() => approve(item)}><Icon name="check" size={16} />อนุมัติ</button>}
                {item.canCheck && (item.status === 'drafted' || item.status === 'approved') && <button type="button" className="btn" disabled={busy} onClick={() => check(item)}><Icon name="refresh" size={16} />ตรวจสถานะอนุมัติ</button>}
                {item.canCheck && <a className="btn ghost" href="#/provision">เปิดรายละเอียด</a>}
              </div>
            </li>
          })}</ul>}
      </section>
      <section className="panel" aria-labelledby="decided-title">
        <div className="panel-head"><h2 id="decided-title">ตัดสินแล้วล่าสุด</h2><span className="meta">30 รายการล่าสุด</span></div>
        {data.history.length ? <div className="table-wrap"><table className="data-table">
          <thead><tr><th scope="col">เรื่อง</th><th scope="col">ผล</th><th scope="col">ผู้ขอ → ผู้ตัดสิน</th><th scope="col">เมื่อ</th></tr></thead>
          <tbody>{data.history.map((h) => {
            const [label, tone] = (h.type.startsWith('tenant_') ? tenantHistoryStatus[h.status] : undefined) ?? historyStatus[h.status] ?? [h.status, 'denied']
            return <tr key={`${h.type}:${h.id}`}>
              <td><strong>{approvalTypes[h.type]?.label ?? h.type}</strong> · {h.tenant_name ?? ''}<span className="meta block">“{h.reason}”</span>
                {h.decision_reason && <span className="meta block">เหตุผลที่ไม่อนุมัติ: {h.decision_reason}</span>}</td>
              <td><Chip tone={tone}>{label}</Chip>{h.failure_code && <span className="code block">{h.failure_code}</span>}
                {h.failure_code && <span className="meta block">{failureLabel[h.failure_code] ?? `Core ปฏิเสธ (รหัส ${h.failure_code})`}</span>}</td>
              <td>{h.requester_name}{h.approver_name && <> → {h.approver_name}</>}</td>
              <td>{formatDate(h.decided_at, true)}</td>
            </tr>
          })}</tbody>
        </table></div> : <EmptyState icon="history" title="ยังไม่มีเรื่องที่ตัดสินแล้ว" />}
      </section>
    </>}
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
    {issued && <ResetLinkOnce issued={issued.link} who={issued.who} onClose={() => setIssued(undefined)} />}
    {exportIssued && <ExportLinkOnce issued={exportIssued.link} company={exportIssued.company} onClose={() => setExportIssued(undefined)} />}{/* SVC-OPS-1229 แพ็ก 6 */}
  </>
}

// ---------------- ทีมผู้ให้บริการ: คำอธิบายสิทธิ์ ----------------

export function PermissionGuide() {
  return <section className="panel" aria-labelledby="perm-guide-title">
    <div className="panel-head"><h2 id="perm-guide-title">สิทธิ์ของเจ้าหน้าที่</h2><span className="meta">ทุกคนดูภาพรวม บริษัท และสถานะระบบได้ สิทธิ์ด้านล่างเพิ่มงานเฉพาะ</span></div>
    <dl className="perm-guide">
      <div><dt><span className="role owner">เจ้าของ</span></dt><dd>จัดการทีม สร้างบริษัท/Super User และดูบันทึกตรวจสอบทั้งระบบ (ไม่ได้สิทธิ์อนุมัติโดยอัตโนมัติ)</dd></div>
      {(Object.keys(permissionLabels) as StaffPermission[]).map((p) => <div key={p}><dt><span className="role-tag">{permissionLabels[p]}</span></dt><dd>{permissionHints[p]}</dd></div>)}
    </dl>
  </section>
}

// ---------------- สถานะระบบ ----------------

type Probe = { code: string, label: string, configured: boolean, reachable: boolean | null, status: number | null, ms: number | null, origin: string | null, error?: string }
type SystemData = {
  service: { version: string | null, commit: string | null, startedAt: string, node: string }
  core: { reachable: boolean, ms?: number, version?: string | null, commit?: string | null, startedAt?: string | null, environment?: string | null, schemaStep?: number | null, tenantUpgradeStep?: number | null, dbLatencyMs?: number | null, error?: string | null }
  certificate: { expiresAt: string, daysLeft: number } | null
  modules: Probe[]
  checkedAt: string
  // SVC-OPS-1229 แพ็ก 3 รายการตรวจเตือนก่อนระบบล่ม
  checks?: OpsCheck[], errors?: { last24h: number, lastAt: string | null } | null, canReadErrors?: boolean
}

function Health({ ok, warn, label }: { ok: boolean | null, warn?: boolean, label: string }) {
  const tone = ok === null ? 'unknown' : !ok ? 'down' : warn ? 'warn' : 'up'
  return <span className={`health ${tone}`}><span className="health-dot" aria-hidden="true" />{label}</span>
}

// UIFIX2 S-M2 คิดเวลาที่เหลือจากเวลาหมดอายุจริง (expiresAt) เทียบเวลาตรวจ ไม่ใช้ daysLeft ที่ปัดลงเป็น 0 ตอนเหลือไม่ถึง 24 ชม.
export function certRemaining(expiresAt: string, checkedAt: string): { expired: boolean, days: number, label: string } | null {
  const ms = Date.parse(expiresAt) - (Number.isNaN(Date.parse(checkedAt)) ? Date.now() : Date.parse(checkedAt))
  if (Number.isNaN(ms)) return null
  if (ms <= 0) return { expired: true, days: 0, label: 'หมดอายุแล้ว' }
  const days = Math.floor(ms / 86_400_000)
  if (days >= 1) return { expired: false, days, label: `เหลือ ${days} วัน` }
  const hours = Math.floor(ms / 3_600_000)
  return { expired: false, days: 0, label: hours >= 1 ? `เหลือ ${hours} ชั่วโมง` : 'เหลือไม่ถึง 1 ชั่วโมง' }
}

export function SystemPage({ ctx }: { ctx: ConsoleCtx }) {
  const { data, error, loading, reload } = useLoad<SystemData>('/console/system', ctx)
  const cert = data?.certificate
  const certLeft = cert && data ? certRemaining(cert.expiresAt, data.checkedAt) : null
  return <>
    <PageHeader title="สถานะระบบ" purpose="ตรวจว่าระบบที่คอนโซลต้องใช้ตอบสนองปกติ หน้านี้อ่านอย่างเดียว ไม่เปลี่ยนค่าใด"
      action={<button type="button" className="btn" disabled={loading} onClick={() => void reload()}><Icon name="refresh" size={16} />{loading ? 'กำลังตรวจ…' : 'ตรวจอีกครั้ง'}</button>} />
    {error && !data && <LoadError error={error} onRetry={() => void reload()} />}
    {!data && loading && <Skeleton rows={4} />}
    {data?.checks && <OpsChecks checks={data.checks} errors={data.errors} canSearch={data.canReadErrors} />}
    {data && <section className="panel" aria-label="ผลการตรวจ">
      <ul className="health-list">
        <li>
          <div className="health-name"><Icon name="server" /><div><strong>Core (ระบบบัญชีหลัก)</strong><span className="meta">ช่องทางภายใน mTLS</span></div></div>
          <Health ok={data.core.reachable && !data.core.error} label={data.core.reachable ? (data.core.error ? 'ตอบแต่ปฏิเสธ' : 'ปกติ') : 'ติดต่อไม่ได้'} />
          <div className="health-facts">{data.core.error ? <span className="tone-bad">{data.core.error}</span> : <>
            <span>รุ่น <b>{data.core.version ?? '–'}</b></span><span>commit <span className="code">{data.core.commit ?? '–'}</span></span>
            <span>ขั้น schema ล่าสุด <b>{data.core.schemaStep ?? '–'}</b></span><span>ขั้นปรับบริษัท <b>{data.core.tenantUpgradeStep ?? '–'}</b></span>
            <span>สภาพแวดล้อม {data.core.environment ?? '–'}</span><span>ตอบใน {data.core.ms ?? '–'} ms (ฐานข้อมูล {data.core.dbLatencyMs ?? '–'} ms)</span></>}</div>
        </li>
        {data.modules.map((m) => <li key={m.code}>
          <div className="health-name"><Icon name="building" /><div><strong>{m.label}</strong><span className="meta">{m.origin ?? 'ยังไม่ได้ตั้งค่าที่อยู่'}</span></div></div>
          <Health ok={m.configured ? m.reachable : null} label={!m.configured ? 'ยังไม่ได้ตั้งค่า' : m.reachable ? 'ปกติ' : 'ติดต่อไม่ได้'} />
          <div className="health-facts">{m.configured ? <><span>HTTP {m.status ?? '–'}</span><span>ตอบใน {m.ms ?? '–'} ms</span></>
            : <span>{m.error ?? `ตั้งค่า ${m.code === 'hr' ? 'DOOLDOO_HR_APP_URL' : 'DOOLDOO_TRANSPORT_APP_URL'} ใน env ของ Service เพื่อเปิดการตรวจ`}</span>}</div>
        </li>)}
        <li>
          <div className="health-name"><Icon name="key" /><div><strong>ใบรับรองของ Service ที่ใช้คุยกับ Core</strong><span className="meta">ต่ออายุก่อนหมดอย่างน้อย 30 วัน</span></div></div>
          <Health ok={certLeft ? !certLeft.expired : null} warn={!!certLeft && certLeft.days <= 30} label={certLeft ? certLeft.label : 'ไม่ทราบ'} />
          <div className="health-facts">{cert ? <span>หมดอายุ {formatDate(cert.expiresAt, true)}</span> : <span>ยังไม่ได้ตั้งค่าใบรับรอง หรืออ่านไฟล์ไม่ได้</span>}</div>
        </li>
        <li>
          <div className="health-name"><Icon name="shield" /><div><strong>คอนโซลนี้ (Dooldoo Service)</strong><span className="meta">เริ่มทำงาน {formatDate(data.service.startedAt, true)}</span></div></div>
          <Health ok label="ปกติ" />
          <div className="health-facts"><span>รุ่น <b>{data.service.version ?? '–'}</b></span><span>commit <span className="code">{data.service.commit ?? '–'}</span></span><span>Node {data.service.node}</span></div>
        </li>
      </ul>
      <p className="hint">ตรวจล่าสุด {formatDate(data.checkedAt, true)}</p>
    </section>}
  </>
}

// ---------------- กล่องหมายเหตุของการเปลี่ยนสิทธิ์โมดูล (ย้ายจากหน้าเดิม) ----------------

// UIFIX2 S-M5 impact = ข้อความเตือนผลกระทบที่แสดงในกล่อง (ข้อความอย่างเดียว ไม่เปลี่ยนคำขอที่ส่ง)
export type Operation = { path: string, body: Record<string, string>, title: string, context: ReactNode, danger?: boolean, hint: string, impact?: string }

export function OperationDialog({ operation, busy, error, onClose, onSubmit }: {
  operation: Operation, busy: boolean, error: string, onClose: () => void, onSubmit: (values: Record<string, unknown>) => void,
}) {
  const [note, setNote] = useState('')
  useRestoreFocus()
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => {
    event.preventDefault()
    if (!busy) onClose()
  }} aria-labelledby="operation-title" aria-describedby="operation-context">
    <form onSubmit={(event) => onSubmit(formValues(event))}>
      <div className="dialog-head">
        <span className={operation.danger ? 'dialog-icon danger' : 'dialog-icon'}><Icon name={operation.danger ? 'alert' : 'check'} size={20} /></span>
        <div><h2 id="operation-title">{operation.title}</h2><p id="operation-context" className="dialog-context">{operation.context}</p></div>
      </div>
      {operation.impact && <div className={operation.danger ? 'callout warn' : 'callout'} data-operation-impact><Icon name={operation.danger ? 'alert' : 'info'} /><span>{operation.impact}</span></div>}
      <label><span>หมายเหตุ <span className="req">(จำเป็น)</span></span>
        <textarea name="note" maxLength={500} rows={3} required autoFocus value={note} onChange={(e) => setNote(e.target.value)} />
        <span className="hint split-hint"><span>{operation.hint}</span><span>{note.length}/500</span></span></label>
      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end"><button type="button" className="btn" disabled={busy} onClick={onClose}>ยกเลิก</button>
        <button className={operation.danger ? 'btn danger' : 'btn primary'} disabled={busy || !note.trim()}>{busy ? 'กำลังบันทึก…' : `ยืนยัน${operation.title}`}</button></div>
    </form>
  </dialog>
}

