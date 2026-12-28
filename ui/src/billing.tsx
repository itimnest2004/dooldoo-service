import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, formValues, useRestoreFocus, type ConfirmState, type icons } from './common.tsx'
import { PageHeader, type ConsoleCtx } from './console.tsx'

// SVC-OPS-1229 แพ็ก 5 หน้า "แพ็กเกจและการชำระ": รายการที่ต้องดูแล (ใกล้หมดอายุ 7 วัน / ค้างชำระ / ค้างเกิน 30 วัน) และแพ็กเกจรายบริษัท
// - ตั้ง/แก้แพ็กเกจ (ต่อบริษัท + โมดูลเสริม, ผู้ใช้สูงสุด, วันเริ่ม/หมดอายุ) · บันทึกการชำระด้วยมือ · ประวัติ
// - ค้างเกิน 30 วัน: ปุ่ม "สร้างคำขอระงับ" ส่งเข้าคิวอนุมัติสองคนเดิม (/console/admin-requests) ระบบไม่ระงับเอง
// - จำนวนเงินรูปแบบไทย 1,234.56 · วันที่ พ.ศ.

export const canReadBilling = (staff: ConsoleCtx['staff']) =>
  staff.role === 'owner' || (['customer_admin', 'customer_approver'] as const).some((p) => staff.permissions?.includes(p))

export const billingTodoIcons: Record<string, keyof typeof icons> = { billing_suspend: 'ban', billing_overdue: 'alert', billing_expiring: 'clock' }

type BillingState = { status: 'none' | 'active' | 'expiring' | 'overdue', daysLeft: number | null, daysOverdue: number | null, suggestSuspension: boolean }
type AttentionItem = BillingState & {
  tenantId: string, tenantCode: string | null, companyName: string, planName: string, expiresOn: string | null, suspended: boolean,
  activeUsers: number | null, maxUsers: number | null, openSuspensionRequest: boolean,
}
type Attention = { items: AttentionItem[], truncated: boolean, today: string | null, can: { edit: boolean, requestSuspension: boolean } }
type Addon = { module: 'hr' | 'transportation', fee: string }
type Subscription = {
  planName: string, billingCycle: 'monthly' | 'yearly', baseFee: string | null, addons: Addon[], totalFee: string | null, maxUsers: number | null,
  startsOn: string | null, expiresOn: string | null, note: string | null, version: number | null, updatedAt: string | null, updatedByName: string | null,
}
type Payment = {
  id: string | null, paidOn: string | null, amount: string | null, coversFrom: string | null, coversTo: string | null, note: string | null,
  recordedBy: string, recordedAt: string | null, expiresBefore: string | null, expiresAfter: string | null,
}
type HistoryItem = {
  action: string, staffName: string, reason: string, at: string | null, amount: string | null, coversFrom: string | null, coversTo: string | null,
  expiresBefore: string | null, expiresAfter: string | null, planName: string | null, maxUsers: number | null,
}
type CompanyBilling = {
  tenantId: string, tenantCode: string | null, companyName: string, suspended: boolean, today: string | null, subscription: Subscription | null,
  state: BillingState, usage: { activeUsers: number | null, maxUsers: number | null, overLimit: boolean },
  entitlements: { hr: boolean, transportation: boolean }, payments: Payment[], history: HistoryItem[], openSuspensionRequest: boolean,
  can: { edit: boolean, requestSuspension: boolean },
}

const moduleLabels: Record<Addon['module'], string> = { hr: 'HR และเงินเดือน', transportation: 'ขนส่ง' }
const cycleLabels = { monthly: 'รายเดือน', yearly: 'รายปี' }
const baht = new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
export const money = (value: string | null | undefined) => value == null ? '–' : baht.format(Number(value))
const thaiDay = new Intl.DateTimeFormat('th-TH', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
export const day = (value: string | null | undefined) => value ? thaiDay.format(new Date(`${value}T00:00:00Z`)) : '–'
const dayTime = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Bangkok' })
const stamp = (value: string | null | undefined) => value ? dayTime.format(new Date(value)) : '–'
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10)
const addMonths = (date: string, months: number) => {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCMonth(d.getUTCMonth() + months)
  return addDays(d.toISOString().slice(0, 10), -1)
}
const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'
// ช่องจำนวนเงินรับ "1,500" หรือ "1500.5" แล้วส่งเป็น "1500.50"
const moneyInput = (value: unknown) => {
  const text = String(value ?? '').replace(/[,\s]/g, '')
  return /^\d{1,12}(\.\d{1,2})?$/.test(text) ? text : null
}
const newKey = () => crypto.randomUUID()

