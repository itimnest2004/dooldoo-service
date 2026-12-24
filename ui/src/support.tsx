import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, type ConfirmState } from './common.tsx'

// CON-SUPPORT (CON-1223) เข้าช่วยเหลือบริษัท
// - SupportAccessPanel: แผงในรายละเอียดบริษัท (ช่อง data-slot="support-access" ของ CON-ADMIN) ขอเข้า/ดูคำขอของบริษัทนี้
// - SupportPage: หน้า "ช่วยเหลือบริษัท" คิวอนุมัติฉุกเฉิน คำขอทั้งหมด และการเข้าช่วยเหลือที่เปิดอยู่ (ยุติได้)
// ลิงก์เข้า Core มีรหัสใช้ครั้งเดียว อายุ 60 วินาที แสดงเป็นปุ่มครั้งเดียว ไม่เก็บไว้ที่ใด

type Scope = 'view' | 'edit'
type Mode = 'grant' | 'break_glass'
type Can = { support: boolean, approve: boolean }
type RequestItem = {
  id: string, tenantId: string, tenantCode: string, tenantName: string, requesterName: string, mode: Mode, scope: Scope, minutes: number,
  reason: string, status: string, approverName: string | null, decidedAt: string | null, accessId: string | null, coreRequestId: string | null,
  createdAt: string, mine: boolean, canCheck?: boolean, canRecover?: boolean,
}
type Requests = { items: RequestItem[], can: Can, limits: { grantMinutes: number, breakGlassMinutes: number, pendingMinutes: number } }
type AccessItem = {
  accessId: string, tenantId: string, tenantCode: string, staffName: string, mode: Mode, scope: Scope, startsAt: string, endsAt: string,
  endedAt: string | null, endReason: string | null, active: boolean, mine: boolean,
  // FIX-1224-B (B-12/B-13) state จาก Core (active = เปิดใช้แล้วและ session ยังใช้ได้) canEnd = ยุติได้ (ของตัวเองหรือเจ้าของแพลตฟอร์ม)
  state?: 'active' | 'pending_open' | 'expired' | 'ended', canEnd?: boolean,
}
type TenantInfo = { tenantId: string, tenantCode: string, companyName: string, grant: { scope: Scope, expiresAt: string } | null }
type Launch = { launchUrl: string, endsAt: string, accessId: string | null }

const dateTime = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short' })
const time = new Intl.DateTimeFormat('th-TH', { timeStyle: 'short' })
const at = (value: string | null | undefined, timeOnly = false) => value ? (timeOnly ? time : dateTime).format(new Date(value)) : '—'
const scopeLabel = (scope: Scope) => scope === 'edit' ? 'แก้ไขได้' : 'ดูอย่างเดียว'
const modeLabel = (mode: Mode) => mode === 'break_glass' ? 'ฉุกเฉิน' : 'บริษัทอนุญาต'
const statusLabels: Record<string, [string, 'allowed' | 'pending' | 'denied' | 'bad']> = {
  pending: ['รออนุมัติ', 'pending'], approving: ['กำลังบันทึกการอนุมัติ', 'pending'], approved: ['อนุมัติแล้ว รอเข้า', 'allowed'], rejected: ['ไม่อนุมัติ', 'bad'], launching: ['กำลังเข้า', 'pending'],
  launched: ['เข้าแล้ว', 'allowed'], cancelled: ['ยกเลิก', 'denied'], failed: ['ไม่สำเร็จ', 'bad'], expired: ['หมดเวลาอนุมัติ', 'denied'],
}
const endReasons: Record<string, string> = {
  expired: 'หมดเวลา', staff_logout: 'ออกเอง', staff_ended: 'ผู้ให้บริการยุติ', owner_ended: 'บริษัทยุติ', staff_disabled: 'เจ้าหน้าที่ถูกระงับ',
  grant_revoked: 'บริษัทถอนการอนุญาต', code_rejected: 'รหัสเข้าไม่ถูกต้อง', tenant_suspended: 'บริษัทถูกระงับ',
}
const accessStateLabel = (item: AccessItem) => item.state === 'pending_open' ? 'รอเปิด' : item.state === 'expired' && !item.endedAt ? 'หมดอายุ' : null

