import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, formValues, type ConfirmState } from './common.tsx'
import { formatDate } from './admin.tsx'
import { PageHeader, ago, canReadUsers, type ConsoleCtx } from './console.tsx'
import { clearPending, pendingFor, pendingKeyChanged, pendingMemoryOnly, pendingStoreKey, readPending, rejectionNotice, sendPending, type PendingReply } from './pending-reply.ts'

// HELP-CONTACT (24 ธ.ค. 2569) เรื่องที่ลูกค้าแจ้งจากเมนูช่วยเหลือของ Dooldoo: กล่องเรื่อง · อ่าน/ตอบ · ปิด/เปิดอีกครั้ง
// และหน้าตั้งช่องทางติดต่อที่ลูกค้าเห็น (เจ้าของ) · server ตรวจสิทธิ์ซ้ำทุกคำขอ (Service + Core)

type Category = 'usage' | 'accounting' | 'data' | 'users' | 'modules' | 'other'
type Status = 'open' | 'answered' | 'closed'
export const categoryLabels: Record<Category, string> = {
  usage: 'วิธีใช้งาน', accounting: 'บัญชีและภาษี', data: 'ข้อมูลไม่ถูกต้อง', users: 'ผู้ใช้และสิทธิ์', modules: 'โมดูลเสริม', other: 'อื่น ๆ',
}
const statusLabels: Record<Status, string> = { open: 'รอเจ้าหน้าที่ตอบ', answered: 'เจ้าหน้าที่ตอบแล้ว', closed: 'ปิดเรื่องแล้ว' }
const statusTone: Record<Status, 'pending' | 'allowed' | 'denied'> = { open: 'pending', answered: 'allowed', closed: 'denied' }

type Ticket = {
  id: string, number: string, subject: string, category: Category, status: Status, createdAt: string | null, updatedAt: string | null,
  createdByName: string, tenantId: string | null, tenantCode: string, companyName: string, waiting: boolean,
  lastCustomerMessageAt: string | null, lastStaffReplyAt: string | null,
}
type ThreadTicket = Ticket & { screen: string | null, createdBy: string | null, closedAt: string | null, closedBy: 'staff' | 'customer' | null }
type Message = { id: string, from: 'customer' | 'staff', authorName: string, body: string, createdAt: string | null }
type Kind = 'phone' | 'email' | 'line' | 'web'
type Channel = { kind: Kind, label: string, value: string, href?: string | null }
type Contact = { channels: Channel[], hours: string, note: string, updatedAt: string | null, updatedByName: string | null }

export const canHelpdesk = (staff: ConsoleCtx['staff']) => staff.role === 'owner' || staff.permissions?.includes('support') === true

const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'

export function TicketStatus({ status }: { status: Status }) {
  return <Chip tone={statusTone[status]}>{statusLabels[status]}</Chip>
}

// ---------------- กล่องเรื่อง ----------------

const statusFilters: [string, string][] = [['active', 'ยังไม่ปิด'], ['open', 'รอเจ้าหน้าที่ตอบ'], ['answered', 'เจ้าหน้าที่ตอบแล้ว'], ['closed', 'ปิดเรื่องแล้ว'], ['', 'ทั้งหมด']]

export function HelpdeskPage({ ctx, id, params }: { ctx: ConsoleCtx, id: string, params: URLSearchParams }) {
  if (id) return <ThreadPage key={id} ctx={ctx} id={id} />
  return <InboxPage ctx={ctx} tenant={params.get('tenant') ?? ''} />
}

