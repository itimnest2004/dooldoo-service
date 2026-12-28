import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, useRestoreFocus, type ConfirmState } from './common.tsx'
import { PageHeader, type ConsoleCtx } from './console.tsx'

// SVC-OPS-1229 แพ็ก 5 หน้า "ประกาศถึงลูกค้า": สร้าง/ยกเลิกประกาศที่ขึ้นเป็นแถบบนแอปลูกค้าเฉพาะในช่วงเวลาที่กำหนด
// - ข้อความล้วน: แสดงเป็นตัวอักษรทุกที่ (React text node) ไม่ render HTML/Markdown/ลิงก์
// - กลุ่มเป้าหมาย: ทุกบริษัท หรือเลือกบริษัท (ไม่เกิน 50 ต่อประกาศ) · ระดับ ประกาศ/แจ้งเตือน/แจ้งปิดปรับปรุงระบบ · ต้องมีเหตุผล

export const canReadNotice = (staff: ConsoleCtx['staff']) =>
  staff.role === 'owner' || (['customer_admin', 'support'] as const).some((p) => staff.permissions?.includes(p))

type Level = 'info' | 'warning' | 'maintenance'
type Notice = {
  id: string, title: string, body: string, level: Level, state: 'scheduled' | 'active' | 'ended' | 'cancelled', startsAt: string | null, endsAt: string | null,
  audience: 'all' | 'tenants', tenants: { tenantId: string | null, tenantCode: string | null, companyName: string | null }[],
  createdBy: string | null, createdAt: string | null, reason: string, cancelledAt: string | null, cancelledBy: string | null, cancelReason: string | null,
}
type Company = { tenantId: string, tenantCode: string, companyName: string }