// CON-UIFIX M2 การกระทำที่ตัดสิทธิ์/ทิ้งคำขอต้องยืนยันก่อน (อนุมัติ/เข้าช่วยเหลือไม่ต้อง)
function confirmFor(item: RequestItem, action: string, run: (reason?: string) => void): ConfirmState | undefined {
  if (action === 'reject') return {
    title: 'ไม่อนุมัติคำขอเข้าช่วยเหลือนี้?', confirmLabel: 'ยืนยันไม่อนุมัติ', onConfirm: run, reasonLabel: 'เหตุผลที่ไม่อนุมัติ',
    description: `${item.requesterName} จะเข้าช่วยเหลือ ${item.tenantName} ตามคำขอนี้ไม่ได้ ต้องส่งคำขอใหม่หากยังจำเป็น`,
  }
  if (action === 'cancel') return {
    title: 'ยกเลิกคำขอเข้าช่วยเหลือนี้?', confirmLabel: 'ยืนยันยกเลิกคำขอ', onConfirm: run,
    description: 'คำขอนี้จะใช้ต่อไม่ได้ ถ้ายังต้องเข้าช่วยเหลือต้องส่งคำขอใหม่',
  }
  return undefined
}
const confirmEnd = (item: AccessItem, run: () => void): ConfirmState => ({
  title: 'ยุติการเข้าช่วยเหลือนี้ทันที?', confirmLabel: 'ยืนยันยุติ', onConfirm: run,
  description: `เซสชันของผู้ให้บริการ (${item.staffName}) ในบริษัท ${item.tenantCode} จะสิ้นสุดทันที`,
})

function useConsole(onSessionEnd: () => void) {
  const [csrf, setCsrf] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    void api<{ csrf?: string }>('/session').then((res) => setCsrf(res.csrf ?? '')).catch(() => undefined)
  }, [])
  const end = useRef(onSessionEnd)
  end.current = onSessionEnd
  const fail = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) end.current()
    else setError(err instanceof Error ? err.message : 'ดำเนินการไม่สำเร็จ')
  }, [])
  return { csrf, error, setError, fail }
}

function LaunchLink({ launch }: { launch: Launch }) {
  return <div className="alert success" role="status">
    <Icon name="check" />
    <span>ได้รับรหัสเข้าแล้ว (ใช้ได้ครั้งเดียวภายใน 1 นาที) · สิ้นสุดเวลา {at(launch.endsAt, true)}{' '}
      <a className="btn primary" href={launch.launchUrl} target="_blank" rel="noopener noreferrer" data-testid="support-launch-link">เข้าช่วยเหลือใน Core</a>
    </span>
  </div>
}