export function StateChip({ state, suspended }: { state: BillingState, suspended?: boolean }) {
  if (suspended) return <Chip tone="bad">ระงับอยู่</Chip>
  if (state.status === 'none') return <Chip tone="denied">ยังไม่ตั้งแพ็กเกจ</Chip>
  if (state.status === 'active') return <Chip tone="allowed">ใช้งานได้ · อีก {state.daysLeft} วัน</Chip>
  if (state.status === 'expiring') return <Chip tone="pending">{state.daysLeft === 0 ? 'หมดอายุวันนี้' : `ใกล้หมดอายุ · อีก ${state.daysLeft} วัน`}</Chip>
  return <Chip tone="bad">{state.suggestSuspension ? `ค้างชำระเกิน 30 วัน (${state.daysOverdue} วัน)` : `ค้างชำระ ${state.daysOverdue} วัน`}</Chip>
}

function useData<T>(path: string, ctx: ConsoleCtx) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const seq = useRef(0)
  const reload = useCallback(async () => {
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
  }, [path, ctx])
  useEffect(() => { void reload() }, [reload])
  return { data, error, loading, reload }
}

// ปุ่ม "สร้างคำขอระงับ" = คำขอสองคนเดิม (ผู้อนุมัติคนที่สองต้องอนุมัติในหน้า รออนุมัติ) ระบบไม่ระงับเอง
function useSuspensionRequest(ctx: ConsoleCtx, onDone: () => void) {
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [error, setError] = useState('')
  const ask = (company: { tenantId: string, companyName: string, tenantCode: string | null }, state: BillingState, expiresOn: string | null) => setConfirm({
    title: `สร้างคำขอระงับ ${company.companyName}?`, tone: 'danger', confirmLabel: 'ส่งคำขอระงับ',
    description: 'คำขอจะรอเจ้าหน้าที่อีกคนที่มีสิทธิ์อนุมัติระงับบริษัท ระบบไม่ระงับเอง เมื่ออนุมัติแล้วผู้ใช้ของบริษัทเข้าระบบไม่ได้จนกว่าจะเปิดคืน (ข้อมูลยังอยู่ครบ)',
    details: [
      { label: 'บริษัท', value: <>{company.companyName}{company.tenantCode && <> · <span className="code">{company.tenantCode}</span></>}</> },
      { label: 'แพ็กเกจหมดอายุ', value: `${day(expiresOn)} (ค้างชำระ ${state.daysOverdue ?? '–'} วัน)` },
    ],
    reasonLabel: 'เหตุผลที่ขอระงับ', reasonHint: `เช่น ค้างชำระค่าบริการเกิน 30 วัน (หมดอายุ ${day(expiresOn)}) ติดต่อแล้วไม่ชำระ`,
    onConfirm: (reason) => void (async () => {
      setError('')
      try {
        await api('/console/admin-requests', { tenantId: company.tenantId, action: 'suspend', reason }, ctx.csrf)
        ctx.notify('ส่งคำขอระงับแล้ว รอผู้อนุมัติคนที่สอง')
        ctx.refreshBadges()
        onDone()
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
        else setError(errorText(err))
      }
    })(),
  })
  return { confirm, setConfirm, error, setError, ask }
}

function SuspendAction({ item, can, onAsk }: { item: { suspended: boolean, openSuspensionRequest: boolean } & BillingState, can: boolean, onAsk: () => void }) {
  if (!item.suggestSuspension) return null
  if (item.suspended) return <span className="meta">ระงับแล้ว</span>
  if (item.openSuspensionRequest) return <a className="text-link" href="#/approvals">มีคำขอระงับรออนุมัติ</a>
  if (!can) return <span className="meta">ให้ผู้มีสิทธิ์จัดการบัญชีลูกค้าสร้างคำขอระงับ</span>
  return <button type="button" className="btn danger" data-suspend-request onClick={onAsk}><Icon name="ban" size={16} />สร้างคำขอระงับ</button>
}