const MAX_TENANTS = 50
const levelLabels: Record<Level, string> = { info: 'ประกาศ', warning: 'แจ้งเตือน', maintenance: 'แจ้งปิดปรับปรุงระบบ' }
const stateChip: Record<Notice['state'], [string, 'allowed' | 'pending' | 'denied' | 'bad']> = {
  active: ['กำลังแสดง', 'allowed'], scheduled: ['รอถึงเวลา', 'pending'], ended: ['หมดเวลาแล้ว', 'denied'], cancelled: ['ยกเลิกแล้ว', 'bad'],
}
const stampFormat = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' })
const stamp = (value: string | null) => value ? stampFormat.format(new Date(value)) : '–'
const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'
// datetime-local (เวลาเครื่องผู้ใช้) <-> ISO
const pad = (n: number) => String(n).padStart(2, '0')
const localInput = (date: Date) => `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
const toIso = (value: string) => {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export function NoticePage({ ctx }: { ctx: ConsoleCtx }) {
  const [filter, setFilter] = useState<'current' | 'all'>('current')
  const [data, setData] = useState<{ items: Notice[], can: { edit: boolean } }>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState>()
  const seq = useRef(0)

  const reload = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    try {
      const result = await api<{ items: Notice[], can: { edit: boolean } }>(`/notice/announcements?state=${filter}`)
      if (mine === seq.current) { setData(result); setError('') }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else if (mine === seq.current) setError(errorText(err))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [filter, ctx])
  useEffect(() => { void reload() }, [reload])

  const cancel = (notice: Notice) => setConfirm({
    title: `ยกเลิกประกาศ "${notice.title}"?`, tone: 'danger', confirmLabel: 'ยกเลิกประกาศ',
    description: 'แถบประกาศจะหายจากแอปลูกค้าภายในไม่กี่นาที (เมื่อหน้าแอปโหลดข้อมูลใหม่) ยกเลิกแล้วเปิดคืนไม่ได้ ต้องสร้างใหม่',
    details: [{ label: 'ช่วงเวลา', value: `${stamp(notice.startsAt)} – ${stamp(notice.endsAt)}` },
      { label: 'กลุ่มเป้าหมาย', value: notice.audience === 'all' ? 'ทุกบริษัท' : `${notice.tenants.length} บริษัท` }],
    reasonLabel: 'เหตุผลที่ยกเลิก',
    onConfirm: (reason) => void (async () => {
      try {
        await api(`/notice/announcements/${notice.id}/cancel`, { reason }, ctx.csrf)
        ctx.notify('ยกเลิกประกาศแล้ว')
        void reload()
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
        else setError(errorText(err))
      }
    })(),
  })

  return <>
    <PageHeader title="ประกาศถึงลูกค้า" purpose="แถบประกาศบนแอปลูกค้า แสดงเฉพาะช่วงเวลาที่กำหนดและเฉพาะบริษัทเป้าหมาย ข้อความแสดงเป็นตัวอักษรล้วน ผู้ใช้กดปิดได้"
      action={data?.can.edit && <button type="button" className="btn primary" data-open="notice-create" onClick={() => setCreating(true)}><Icon name="plus" size={16} />สร้างประกาศ</button>} />
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    <section className="panel" aria-label="รายการประกาศ">
      <div className="panel-head">
        <div className="seg" role="radiogroup" aria-label="แสดง">
          <button type="button" role="radio" aria-checked={filter === 'current'} onClick={() => setFilter('current')}>กำลังแสดงและรอถึงเวลา</button>
          <button type="button" role="radio" aria-checked={filter === 'all'} onClick={() => setFilter('all')}>ทั้งหมด</button>
        </div>
        <button type="button" className="btn" disabled={loading} onClick={() => void reload()}><Icon name="refresh" size={16} />โหลดใหม่</button>
      </div>
      {!data && loading && <Skeleton rows={3} />}
      {data && (data.items.length === 0
        ? <EmptyState icon="note" title={filter === 'current' ? 'ไม่มีประกาศที่กำลังแสดงหรือรอถึงเวลา' : 'ยังไม่มีประกาศ'} />
        : <ul className="notice-list" data-notice-list>{data.items.map((notice) => <li key={notice.id} className="notice-item" data-notice={notice.id} data-state={notice.state}>
          <div className="panel-head">
            <div><strong className="notice-title">{notice.title}</strong>
              <div className="meta">{levelLabels[notice.level]} · {stamp(notice.startsAt)} – {stamp(notice.endsAt)}</div></div>
            <Chip tone={stateChip[notice.state][1]}>{stateChip[notice.state][0]}</Chip>
          </div>
          <p className="notice-body" data-notice-body>{notice.body}</p>
          <dl className="facts">
            <div><dt>กลุ่มเป้าหมาย</dt><dd>{notice.audience === 'all' ? 'ทุกบริษัท' : notice.tenants.map((t) => t.companyName ?? t.tenantCode ?? '–').join(', ')}</dd></div>
            <div><dt>สร้างโดย</dt><dd>{notice.createdBy ?? '–'} · {stamp(notice.createdAt)}</dd></div>
            <div><dt>เหตุผล</dt><dd className="note">{notice.reason}</dd></div>
            {notice.cancelledAt && <div><dt>ยกเลิก</dt><dd>{notice.cancelledBy ?? '–'} · {stamp(notice.cancelledAt)}{notice.cancelReason && <div className="note">{notice.cancelReason}</div>}</dd></div>}
          </dl>
          {data.can.edit && (notice.state === 'active' || notice.state === 'scheduled') && <div className="actions end">
            <button type="button" className="btn danger" data-cancel-notice={notice.id} onClick={() => cancel(notice)}><Icon name="x" size={16} />ยกเลิกประกาศ</button></div>}
        </li>)}</ul>)}
    </section>
    {creating && <CreateDialog ctx={ctx} onClose={(saved) => { setCreating(false); if (saved) { setFilter('current'); void reload() } }} />}
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </>
}

function CreateDialog({ ctx, onClose }: { ctx: ConsoleCtx, onClose: (saved: boolean) => void }) {
  useRestoreFocus()
  const [key] = useState(() => crypto.randomUUID()) // ส่งซ้ำด้วยรหัสเดิม = ไม่สร้างซ้ำ
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [level, setLevel] = useState<Level>('info')
  const [startsAt, setStartsAt] = useState(() => localInput(new Date()))
  const [endsAt, setEndsAt] = useState(() => localInput(new Date(Date.now() + 86_400_000)))
  const [audience, setAudience] = useState<'all' | 'tenants'>('all')
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [companies, setCompanies] = useState<Company[]>()
  const [query, setQuery] = useState('')
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (audience !== 'tenants' || companies) return
    api<{ companies: Company[] }>('/notice/companies').then((r) => setCompanies(r.companies), (err) => {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    })
  }, [audience, companies, ctx])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (companies ?? []).filter((c) => !q || c.companyName.toLowerCase().includes(q) || c.tenantCode.toLowerCase().includes(q)).slice(0, 100)
  }, [companies, query])

  const toggle = (id: string) => setPicked((current) => {
    const next = new Set(current)
    if (next.has(id)) next.delete(id)
    else if (next.size < MAX_TENANTS) next.add(id)
    return next
  })

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const start = toIso(startsAt)
    const end = toIso(endsAt)
    if (!start || !end) return setError('กรุณาระบุวันเวลาเริ่มและสิ้นสุด')
    if (Date.parse(end) <= Date.parse(start)) return setError('เวลาสิ้นสุดต้องหลังเวลาเริ่ม')
    if (audience === 'tenants' && picked.size === 0) return setError('เลือกบริษัทอย่างน้อย 1 บริษัท')
    setBusy(true)
    setError('')
    try {
      await api('/notice/announcements', {
        title, body, level, startsAt: start, endsAt: end, audience, reason, requestKey: key,
        ...(audience === 'tenants' ? { tenantIds: [...picked] } : {}),
      }, ctx.csrf)
      ctx.notify('สร้างประกาศแล้ว')
      onClose(true)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return <dialog ref={(el) => { if (el && !el.open) el.showModal() }} aria-labelledby="notice-dialog-title" className="wide"
    onCancel={(e) => { e.preventDefault(); if (!busy) onClose(false) }}>
    <form className="stack" onSubmit={(e) => void submit(e)}>
      <div className="dialog-head"><span className="dialog-icon"><Icon name="note" size={20} /></span><div><h2 id="notice-dialog-title">สร้างประกาศถึงลูกค้า</h2>
        <p className="dialog-context">ข้อความแสดงเป็นตัวอักษรล้วน ไม่รองรับลิงก์หรือการจัดรูปแบบ</p></div></div>
      <label>หัวข้อ<input name="title" required maxLength={120} value={title} onChange={(e) => setTitle(e.target.value)} autoFocus /></label>
      <label><span>ข้อความ</span><textarea name="body" required rows={4} maxLength={1000} value={body} onChange={(e) => setBody(e.target.value)} />
        <span className="hint split-hint"><span>ขึ้นบรรทัดใหม่ได้</span><span>{body.length}/1000</span></span></label>
      <fieldset><legend>ระดับ</legend><div className="seg" role="radiogroup" aria-label="ระดับ">
        {(['info', 'warning', 'maintenance'] as const).map((value) => <button key={value} type="button" role="radio" aria-checked={level === value}
          data-level={value} onClick={() => setLevel(value)}>{levelLabels[value]}</button>)}
      </div></fieldset>
      <div className="field-row">
        <label>เริ่มแสดง<input name="startsAt" type="datetime-local" required value={startsAt} onChange={(e) => setStartsAt(e.target.value)} /></label>
        <label>สิ้นสุด<input name="endsAt" type="datetime-local" required value={endsAt} onChange={(e) => setEndsAt(e.target.value)} /></label>
      </div>
      <p className="hint">ช่วงเวลาไม่เกิน 90 วัน</p>
      <fieldset className="stack"><legend>กลุ่มเป้าหมาย</legend>
        <label className="check"><input type="radio" name="audience" checked={audience === 'all'} onChange={() => setAudience('all')} />ทุกบริษัท</label>
        <label className="check"><input type="radio" name="audience" checked={audience === 'tenants'} onChange={() => setAudience('tenants')} />เลือกบริษัท (ไม่เกิน {MAX_TENANTS})</label>
        {audience === 'tenants' && <div className="stack">
          <label className="sr-only" htmlFor="notice-company-search">ค้นบริษัท</label>
          <input id="notice-company-search" placeholder="ค้นรหัสหรือชื่อบริษัท" value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} />
          <span className="hint">เลือกแล้ว {picked.size}/{MAX_TENANTS} บริษัท</span>
          {!companies ? <Skeleton rows={2} /> : <div className="pick-list" data-notice-companies>{shown.map((c) => <label key={c.tenantId} className="pick-row check">
            <input type="checkbox" checked={picked.has(c.tenantId)} disabled={!picked.has(c.tenantId) && picked.size >= MAX_TENANTS} onChange={() => toggle(c.tenantId)} data-company={c.tenantCode} />
            <span>{c.companyName} <span className="code">{c.tenantCode}</span></span></label>)}
            {shown.length === 0 && <p className="hint">ไม่พบบริษัท</p>}</div>}
        </div>}
      </fieldset>
      <label><span>เหตุผล <span className="req">(จำเป็น)</span></span><textarea name="reason" required rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></label>
      {(title || body) && <div className={`notice-preview level-${level}`} aria-label="ตัวอย่างที่ลูกค้าจะเห็น">
        <span className="meta">ตัวอย่างที่ลูกค้าจะเห็น · {levelLabels[level]}</span>
        <strong>{title}</strong><p className="notice-body">{body}</p></div>}
      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end"><button type="button" className="btn" disabled={busy} onClick={() => onClose(false)}>ยกเลิก</button>
        <button className="btn primary" disabled={busy}>{busy ? 'กำลังบันทึก…' : 'สร้างประกาศ'}</button></div>
    </form>
  </dialog>
}