function RequestRow({ item, can, busy, onAct, showTenant = true }: { item: RequestItem, can: Can, busy: boolean, onAct: (item: RequestItem, action: string) => void, showTenant?: boolean }) {
  const [label, tone] = statusLabels[item.status] ?? [item.status, 'denied']
  return <li>
    <div className="row-main">
      <div className="row-title">{showTenant ? <><strong>{item.tenantName}</strong><span className="code">{item.tenantCode}</span></> : <strong>{item.requesterName}</strong>}<Chip tone={tone}>{label}</Chip></div>
      <span className="meta">{showTenant ? `${item.requesterName} · ` : ''}{modeLabel(item.mode)} · {scopeLabel(item.scope)} · {item.minutes} นาที · {at(item.createdAt)}
        {item.approverName ? ` · ผู้ตัดสิน ${item.approverName}` : ''}</span>
      <span className="meta">เหตุผล: {item.reason}</span>
    </div>
    <div className="actions">
      {item.status === 'pending' && !item.mine && can.approve && <>
        <button className="btn primary" disabled={busy} onClick={() => onAct(item, 'approve')}><Icon name="check" size={16} />อนุมัติ</button>
        <button className="btn danger-outline" disabled={busy} onClick={() => onAct(item, 'reject')}><Icon name="x" size={16} />ไม่อนุมัติ</button>
      </>}
      {/* FIX-1224-B (B-6) คำขอที่ค้างระหว่างบันทึกการอนุมัติ ผู้อนุมัติคนเดิมกดซ้ำเพื่อตรวจผล (ระบบไม่อนุมัติซ้ำ)
          FIX3-1224-B (B-6 รอบ 3) แสดงตาม canCheck จากเซิร์ฟเวอร์ (ผู้อนุมัติคนเดิม) ทั้งก่อนและหลังพ้นเวลาอนุมัติ */}
      {item.status === 'approving' && item.canCheck && can.approve &&
        <button className="btn" disabled={busy} onClick={() => onAct(item, 'approve')}><Icon name="refresh" size={16} />ตรวจผลการอนุมัติ</button>}
      {/* FIX4-1224-B (R4-04) ค้าง "กำลังเข้า" เกินเวลา: ผู้ขอกดตรวจสถานะ ระบบถามผลจาก Core แล้วเข้าต่อหรือปิดคำขอ */}
      {item.status === 'launching' && item.canRecover && can.support &&
        <button className="btn" disabled={busy} onClick={() => onAct(item, 'launch')}><Icon name="refresh" size={16} />ตรวจสถานะการเข้า</button>}
      {item.status === 'approved' && item.mine && can.support &&
        <button className="btn primary" disabled={busy} onClick={() => onAct(item, 'launch')}><Icon name="send" size={16} />เข้าช่วยเหลือ</button>}
      {(item.status === 'pending' || item.status === 'approved') && item.mine &&
        <button className="btn" disabled={busy} onClick={() => onAct(item, 'cancel')}>ยกเลิกคำขอ</button>}
    </div>
  </li>
}