export function BillingPage({ ctx, id }: { ctx: ConsoleCtx, id: string }) {
  return id ? <BillingCompanyPage key={id} ctx={ctx} id={id} /> : <BillingListPage ctx={ctx} />
}

function BillingListPage({ ctx }: { ctx: ConsoleCtx }) {
  const { data, error, loading, reload } = useData<Attention>('/billing/attention', ctx)
  const suspension = useSuspensionRequest(ctx, () => void reload())
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ tenantId: string, tenantCode: string, companyName: string }[]>()
  const [searchError, setSearchError] = useState('')

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setSearchError('')
    try {
      const result = await api<{ items: { tenantId: string, tenantCode: string, companyName: string }[] }>(`/console/companies?${new URLSearchParams({ q: query.trim(), limit: '20' })}`)
      setFound(result.items)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setSearchError(errorText(err))
    }
  }

  const groups: [string, string, AttentionItem[]][] = data ? [
    ['suspend', 'ค้างชำระเกิน 30 วัน', data.items.filter((i) => i.suggestSuspension)],
    ['overdue', 'ค้างชำระ (เลยวันหมดอายุ)', data.items.filter((i) => i.status === 'overdue' && !i.suggestSuspension)],
    ['expiring', 'จะหมดอายุภายใน 7 วัน', data.items.filter((i) => i.status === 'expiring')],
  ] : []

  return <>
    <PageHeader title="แพ็กเกจและการชำระ" purpose="บริษัทที่แพ็กเกจใกล้หมดอายุหรือค้างชำระ ค่าบริการคิดต่อบริษัทและโมดูลเสริม บันทึกการชำระด้วยมือ ระบบไม่ระงับบริษัทเอง"
      action={<button type="button" className="btn" disabled={loading} onClick={() => void reload()}><Icon name="refresh" size={16} />โหลดใหม่</button>} />
    {suspension.error && <Alert tone="error" onClose={() => suspension.setError('')}>{suspension.error}</Alert>}
    <section className="panel" aria-label="เปิดแพ็กเกจของบริษัท">
      <form className="filter-bar" onSubmit={(event) => void search(event)}>
        <label className="grow">ค้นบริษัท<input value={query} onChange={(e) => setQuery(e.target.value)} maxLength={100} placeholder="รหัสหรือชื่อบริษัท" /></label>
        <button className="btn"><Icon name="search" size={16} />ค้นหา</button>
      </form>
      {searchError && <Alert tone="error">{searchError}</Alert>}
      {found && (found.length ? <ul className="inline-list" data-billing-found>{found.map((c) => <li key={c.tenantId}>
        <a className="strong-link" href={`#/billing/${c.tenantId}`}>{c.companyName}</a> <span className="code">{c.tenantCode}</span></li>)}</ul>
        : <p className="hint">ไม่พบบริษัท</p>)}
    </section>
    {error && !data && <Alert tone="error">{error}</Alert>}
    {!data && loading && <Skeleton rows={4} />}
    {data && (data.items.length === 0
      ? <section className="panel"><EmptyState icon="check" title="ไม่มีบริษัทที่ต้องดูแลเรื่องแพ็กเกจ" hint="บริษัทที่จะหมดอายุภายใน 7 วันหรือค้างชำระจะขึ้นที่นี่และใน สิ่งที่ต้องทำ" /></section>
      : groups.filter(([, , items]) => items.length).map(([key, label, items]) => <section key={key} className="panel" data-billing-group={key} aria-label={label}>
        <div className="panel-head"><h2>{label}</h2><span className="meta">{items.length} บริษัท</span></div>
        {key === 'suspend' && <div className="callout warn"><Icon name="alert" /><span><strong>ระบบไม่ระงับบริษัทเอง</strong>
          <p>ถ้าติดต่อแล้วยังไม่ชำระ ให้สร้างคำขอระงับ แล้วให้เจ้าหน้าที่อีกคนอนุมัติในหน้า รออนุมัติ</p></span></div>}
        <div className="table-wrap"><table className="data-table">
          <thead><tr><th>บริษัท</th><th>แพ็กเกจ</th><th>หมดอายุ</th><th>สถานะ</th><th>ผู้ใช้</th><th aria-label="การกระทำ" /></tr></thead>
          <tbody>{items.map((item) => <tr key={item.tenantId} data-billing-row={item.tenantCode ?? item.tenantId}>
            <td><a className="strong-link" href={`#/billing/${item.tenantId}`}>{item.companyName}</a><div className="meta code">{item.tenantCode}</div></td>
            <td>{item.planName}</td>
            <td>{day(item.expiresOn)}</td>
            <td><StateChip state={item} suspended={item.suspended} /></td>
            <td className={item.activeUsers != null && item.maxUsers != null && item.activeUsers > item.maxUsers ? 'tone-bad' : undefined}>{item.activeUsers ?? '–'} / {item.maxUsers ?? '–'}</td>
            <td><SuspendAction item={item} can={data.can.requestSuspension} onAsk={() => suspension.ask(item, item, item.expiresOn)} /></td>
          </tr>)}</tbody>
        </table></div>
      </section>))}
    <ConfirmDialog state={suspension.confirm} onClose={() => suspension.setConfirm(undefined)} />
  </>
}