function InboxPage({ ctx, tenant }: { ctx: ConsoleCtx, tenant: string }) {
  const initial = new URLSearchParams({ status: 'active', ...(tenant ? { tenant } : {}) }).toString()
  const [query, setQuery] = useState(initial)
  const [items, setItems] = useState<Ticket[]>()
  const [next, setNext] = useState<string | null>(null)
  const [owner, setOwner] = useState(false)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async (params: string, cursor?: string) => {
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const page = new URLSearchParams(params)
      if (cursor) page.set('cursor', cursor)
      const result = await api<{ items: Ticket[], nextCursor: string | null, canEditContact: boolean }>(`/helpdesk/tickets${page.size ? `?${page}` : ''}`)
      if (mine !== seq.current) return
      setItems((before) => cursor && before ? [...before, ...result.items] : result.items)
      setNext(result.nextCursor)
      setOwner(result.canEditContact)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else if (mine === seq.current) setError(errorText(err))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [ctx])
  useEffect(() => { void load(initial) }, [])

  function search(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event)
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(values)) if (typeof value === 'string' && value.trim()) params.set(key, value.trim())
    if (tenant) params.set('tenant', tenant)
    setQuery(params.toString())
    void load(params.toString())
  }
  const company = tenant && items?.find((item) => item.tenantId === tenant)

  return <>
    <PageHeader title="เรื่องที่ลูกค้าแจ้ง" purpose="ลูกค้าแจ้งปัญหาจากเมนูช่วยเหลือ > ติดต่อเจ้าหน้าที่ ใน Dooldoo เปิดเรื่องเพื่ออ่านและตอบ ลูกค้าเห็นคำตอบในหน้าเดียวกันนั้น"
      action={owner && <a className="btn" href="#/contact"><Icon name="phone" size={16} />ช่องทางติดต่อ</a>} />
    {tenant && <div className="callout"><Icon name="building" size={18} /><span>แสดงเฉพาะเรื่องของ <b>{company ? company.companyName : 'บริษัทที่เลือก'}</b>
      {' · '}<a href="#/helpdesk">ดูทุกบริษัท</a></span></div>}
    <section className="panel" aria-label="รายการเรื่องที่ลูกค้าแจ้ง">
      <form className="filter-bar" onSubmit={search}>
        <label className="grow">ค้นหา<span className="search"><Icon name="search" size={17} />
          <input type="search" name="q" maxLength={100} placeholder="เลขเรื่อง หัวข้อ ชื่อบริษัท รหัสบริษัท หรือชื่อผู้แจ้ง" /></span></label>
        <label>สถานะ<select name="status" defaultValue="active">{statusFilters.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
        <label>หมวด<select name="category" defaultValue=""><option value="">ทั้งหมด</option>
          {(Object.keys(categoryLabels) as Category[]).map((key) => <option key={key} value={key}>{categoryLabels[key]}</option>)}</select></label>
        <div className="filter-buttons">
          <button type="reset" className="btn ghost" onClick={() => { setQuery(initial); void load(initial) }}>ล้าง</button>
          <button className="btn primary" disabled={loading}><Icon name="search" size={16} />ค้นหา</button>
        </div>
      </form>
      {error && <div className="load-error" role="alert"><EmptyState icon="alert" title="โหลดข้อมูลไม่สำเร็จ" hint={error} />
        <button type="button" className="btn" onClick={() => void load(query)}><Icon name="refresh" size={16} />ลองอีกครั้ง</button></div>}
      {!items && !error && <Skeleton rows={6} />}
      {items && items.length === 0 && <EmptyState icon="chat" title={query === initial ? 'ไม่มีเรื่องที่ยังไม่ปิด' : 'ไม่พบเรื่องตามเงื่อนไข'}
        hint={query === initial ? 'เมื่อลูกค้าแจ้งเรื่องใหม่ เรื่องจะขึ้นที่นี่และที่ตัวนับข้างเมนู' : 'ลองล้างตัวกรอง หรือค้นด้วยเลขเรื่อง เช่น HD-000123'} />}
      {items && items.length > 0 && <>
        <p className="list-meta" aria-live="polite">แสดง {items.length} เรื่อง{next ? ' (มีต่อ)' : ''}</p>
        <div className="table-wrap"><table className="data-table helpdesk-table">
          <thead><tr><th scope="col">เรื่อง</th><th scope="col">บริษัท</th><th scope="col">หมวด</th><th scope="col">สถานะ</th><th scope="col">อัปเดตล่าสุด</th><th scope="col"><span className="sr-only">เปิด</span></th></tr></thead>
          <tbody>{items.map((item) => <tr key={item.id} className={item.waiting ? 'is-new' : undefined}>
            <td>
              <span className="ticket-title">{item.waiting && <span className="new-dot" title="มีข้อความใหม่จากลูกค้า"><span className="sr-only">มีข้อความใหม่จากลูกค้า</span></span>}
                <a className="strong-link" href={`#/helpdesk/${item.id}`}>{item.subject}</a></span>
              <span className="meta block"><span className="code">{item.number}</span> · แจ้งโดย {item.createdByName}</span>
            </td>
            <td>{item.tenantId ? <a className="text-link" href={`#/companies/${item.tenantId}`}>{item.companyName}</a> : item.companyName}<span className="code block">{item.tenantCode}</span></td>
            <td>{categoryLabels[item.category]}</td>
            <td><TicketStatus status={item.status} /></td>
            <td><span title={formatDate(item.updatedAt, true)}>{ago(item.updatedAt)}</span></td>
            <td className="row-go"><a href={`#/helpdesk/${item.id}`} aria-label={`เปิดเรื่อง ${item.number}`}><Icon name="arrow" size={16} /></a></td>
          </tr>)}</tbody>
        </table></div>
        {next && <button type="button" className="btn block" disabled={loading} onClick={() => void load(query, next)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button>}
      </>}
    </section>
  </>
}

// ---------------- อ่าน/ตอบเรื่อง ----------------

// รหัสคำตอบหนึ่งครั้ง (uuid v4) ส่งรหัสเดิมเมื่อกดส่งซ้ำด้วยข้อความเดิม ระบบจึงไม่เพิ่มคำตอบซ้ำ
function newRequestKey() {
  if (typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = crypto.getRandomValues(new Uint8Array(16))
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

function ThreadPage({ ctx, id }: { ctx: ConsoleCtx, id: string }) {
  const [data, setData] = useState<{ ticket: ThreadTicket, messages: Message[], olderCursor: string | null }>()
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [error, setError] = useState('')
  const [actionError, setActionError] = useState('')
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState('')
  const [confirm, setConfirm] = useState<ConfirmState>()
  const end = useRef<HTMLLIElement>(null)
  const storeKey = pendingStoreKey(ctx.staff.id, id)
  // FIX4-1224-B (R4-05) คำตอบที่ส่งแล้วแต่ยังไม่ทราบผลของบัญชีนี้ในเรื่องนี้ (ทุกแท็บ) แยกตามรหัสคำขอ
  //   อ่านใหม่เมื่อเปิดเรื่องและเมื่อแท็บอื่นเปลี่ยนที่เก็บ (storage event) ตรวจผลทีละรายการด้วยรหัสเดิม
  const [unsent, setUnsent] = useState<PendingReply[]>([])
  useEffect(() => {
    setUnsent(readPending(storeKey))
    const changed = (event: StorageEvent) => { if (pendingKeyChanged(storeKey, event.key)) setUnsent(readPending(storeKey)) }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [storeKey])

  const load = useCallback(async () => {
    setError('')
    try {
      setData(await api(`/helpdesk/tickets/${encodeURIComponent(id)}`))
      ctx.refreshBadges()
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    }
  }, [id, ctx])
  useEffect(() => { void load() }, [load])

  async function act<T>(path: string, body: Record<string, unknown>, done: string): Promise<T | undefined> {
    setBusy(true)
    setActionError('')
    try {
      const result = await api<T>(path, body, ctx.csrf)
      ctx.notify(done)
      ctx.refreshBadges()
      return result
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setActionError(errorText(err))
      return undefined
    } finally {
      setBusy(false)
    }
  }

  // ข้อความเก่ากว่า (หน้าละไม่เกินที่ Core กำหนด) ต่อไว้ด้านบน
  async function loadOlder() {
    if (!data?.olderCursor) return
    setLoadingOlder(true)
    setActionError('')
    try {
      const older = await api<{ messages: Message[], olderCursor: string | null }>(`/helpdesk/tickets/${encodeURIComponent(id)}?before=${encodeURIComponent(data.olderCursor)}`)
      setData((d) => d && { ...d, messages: [...older.messages, ...d.messages], olderCursor: older.olderCursor })
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setActionError(errorText(err))
    } finally {
      setLoadingOlder(false)
    }
  }

  // ส่ง/ตรวจผลหนึ่งรายการด้วยรหัสของรายการนั้น: บันทึกก่อนส่ง ได้ผลแล้วล้างเฉพาะรหัสนี้ (รายการของแท็บอื่นคงอยู่)
  // FIX5-1224-B (R5-06) ปฏิเสธถาวร (ข้อมูลไม่ถูกต้อง/ไม่มีสิทธิ์/ไม่พบเรื่อง) = ไม่ถูกบันทึก ระบบเลิกติดตามรายการนั้น และคืนข้อความไว้ในช่องตอบให้แก้
  async function deliver(entry: PendingReply, done: string) {
    setBusy(true)
    setActionError('')
    try {
      const result = await sendPending(storeKey, entry, (e) => api<{ message: Message, ticket: ThreadTicket }>(`/helpdesk/tickets/${id}/reply`,
        { body: e.draft, requestKey: e.key }, ctx.csrf))
      ctx.notify(done)
      ctx.refreshBadges()
      setData((d) => d && { ...d, ticket: result.ticket, messages: d.messages.some((m) => m.id && m.id === result.message.id) ? d.messages : [...d.messages, result.message] })
      requestAnimationFrame(() => end.current?.scrollIntoView({ block: 'nearest' }))
      return result
    } catch (err) {
      // FIX6-1224-B (R6-02) ล้างแล้ว (ส่งครั้งแรกถูกปฏิเสธถาวร) เท่านั้นที่บอกว่า "ไม่ถูกบันทึก" · ยังติดตาม = ตรวจผลไม่ได้ ครั้งก่อนอาจบันทึกแล้ว
      const tracked = readPending(storeKey).some((e) => e.key === entry.key)
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else {
        // FIX7-1224-B (R7-05) เลือกข้อความด้วย rejectionNotice (pending-reply.ts มีเทสต์ทุกกรณี)
        const notice = rejectionNotice(err instanceof ApiError ? err : undefined, tracked, errorText(err))
        setActionError(notice.message)
        if (notice.restoreDraft) setDraft((d) => d.trim() ? d : entry.draft)
      }
      return undefined
    } finally {
      setBusy(false)
      setUnsent(readPending(storeKey))
    }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!draft.trim() || !data) return
    // ข้อความเดิมของรายการที่ค้าง = รหัสเดิม (ไม่เพิ่มคำตอบซ้ำ) · ข้อความใหม่ = คำตอบใหม่ รหัสใหม่
    const entry = pendingFor(readPending(storeKey), draft, newRequestKey)
    if (await deliver(entry, 'ส่งคำตอบแล้ว ลูกค้าจะเห็นในเมนูช่วยเหลือของ Dooldoo')) setDraft((d) => d === entry.draft ? '' : d)
  }

  // เลิกติดตามคำตอบที่ค้าง (ทุกสถานะเรื่อง · FIX6-1224-B R6-02) ล้างเฉพาะรายการนี้ในเครื่องนี้ ไม่กระทบข้อความที่บันทึกแล้ว
  function discardPending(entry: PendingReply) {
    clearPending(storeKey, entry.key)
    setUnsent(readPending(storeKey))
  }

  function changeStatus(status: 'open' | 'closed') {
    if (!data) return
    setConfirm(status === 'closed' ? {
      title: 'ปิดเรื่องนี้', confirmLabel: 'ปิดเรื่อง', tone: 'primary',
      description: <><b>{data.ticket.number}</b> {data.ticket.subject}</>,
      details: [{ label: 'หลังปิด', value: 'ลูกค้าส่งข้อความเพิ่มในเรื่องนี้ไม่ได้ ต้องแจ้งเรื่องใหม่ (เปิดเรื่องอีกครั้งได้ภายหลัง)' }],
      onConfirm: () => void act<{ ticket: ThreadTicket }>(`/helpdesk/tickets/${id}/status`, { status }, 'ปิดเรื่องแล้ว')
        .then((r) => { if (r) setData((d) => d && { ...d, ticket: r.ticket }) }),
    } : {
      title: 'เปิดเรื่องนี้อีกครั้ง', confirmLabel: 'เปิดเรื่องอีกครั้ง', tone: 'primary',
      description: <><b>{data.ticket.number}</b> {data.ticket.subject}</>,
      details: [{ label: 'หลังเปิด', value: 'สถานะเป็น รอเจ้าหน้าที่ตอบ ลูกค้าและเจ้าหน้าที่ส่งข้อความเพิ่มได้' }],
      onConfirm: () => void act<{ ticket: ThreadTicket }>(`/helpdesk/tickets/${id}/status`, { status }, 'เปิดเรื่องอีกครั้งแล้ว')
        .then((r) => { if (r) setData((d) => d && { ...d, ticket: r.ticket }) }),
    })
  }

  if (!data) {
    return <>
      <PageHeader title="เรื่องที่ลูกค้าแจ้ง" purpose="กำลังเปิดเรื่อง" back={{ href: '#/helpdesk', label: 'เรื่องที่ลูกค้าแจ้ง' }} />
      {error ? <section className="panel load-error" role="alert"><EmptyState icon="alert" title="เปิดเรื่องไม่สำเร็จ" hint={error} />
        <button type="button" className="btn" onClick={() => void load()}><Icon name="refresh" size={16} />ลองอีกครั้ง</button></section> : <Skeleton rows={6} />}
    </>
  }
  const { ticket, messages, olderCursor } = data
  const closed = ticket.status === 'closed'
  return <>
    <PageHeader back={{ href: '#/helpdesk', label: 'เรื่องที่ลูกค้าแจ้ง' }}
      title={<span className="title-with-chip">{ticket.subject}<TicketStatus status={ticket.status} /></span>}
      purpose={<><span className="code">{ticket.number}</span> · {ticket.tenantId ? <a className="text-link" href={`#/companies/${ticket.tenantId}`}>{ticket.companyName}</a> : ticket.companyName} · {categoryLabels[ticket.category]}</>}
      action={closed
        ? <button type="button" className="btn" disabled={busy} onClick={() => changeStatus('open')}><Icon name="refresh" size={16} />เปิดเรื่องอีกครั้ง</button>
        : <button type="button" className="btn" disabled={busy} onClick={() => changeStatus('closed')}><Icon name="check" size={16} />ปิดเรื่อง</button>} />
    <div className="thread-layout">
      <section className="panel thread-panel" aria-labelledby="thread-title">
        <div className="panel-head"><h2 id="thread-title">ข้อความ</h2><span className="meta">{olderCursor ? `${messages.length} ข้อความล่าสุด` : `${messages.length} ข้อความ`}</span></div>
        {olderCursor && <button type="button" className="btn block" disabled={loadingOlder} onClick={() => void loadOlder()}>{loadingOlder ? 'กำลังโหลด…' : 'โหลดข้อความก่อนหน้า'}</button>}
        <ol className="thread">{messages.map((m, index) => <li key={m.id ?? index} ref={index === messages.length - 1 ? end : undefined} className={m.from === 'staff' ? 'msg staff' : 'msg customer'}>
          <div className="msg-head"><span className={m.from === 'staff' ? 'role owner' : 'role'}>{m.from === 'staff' ? 'เจ้าหน้าที่' : 'ลูกค้า'}</span>
            <strong>{m.authorName}</strong><span className="meta" title={formatDate(m.createdAt, true)}>{formatDate(m.createdAt, true)}</span></div>
          <p className="msg-body">{m.body}</p>
        </li>)}</ol>
        {actionError && <Alert tone="error" onClose={() => setActionError('')}>{actionError}</Alert>}
        {unsent.length > 0 && <div className="callout warn pending-replies" role="status"><Icon name="info" size={18} /><div>
          <strong>คำตอบที่ส่งไว้แต่ยังไม่ทราบผล ({unsent.length})</strong>
          {pendingMemoryOnly(storeKey) && <p>เบราว์เซอร์นี้บันทึกรายการลงเครื่องไม่ได้ ระบบจำคำตอบที่รอผลไว้เฉพาะในแท็บนี้ ข้ามการรีโหลดหรือแท็บอื่นไม่ได้ ตรวจผลก่อนปิดหรือรีโหลดหน้า</p>}
          <p>กด “ตรวจผล” ระบบส่งด้วยรหัสเดิมของคำตอบนั้น ถ้าบันทึกไว้แล้วจะแสดงข้อความเดิม ไม่ส่งซ้ำ{closed ? ' · เรื่องที่ปิดแล้วตรวจผลได้ แต่คำตอบที่ยังไม่ถูกบันทึกจะส่งไม่ได้จนกว่าจะเปิดเรื่องอีกครั้ง' : ''} · “เลิกติดตาม” ลบรายการนี้ในเครื่องนี้เท่านั้น ถ้าคำตอบบันทึกแล้วจะยังอยู่ในเรื่อง</p>
          <ul className="pending-replies-list">{unsent.map((entry) => <li key={entry.key}>
            <span className="pending-draft">{entry.draft.length > 160 ? `${entry.draft.slice(0, 160)}…` : entry.draft}</span>
            <span className="actions">
              <button type="button" className="btn" disabled={busy} onClick={() => void deliver(entry, 'ตรวจผลแล้ว คำตอบนี้บันทึกแล้ว')}><Icon name="refresh" size={16} />ตรวจผล</button>
              <button type="button" className="btn ghost" disabled={busy} onClick={() => discardPending(entry)}>เลิกติดตาม</button>
            </span>
          </li>)}</ul>
        </div></div>}
        {closed
          ? <div className="callout"><Icon name="info" size={18} /><span>เรื่องนี้ปิดแล้ว{ticket.closedBy === 'customer' ? ' (ลูกค้าปิดเอง)' : ''} · เปิดเรื่องอีกครั้งถ้าต้องตอบเพิ่ม</span></div>
          : <form className="reply-box" onSubmit={(event) => void send(event)}>
            <label>ตอบลูกค้า<textarea name="body" rows={5} maxLength={4000} required value={draft} onChange={(event) => setDraft(event.target.value)}
              placeholder="พิมพ์คำตอบเป็นข้อความธรรมดา ลูกค้าจะเห็นชื่อของคุณพร้อมข้อความ" />
              <span className="hint split-hint"><span>ห้ามขอรหัสผ่านหรือข้อมูลบัตรจากลูกค้า · ส่งแล้วแก้ไม่ได้</span><span>{draft.length}/4000</span></span></label>
            <div className="actions end"><button className="btn primary" disabled={busy || !draft.trim()}><Icon name="send" size={16} />{busy ? 'กำลังส่ง…' : 'ส่งคำตอบ'}</button></div>
          </form>}
      </section>
      <aside className="panel" aria-labelledby="ticket-facts-title">
        <h2 id="ticket-facts-title" className="section-title">รายละเอียดเรื่อง</h2>
        <dl className="facts">
          <div><dt>เลขเรื่อง</dt><dd className="code">{ticket.number}</dd></div>
          <div><dt>บริษัท</dt><dd>{ticket.tenantId ? <a className="text-link" href={`#/companies/${ticket.tenantId}`}>{ticket.companyName}</a> : ticket.companyName}<span className="code block">{ticket.tenantCode}</span></dd></div>
          <div><dt>ผู้แจ้ง</dt><dd>{ticket.createdBy && canReadUsers(ctx.staff) ? <a className="text-link" href={`#/users/${ticket.createdBy}`}>{ticket.createdByName}</a> : ticket.createdByName}</dd></div>
          <div><dt>หมวด</dt><dd>{categoryLabels[ticket.category]}</dd></div>
          {ticket.screen && <div><dt>หน้าจอที่แจ้ง</dt><dd className="code">{ticket.screen}</dd></div>}
          <div><dt>แจ้งเมื่อ</dt><dd>{formatDate(ticket.createdAt, true)}</dd></div>
          <div><dt>ตอบล่าสุด</dt><dd>{ticket.lastStaffReplyAt ? ago(ticket.lastStaffReplyAt) : 'ยังไม่ได้ตอบ'}</dd></div>
          {ticket.closedAt && <div><dt>ปิดเมื่อ</dt><dd>{formatDate(ticket.closedAt, true)}</dd></div>}
        </dl>
        <p className="hint">ข้อความในเรื่องเป็นข้อความธรรมดา แก้หรือลบภายหลังไม่ได้ ทุกการตอบ ปิด และเปิดอีกครั้งถูกบันทึกไว้ในบันทึกตรวจสอบ</p>
      </aside>
    </div>
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </>
}

// ---------------- ช่องทางติดต่อ (เจ้าของ) ----------------

const kindLabels: Record<Kind, string> = { phone: 'โทรศัพท์', email: 'อีเมล', line: 'LINE', web: 'เว็บไซต์' }
const kindPlaceholder: Record<Kind, string> = { phone: 'เช่น 02-000-0000', email: 'เช่น help@ตัวอย่าง.com', line: 'เช่น @dooldoo หรือลิงก์ line.me', web: 'เช่น https://…' }

export function ContactSettingsPage({ ctx }: { ctx: ConsoleCtx }) {
  const [saved, setSaved] = useState<Contact>()
  const [channels, setChannels] = useState<Channel[]>([])
  const [hours, setHours] = useState('')
  const [note, setNote] = useState('')
  const [error, setError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [busy, setBusy] = useState(false)

  const apply = (contact: Contact) => {
    setSaved(contact)
    setChannels(contact.channels.map(({ kind, label, value }) => ({ kind, label, value })))
    setHours(contact.hours)
    setNote(contact.note)
  }
  const load = useCallback(async () => {
    setLoadError('')
    try {
      apply(await api<Contact>('/helpdesk/contact'))
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setLoadError(errorText(err))
    }
  }, [ctx])
  useEffect(() => { void load() }, [load])

  const change = (index: number, patch: Partial<Channel>) => setChannels((list) => list.map((c, i) => i === index ? { ...c, ...patch } : c))
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setBusy(true)
    setError('')
    try {
      apply(await api<Contact>('/helpdesk/contact', { channels: channels.map(({ kind, label, value }) => ({ kind, label, value })), hours, note }, ctx.csrf))
      ctx.notify('บันทึกช่องทางติดต่อแล้ว ลูกค้าเห็นข้อมูลใหม่ทันที')
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const header = <PageHeader title="ช่องทางติดต่อ" back={{ href: '#/helpdesk', label: 'เรื่องที่ลูกค้าแจ้ง' }}
    purpose="ข้อมูลที่ลูกค้าเห็นในเมนูช่วยเหลือ > ติดต่อเจ้าหน้าที่ ของ Dooldoo ใส่เฉพาะช่องทางที่ทีมดูแลอยู่จริง" />
  if (!saved) {
    return <>{header}{loadError ? <section className="panel load-error" role="alert"><EmptyState icon="alert" title="โหลดข้อมูลไม่สำเร็จ" hint={loadError} />
      <button type="button" className="btn" onClick={() => void load()}><Icon name="refresh" size={16} />ลองอีกครั้ง</button></section> : <Skeleton rows={5} />}</>
  }
  return <>
    {header}
    <div className="contact-layout">
      <form className="panel stack" onSubmit={(event) => void save(event)} aria-labelledby="contact-form-title">
        <div className="panel-head"><h2 id="contact-form-title">ช่องทาง</h2><span className="meta">{channels.length}/10</span></div>
        {channels.length === 0 && <p className="hint">ยังไม่มีช่องทาง ลูกค้าจะเห็นเพียงแบบฟอร์มแจ้งเรื่อง</p>}
        <ol className="channel-list">{channels.map((channel, index) => <li key={index} className="channel-row">
          <label>ชนิด<select value={channel.kind} onChange={(event) => change(index, { kind: event.target.value as Kind })}>
            {(Object.keys(kindLabels) as Kind[]).map((kind) => <option key={kind} value={kind}>{kindLabels[kind]}</option>)}</select></label>
          <label>ชื่อที่แสดง<input value={channel.label} maxLength={60} required placeholder="เช่น ฝ่ายบริการลูกค้า" onChange={(event) => change(index, { label: event.target.value })} /></label>
          <label>{kindLabels[channel.kind]}<input value={channel.value} maxLength={200} required placeholder={kindPlaceholder[channel.kind]}
            inputMode={channel.kind === 'phone' ? 'tel' : channel.kind === 'email' ? 'email' : 'text'} onChange={(event) => change(index, { value: event.target.value })} /></label>
          <button type="button" className="icon-btn channel-remove" aria-label={`ลบช่องทางที่ ${index + 1}`} onClick={() => setChannels((list) => list.filter((_, i) => i !== index))}><Icon name="x" size={16} /></button>
        </li>)}</ol>
        <div><button type="button" className="btn" disabled={channels.length >= 10} onClick={() => setChannels((list) => [...list, { kind: 'phone', label: '', value: '' }])}>
          <Icon name="plus" size={16} />เพิ่มช่องทาง</button></div>
        <label>เวลาทำการ<input value={hours} maxLength={200} placeholder="เช่น จันทร์–ศุกร์ 9:00–18:00 (เว้นวันหยุดนักขัตฤกษ์)" onChange={(event) => setHours(event.target.value)} /></label>
        <label>หมายเหตุถึงลูกค้า<textarea rows={3} maxLength={500} value={note} placeholder="เช่น แจ้งเรื่องผ่านแบบฟอร์มนอกเวลาทำการได้ เจ้าหน้าที่ตอบในวันทำการถัดไป" onChange={(event) => setNote(event.target.value)} />
          <span className="hint split-hint"><span>ข้อความธรรมดา ห้ามใส่ข้อมูลภายในหรือรหัสผ่าน</span><span>{note.length}/500</span></span></label>
        {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
        <div className="actions end">
          <span className="meta">{saved.updatedAt ? `แก้ล่าสุด ${formatDate(saved.updatedAt, true)}${saved.updatedByName ? ` โดย ${saved.updatedByName}` : ''}` : 'ยังไม่เคยตั้งค่า'}</span>
          <button className="btn primary" disabled={busy}><Icon name="check" size={16} />{busy ? 'กำลังบันทึก…' : 'บันทึก'}</button>
        </div>
      </form>
      <aside className="panel contact-preview" aria-labelledby="contact-preview-title">
        <h2 id="contact-preview-title" className="section-title">ลูกค้าเห็นแบบนี้</h2>
        <p className="hint">ตัวอย่างจากข้อมูลที่บันทึกแล้ว</p>
        {saved.channels.length ? <ul className="preview-channels">{saved.channels.map((c, i) => <li key={i}>
          <span className="preview-kind"><Icon name={c.kind === 'phone' ? 'phone' : c.kind === 'email' ? 'send' : c.kind === 'line' ? 'chat' : 'arrow'} size={16} /></span>
          <span><span className="meta block">{c.label}</span>{c.value}</span>
        </li>)}</ul> : <EmptyState icon="phone" title="ยังไม่มีช่องทางติดต่อ" />}
        {saved.hours && <p className="preview-hours"><Icon name="clock" size={16} />{saved.hours}</p>}
        {saved.note && <p className="note quote">{saved.note}</p>}
      </aside>
    </div>
  </>
}