// UIFIX2 S-M1 inTab: แสดงในแท็บช่วยเหลือของบริษัท ให้แผงนี้เป็นรายการคำขอชุดเดียวของหน้า (ทั้งหมด ไม่ตัด 5) และไม่มีเส้นขอบบน
// UIFIX2 S-S5 tenantSuspended: Core ให้เข้าบริษัทที่ถูกระงับได้เฉพาะแบบฉุกเฉิน ดูอย่างเดียว เตือนและล็อกตัวเลือกที่ใช้ไม่ได้ล่วงหน้า (server ยังตรวจเหมือนเดิม)
export function SupportAccessPanel({ tenantId, onSessionEnd, inTab = false, tenantSuspended = false }: { tenantId: string, onSessionEnd: () => void, inTab?: boolean, tenantSuspended?: boolean }) {
  const { csrf, error, setError, fail } = useConsole(onSessionEnd)
  const [info, setInfo] = useState<TenantInfo>()
  const [requests, setRequests] = useState<Requests>()
  const [mode, setMode] = useState<Mode>('grant')
  const [launch, setLaunch] = useState<Launch>()
  const [busy, setBusy] = useState(false)
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<Scope>('view')
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [reasonLength, setReasonLength] = useState(0)
  useEffect(() => { if (open) setReasonLength(0) }, [open])

  const load = useCallback(async () => {
    try {
      const list = await api<Requests>(`/support/requests?tenantId=${tenantId}`)
      setRequests(list)
      if (list.can.support) setInfo(await api<TenantInfo>(`/support/tenants/${tenantId}`))
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setRequests(undefined)
      else fail(err)
    }
  }, [tenantId, fail])
  useEffect(() => { setInfo(undefined); setRequests(undefined); setLaunch(undefined); setError(''); void load() }, [tenantId, load, setError])
  useEffect(() => { setMode(info?.grant && !tenantSuspended ? 'grant' : 'break_glass') }, [info, tenantSuspended])
  // CON-UIFIX M5 บริษัทอนุญาตแค่ดูอย่างเดียว: กลับมาโหมด grant แล้วขอบเขตต้องไม่ค้างที่ แก้ไขได้
  const editLocked = tenantSuspended || (mode === 'grant' && info?.grant?.scope === 'view')
  useEffect(() => { if (editLocked) setScope('view') }, [editLocked])

  if (!requests) return null
  const max = mode === 'grant' ? requests.limits.grantMinutes : requests.limits.breakGlassMinutes

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    setBusy(true)
    setError('')
    setLaunch(undefined)
    try {
      const res = await api<Launch & { request?: RequestItem }>('/support/requests', {
        tenantId, mode, scope, minutes: Number(form.get('minutes')), reason: String(form.get('reason') ?? ''),
      }, csrf)
      if (res.launchUrl) setLaunch(res)
      setOpen(false)
      await load()
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  function ask(item: RequestItem, action: string) {
    const run = (reason?: string) => void act(item, action, reason)
    const state = confirmFor(item, action, run)
    if (state) setConfirm(state)
    else run()
  }

  async function act(item: RequestItem, action: string, reason?: string) {
    setBusy(true)
    setError('')
    try {
      const res = await api<Partial<Launch>>(`/support/requests/${item.id}/${action}`, reason ? { reason } : {}, csrf)
      if (res.launchUrl) setLaunch(res as Launch)
      await load()
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  return <section className={inTab ? 'support-access in-tab' : 'support-access'} aria-label="เข้าช่วยเหลือบริษัท" data-testid="support-access">
    <div className="panel-head">
      <h3><Icon name="shield" size={17} /> เข้าช่วยเหลือบริษัท</h3>
      {requests.can.support && !open && <button className="btn" onClick={() => setOpen(true)}>ขอเข้าช่วยเหลือ</button>}
    </div>
    {info && <p className="meta">{info.grant
      ? `บริษัทอนุญาต: ${scopeLabel(info.grant.scope)} ถึง ${at(info.grant.expiresAt)} (เข้าได้ครั้งละไม่เกิน ${requests.limits.grantMinutes / 60} ชม.)`
      : 'บริษัทยังไม่อนุญาต ใช้ได้เฉพาะแบบฉุกเฉินซึ่งต้องให้ผู้อนุมัติอีกคนอนุมัติก่อน'}</p>}
    {tenantSuspended && requests.can.support && <div className="callout warn"><Icon name="alert" /><span>บริษัทนี้ถูกระงับอยู่ เข้าได้เฉพาะแบบฉุกเฉิน (ต้องมีผู้อนุมัติ) และดูอย่างเดียวเท่านั้น</span></div>}
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {launch && <LaunchLink launch={launch} />}
    {open && <form className="support-form" onSubmit={(event) => void submit(event)}>
      <div className="seg" role="radiogroup" aria-label="วิธีเข้า" data-testid="support-mode">
        <button type="button" role="radio" aria-checked={mode === 'grant'} disabled={!info?.grant || tenantSuspended} onClick={() => setMode('grant')}>บริษัทอนุญาต</button>
        <button type="button" role="radio" aria-checked={mode === 'break_glass'} onClick={() => setMode('break_glass')}>ฉุกเฉิน (ต้องมีผู้อนุมัติ)</button>
      </div>
      <label>เหตุผล (บริษัทเห็นข้อความนี้)<textarea name="reason" required maxLength={500} onChange={(event) => setReasonLength(event.target.value.length)} />
        <span className="hint split-hint"><span /><span>{reasonLength}/500</span></span></label>
      <div className="field-row">
        <label>ขอบเขต<select name="scope" value={scope} onChange={(event) => setScope(event.target.value as Scope)}>
          <option value="view">ดูอย่างเดียว</option>
          <option value="edit" disabled={editLocked}>แก้ไขได้</option>
        </select></label>
        <label>นาที (≤ {max})<input name="minutes" type="number" min={5} max={max} defaultValue={Math.min(60, max)} required /></label>
      </div>
      <div className="actions end">
        <button type="button" className="btn" disabled={busy} onClick={() => setOpen(false)}>ยกเลิก</button>
        <button className="btn primary" disabled={busy}>{mode === 'grant' ? 'ขอรหัสเข้า' : 'ส่งคำขอให้ผู้อนุมัติ'}</button>
      </div>
    </form>}
    {inTab && <h3 className="section-title">คำขอเข้าช่วยเหลือบริษัทนี้</h3>}
    {requests.items.length > 0 && <ul className="rows">
      {(inTab ? requests.items : requests.items.slice(0, 5)).map((item) => <RequestRow key={item.id} item={item} can={requests.can} busy={busy} showTenant={false} onAct={ask} />)}
    </ul>}
    {inTab && requests.items.length === 0 && <EmptyState icon="lifebuoy" title="ยังไม่เคยเข้าช่วยเหลือบริษัทนี้" />}
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </section>
}

export function SupportPage({ onSessionEnd }: { onSessionEnd: () => void }) {
  const { csrf, error, setError, fail } = useConsole(onSessionEnd)
  const [requests, setRequests] = useState<Requests>()
  const [accesses, setAccesses] = useState<AccessItem[]>()
  const [launch, setLaunch] = useState<Launch>()
  const [busy, setBusy] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState>()

  const load = useCallback(async () => {
    try {
      setRequests(await api<Requests>('/support/requests'))
      setAccesses((await api<{ items: AccessItem[] }>('/support/accesses')).items)
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) setForbidden(true)
      else fail(err)
    }
  }, [fail])
  useEffect(() => { void load() }, [load])

  async function post(path: string, body: Record<string, unknown> = {}) {
    setBusy(true)
    setError('')
    try {
      const res = await api<Partial<Launch>>(path, body, csrf)
      if (res.launchUrl) setLaunch(res as Launch)
      await load()
    } catch (err) {
      fail(err)
    } finally {
      setBusy(false)
    }
  }

  function ask(item: RequestItem, action: string) {
    const run = (reason?: string) => void post(`/support/requests/${item.id}/${action}`, reason ? { reason } : {})
    const state = confirmFor(item, action, run)
    if (state) setConfirm(state)
    else run()
  }

  if (forbidden) return <section className="panel"><EmptyState icon="shield" title="ไม่มีสิทธิ์งานเข้าช่วยเหลือบริษัท" hint="เจ้าของกำหนดสิทธิ์ได้ที่หน้า ทีมผู้ให้บริการ" /></section>
  if (!requests || !accesses) return <section className="panel">{error ? <Alert tone="error">{error}</Alert> : <Skeleton rows={5} />}</section>
  const pending = requests.items.filter((item) => item.status === 'pending' || item.status === 'approving')
  const others = requests.items.filter((item) => item.status !== 'pending' && item.status !== 'approving')
  // FIX-1224-B (B-12) "กำลังช่วยเหลืออยู่" = เปิดใช้แล้วจริง และรายการที่ออกลิงก์แล้วยังไม่เปิด (ป้าย รอเปิด) ที่เหลือไปส่วนสิ้นสุด
  const open = (item: AccessItem) => item.state ? item.state === 'active' || item.state === 'pending_open' : item.active
  const active = accesses.filter(open)
  // UIFIX2 S-S5 ชื่อบริษัทจากคำขอที่โหลดอยู่แล้ว (รายการเข้าใช้มีแต่รหัส) ไม่พบใช้รหัสแทน
  const tenantNameOf = (id: string) => requests.items.find((item) => item.tenantId === id)?.tenantName || undefined
  return <div className="stack" data-testid="support-page">
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {launch && <LaunchLink launch={launch} />}
    <section className="panel" aria-label="คิวอนุมัติฉุกเฉิน">
      <div className="panel-head"><h2>คิวอนุมัติฉุกเฉิน</h2><span className="meta">ผู้อนุมัติต้องไม่ใช่ผู้ขอ · หมดเวลาใน {requests.limits.pendingMinutes} นาที</span></div>
      {pending.length ? <ul className="rows">{pending.map((item) => <RequestRow key={item.id} item={item} can={requests.can} busy={busy} onAct={ask} />)}</ul>
        : <EmptyState icon="inbox" title="ไม่มีคำขอรออนุมัติ" />}
    </section>
    <section className="panel" aria-label="การเข้าช่วยเหลือที่เปิดอยู่">
      <div className="panel-head"><h2>กำลังช่วยเหลืออยู่</h2><button className="btn ghost" disabled={busy} onClick={() => void load()}><Icon name="refresh" size={16} />โหลดใหม่</button></div>
      {active.length ? <ul className="rows">{active.map((item) => <li key={item.accessId}>
        <div className="row-main">
          <div className="row-title"><a className="strong-link" href={`#/companies/${item.tenantId}`}>{tenantNameOf(item.tenantId) ?? item.tenantCode}</a>{tenantNameOf(item.tenantId) && <span className="code meta">{item.tenantCode}</span>}<Chip tone="pending">{scopeLabel(item.scope)}</Chip>{accessStateLabel(item) && <Chip tone="denied">{accessStateLabel(item)}</Chip>}<span className="meta">{modeLabel(item.mode)}</span></div>
          <span className="meta">{item.staffName} · เริ่ม {at(item.startsAt)} · หมด {at(item.endsAt, true)}</span>
        </div>
        {item.canEnd !== false && <div className="actions"><button className="btn danger-outline" disabled={busy} onClick={() => setConfirm(confirmEnd(item, () => void post(`/support/accesses/${item.accessId}/end`)))}>ยุติ</button></div>}
      </li>)}</ul> : <EmptyState icon="shield" title="ไม่มีการเข้าช่วยเหลือที่เปิดอยู่" />}
    </section>
    <section className="panel" aria-label="ประวัติคำขอ">
      <div className="panel-head"><h2>ประวัติคำขอ</h2></div>
      {others.length ? <ul className="rows">{others.map((item) => <RequestRow key={item.id} item={item} can={requests.can} busy={busy} onAct={ask} />)}</ul>
        : <EmptyState icon="history" title="ยังไม่มีประวัติคำขอ" />}
    </section>
    {accesses.some((item) => !open(item)) && <section className="panel" aria-label="การเข้าที่สิ้นสุดแล้ว">
        <div className="panel-head"><h2>การเข้าที่สิ้นสุดแล้ว</h2><span className="meta">แสดงล่าสุด {Math.min(30, accesses.filter((item) => !open(item)).length)} รายการ</span></div>
        <ul className="rows">{accesses.filter((item) => !open(item)).slice(0, 30).map((item) => <li key={item.accessId}>
          <div className="row-main"><span className="meta"><a href={`#/companies/${item.tenantId}`}>{tenantNameOf(item.tenantId) ?? item.tenantCode}</a> · {item.staffName} · {scopeLabel(item.scope)} · {modeLabel(item.mode)} · {at(item.startsAt)} – {at(item.endedAt ?? item.endsAt)}
            {item.endReason ? ` · ${endReasons[item.endReason] ?? 'สิ้นสุดแล้ว'}` : accessStateLabel(item) ? ` · ${accessStateLabel(item)}` : ''}</span></div>
        </li>)}</ul>
    </section>}
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </div>
}