function BillingCompanyPage({ ctx, id }: { ctx: ConsoleCtx, id: string }) {
  const { data, error, loading, reload } = useData<CompanyBilling>(`/billing/companies/${id}`, ctx)
  const suspension = useSuspensionRequest(ctx, () => void reload())
  const [dialog, setDialog] = useState<'plan' | 'payment' | null>(null)

  if (!data) return <>
    <PageHeader title="แพ็กเกจของบริษัท" purpose="กำลังเปิดข้อมูล" back={{ href: '#/billing', label: 'แพ็กเกจและการชำระ' }} />
    {error ? <Alert tone="error">{error}</Alert> : loading && <Skeleton rows={5} />}
  </>
  const sub = data.subscription
  const company = { tenantId: data.tenantId, companyName: data.companyName, tenantCode: data.tenantCode }
  return <>
    <PageHeader back={{ href: '#/billing', label: 'แพ็กเกจและการชำระ' }} title={data.companyName}
      purpose={<><span className="code">{data.tenantCode}</span> · แพ็กเกจ ผู้ใช้สูงสุด วันหมดอายุ และการชำระ</>}
      action={data.can.edit && <>
        <button type="button" className="btn" data-open="plan" onClick={() => setDialog('plan')}><Icon name="note" size={16} />{sub ? 'แก้แพ็กเกจ' : 'ตั้งแพ็กเกจ'}</button>
        {sub && <button type="button" className="btn primary" data-open="payment" onClick={() => setDialog('payment')}><Icon name="plus" size={16} />บันทึกการชำระ</button>}
      </>} />
    {suspension.error && <Alert tone="error" onClose={() => suspension.setError('')}>{suspension.error}</Alert>}
    <section className="panel" aria-labelledby="plan-title" data-billing-plan>
      <div className="panel-head"><h2 id="plan-title">แพ็กเกจปัจจุบัน</h2><StateChip state={data.state} suspended={data.suspended} /></div>
      {data.state.suggestSuspension && !data.suspended && <div className="callout danger-callout" data-billing-suggest><Icon name="alert" /><span>
        <strong>ค้างชำระเกิน 30 วัน ระบบไม่ระงับเอง</strong><p>ถ้าติดต่อแล้วยังไม่ชำระ ให้สร้างคำขอระงับ (ต้องมีผู้อนุมัติคนที่สอง)</p>
        <div className="callout-actions"><SuspendAction item={{ ...data.state, suspended: data.suspended, openSuspensionRequest: data.openSuspensionRequest }} can={data.can.requestSuspension}
          onAsk={() => suspension.ask(company, data.state, sub?.expiresOn ?? null)} /></div></span></div>}
      {!sub ? <EmptyState icon="info" title="ยังไม่ได้ตั้งแพ็กเกจ" hint={data.can.edit ? 'กด ตั้งแพ็กเกจ เพื่อกำหนดค่าบริการ ผู้ใช้สูงสุด และวันหมดอายุ' : 'ให้ผู้มีสิทธิ์จัดการบัญชีลูกค้าตั้งแพ็กเกจ'} />
        : <dl className="facts">
          <div><dt>แพ็กเกจ</dt><dd>{sub.planName} · {cycleLabels[sub.billingCycle]}</dd></div>
          <div><dt>ค่าบริการต่อบริษัท</dt><dd>{money(sub.baseFee)} บาท</dd></div>
          <div><dt>โมดูลเสริม</dt><dd>{sub.addons.length ? sub.addons.map((a) => <div key={a.module}>{moduleLabels[a.module]} {money(a.fee)} บาท
            {!data.entitlements[a.module] && <span className="meta"> · ยังไม่ได้เปิดโมดูลนี้ให้บริษัท</span>}</div>) : 'ไม่มี'}</dd></div>
          <div><dt>รวมต่อรอบ</dt><dd><strong data-billing-total>{money(sub.totalFee)} บาท</strong></dd></div>
          <div><dt>ผู้ใช้</dt><dd data-billing-usage className={data.usage.overLimit ? 'tone-bad' : undefined}>ใช้อยู่ {data.usage.activeUsers ?? '–'} จากสูงสุด {data.usage.maxUsers ?? '–'} คน
            {data.usage.overLimit && ' · เกินจำนวนในแพ็กเกจ'}</dd></div>
          <div><dt>ช่วงแพ็กเกจ</dt><dd>{day(sub.startsOn)} ถึง <strong data-billing-expires>{day(sub.expiresOn)}</strong></dd></div>
          {sub.note && <div><dt>หมายเหตุ</dt><dd className="note">{sub.note}</dd></div>}
          <div><dt>แก้ล่าสุด</dt><dd>{stamp(sub.updatedAt)} · {sub.updatedByName ?? '–'}</dd></div>
        </dl>}
    </section>
    <section className="panel" aria-labelledby="payments-title" data-billing-payments>
      <div className="panel-head"><h2 id="payments-title">การชำระ</h2><span className="meta">{data.payments.length ? `${data.payments.length} รายการล่าสุด` : ''}</span></div>
      {data.payments.length === 0 ? <EmptyState icon="history" title="ยังไม่มีการบันทึกการชำระ" />
        : <div className="table-wrap"><table className="data-table">
          <thead><tr><th>วันที่ชำระ</th><th className="num">จำนวนเงิน (บาท)</th><th>งวดที่ครอบคลุม</th><th>วันหมดอายุ</th><th>ผู้บันทึก</th></tr></thead>
          <tbody>{data.payments.map((p) => <tr key={p.id ?? `${p.recordedAt}`}>
            <td>{day(p.paidOn)}{p.note && <div className="meta">{p.note}</div>}</td>
            <td className="num">{money(p.amount)}</td>
            <td>{day(p.coversFrom)} – {day(p.coversTo)}</td>
            <td>{p.expiresBefore !== p.expiresAfter ? <>{day(p.expiresBefore)} → {day(p.expiresAfter)}</> : <span className="meta">ไม่เปลี่ยน</span>}</td>
            <td>{p.recordedBy}<div className="meta">{stamp(p.recordedAt)}</div></td>
          </tr>)}</tbody>
        </table></div>}
    </section>
    <section className="panel" aria-labelledby="billing-history-title" data-billing-history>
      <div className="panel-head"><h2 id="billing-history-title">ประวัติ</h2></div>
      {data.history.length === 0 ? <EmptyState icon="history" title="ยังไม่มีประวัติ" />
        : <ul className="timeline">{data.history.map((h, index) => <li key={index} className={h.action === 'billing.payment_record' ? 'grant' : undefined}>
          <span className="tl-dot"><Icon name={h.action === 'billing.payment_record' ? 'check' : 'note'} size={14} /></span>
          <div><strong>{h.action === 'billing.payment_record' ? `บันทึกการชำระ ${money(h.amount)} บาท` : `ตั้งแพ็กเกจ ${h.planName ?? ''}`}</strong>
            <div className="meta">{stamp(h.at)} · {h.staffName}</div>
            <div>{h.action === 'billing.payment_record'
              ? <>งวด {day(h.coversFrom)} – {day(h.coversTo)} · หมดอายุ {day(h.expiresBefore)} → {day(h.expiresAfter)}</>
              : <>หมดอายุ {h.expiresBefore ? `${day(h.expiresBefore)} → ` : ''}{day(h.expiresAfter)}{h.maxUsers != null ? ` · ผู้ใช้สูงสุด ${h.maxUsers} คน` : ''}</>}</div>
            {h.action !== 'billing.payment_record' && h.reason && <div className="note">{h.reason}</div>}
          </div>
        </li>)}</ul>}
    </section>
    {dialog === 'plan' && <PlanDialog ctx={ctx} data={data} onClose={(saved) => { setDialog(null); if (saved) void reload() }} />}
    {dialog === 'payment' && sub && <PaymentDialog ctx={ctx} data={data} onClose={(saved) => { setDialog(null); if (saved) void reload() }} />}
    <ConfirmDialog state={suspension.confirm} onClose={() => suspension.setConfirm(undefined)} />
  </>
}

function DialogFrame({ title, busy, error, onClose, onSubmit, submitLabel, children }: {
  title: string, busy: boolean, error: string, onClose: () => void, onSubmit: (event: FormEvent<HTMLFormElement>) => void, submitLabel: string, children: ReactNode,
}) {
  useRestoreFocus()
  return <dialog ref={(el) => { if (el && !el.open) el.showModal() }} aria-labelledby="billing-dialog-title" onCancel={(e) => { e.preventDefault(); if (!busy) onClose() }}>
    <form className="stack" onSubmit={onSubmit}>
      <div className="dialog-head"><span className="dialog-icon"><Icon name="note" size={20} /></span><div><h2 id="billing-dialog-title">{title}</h2></div></div>
      {children}
      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end"><button type="button" className="btn" disabled={busy} onClick={onClose}>ยกเลิก</button>
        <button className="btn primary" disabled={busy}>{busy ? 'กำลังบันทึก…' : submitLabel}</button></div>
    </form>
  </dialog>
}

function PlanDialog({ ctx, data, onClose }: { ctx: ConsoleCtx, data: CompanyBilling, onClose: (saved: boolean) => void }) {
  const sub = data.subscription
  const today = data.today ?? new Date().toISOString().slice(0, 10)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fee = (module: Addon['module']) => sub?.addons.find((a) => a.module === module)?.fee ?? ''
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const v = formValues(event) as Record<string, string>
    const baseFee = moneyInput(v.baseFee)
    if (!baseFee) return setError('ค่าบริการต้องเป็นตัวเลข ทศนิยมไม่เกิน 2 ตำแหน่ง')
    const addons: Addon[] = []
    for (const module of ['hr', 'transportation'] as const) {
      if (!v[`addon_${module}`]) continue
      const value = moneyInput(v[`fee_${module}`] || '0')
      if (!value) return setError(`ค่าโมดูล${moduleLabels[module]}ไม่ถูกต้อง`)
      addons.push({ module, fee: value })
    }
    setBusy(true)
    setError('')
    try {
      await api(`/billing/companies/${data.tenantId}/subscription`, {
        planName: v.planName, billingCycle: v.billingCycle, baseFee, addons, maxUsers: Number(v.maxUsers), startsOn: v.startsOn, expiresOn: v.expiresOn,
        note: v.note ?? '', reason: v.reason, expectedVersion: sub?.version ?? null,
      }, ctx.csrf)
      ctx.notify('บันทึกแพ็กเกจแล้ว')
      ctx.refreshBadges()
      onClose(true)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return <DialogFrame title={sub ? 'แก้แพ็กเกจ' : 'ตั้งแพ็กเกจ'} busy={busy} error={error} onClose={() => onClose(false)} onSubmit={(e) => void submit(e)} submitLabel="บันทึกแพ็กเกจ">
    <label>ชื่อแพ็กเกจ<input name="planName" required maxLength={80} defaultValue={sub?.planName ?? ''} autoFocus /></label>
    <div className="field-row">
      <label>ค่าบริการต่อบริษัท (บาท)<input name="baseFee" required inputMode="decimal" defaultValue={sub?.baseFee ?? ''} placeholder="1,500.00" /></label>
      <label>รอบคิดเงิน<select name="billingCycle" defaultValue={sub?.billingCycle ?? 'monthly'}><option value="monthly">รายเดือน</option><option value="yearly">รายปี</option></select></label>
    </div>
    <fieldset className="stack"><legend>โมดูลเสริม (คิดแยกรายการ)</legend>
      {(['hr', 'transportation'] as const).map((module) => <div key={module} className="field-row">
        <label className="check"><input type="checkbox" name={`addon_${module}`} defaultChecked={!!fee(module)} />{moduleLabels[module]}</label>
        <label className="sr-only" htmlFor={`fee_${module}`}>ค่า{moduleLabels[module]}</label>
        <input id={`fee_${module}`} name={`fee_${module}`} inputMode="decimal" defaultValue={fee(module)} placeholder="บาท" aria-label={`ค่า${moduleLabels[module]} (บาท)`} />
      </div>)}
    </fieldset>
    <label>จำนวนผู้ใช้สูงสุด<input name="maxUsers" type="number" required min={1} max={100000} defaultValue={sub?.maxUsers ?? 5} />
      <span className="hint">ตอนนี้ใช้อยู่ {data.usage.activeUsers ?? '–'} คน</span></label>
    <div className="field-row">
      <label>วันเริ่ม<input name="startsOn" type="date" required defaultValue={sub?.startsOn ?? today} /></label>
      <label>วันหมดอายุ<input name="expiresOn" type="date" required defaultValue={sub?.expiresOn ?? addMonths(today, 1)} /></label>
    </div>
    <label>หมายเหตุ<textarea name="note" rows={2} maxLength={500} defaultValue={sub?.note ?? ''} /><span className="hint">ห้ามใส่เลขบัญชีหรือเลขบัตร</span></label>
    <label><span>เหตุผลที่ตั้ง/แก้ <span className="req">(จำเป็น)</span></span><textarea name="reason" rows={2} required maxLength={500} /></label>
  </DialogFrame>
}

function PaymentDialog({ ctx, data, onClose }: { ctx: ConsoleCtx, data: CompanyBilling, onClose: (saved: boolean) => void }) {
  const sub = data.subscription!
  const today = data.today ?? new Date().toISOString().slice(0, 10)
  const [key] = useState(newKey) // รหัสคำขอคงที่ต่อการเปิดกล่องหนึ่งครั้ง กดซ้ำ/ส่งซ้ำไม่บันทึกสองครั้ง
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const from = sub.expiresOn && sub.expiresOn >= today ? addDays(sub.expiresOn, 1) : sub.expiresOn ? addDays(sub.expiresOn, 1) : today
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const v = formValues(event) as Record<string, string>
    const amount = moneyInput(v.amount)
    if (!amount || Number(amount) <= 0) return setError('จำนวนเงินต้องมากกว่า 0 ทศนิยมไม่เกิน 2 ตำแหน่ง')
    setBusy(true)
    setError('')
    try {
      const result = await api<{ expiresAfter: string | null }>(`/billing/companies/${data.tenantId}/payments`, {
        paidOn: v.paidOn, amount, coversFrom: v.coversFrom, coversTo: v.coversTo, note: v.note ?? '', requestKey: key,
      }, ctx.csrf)
      ctx.notify(`บันทึกการชำระแล้ว แพ็กเกจหมดอายุ ${day(result.expiresAfter)}`)
      ctx.refreshBadges()
      onClose(true)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }
  return <DialogFrame title="บันทึกการชำระ" busy={busy} error={error} onClose={() => onClose(false)} onSubmit={(e) => void submit(e)} submitLabel="บันทึกการชำระ">
    <p className="dialog-context">{data.companyName} · รวมต่อรอบ {money(sub.totalFee)} บาท · หมดอายุ {day(sub.expiresOn)}</p>
    <div className="field-row">
      <label>วันที่ชำระ<input name="paidOn" type="date" required defaultValue={today} max={today} autoFocus /></label>
      <label>จำนวนเงิน (บาท)<input name="amount" required inputMode="decimal" defaultValue={sub.totalFee ?? ''} /></label>
    </div>
    <div className="field-row">
      <label>งวดเริ่ม<input name="coversFrom" type="date" required defaultValue={from} /></label>
      <label>งวดสิ้นสุด<input name="coversTo" type="date" required defaultValue={addMonths(from, sub.billingCycle === 'yearly' ? 12 : 1)} /></label>
    </div>
    <p className="hint">ถ้างวดสิ้นสุดเลยวันหมดอายุเดิม วันหมดอายุของแพ็กเกจจะเลื่อนเป็นวันสิ้นสุดงวด</p>
    <label>หมายเหตุ<textarea name="note" rows={2} maxLength={500} placeholder="เช่น โอนเข้าบัญชีบริษัท อ้างอิงใบแจ้งหนี้" /><span className="hint">ห้ามใส่เลขบัญชีหรือเลขบัตร</span></label>
  </DialogFrame>
}
