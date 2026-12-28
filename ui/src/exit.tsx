import { useCallback, useEffect, useState } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, useRestoreFocus, type ConfirmState, type icons } from './common.tsx'
import { formatDate } from './admin.tsx'
import { day } from './billing.tsx'
import { PageHeader, ago, type ConsoleCtx } from './console.tsx'

// SVC-OPS-1229 แพ็ก 6 ปิดบริษัท (เก็บข้อมูล 5 ปี) และส่งออกข้อมูลทั้งชุด
// - แท็บ "ปิดบริษัท/ส่งออก" ในหน้าบริษัท: ขอปิด / ขอเปิดคืน (สองคน ผ่านกล่องรออนุมัติเดิม) · ขอส่งออกข้อมูลทั้งชุด (สองคน ลิงก์แสดงครั้งเดียวกับผู้อนุมัติ)
// - หน้า "บริษัทครบกำหนดเก็บข้อมูล": รายการ + ขั้นตอนตาม runbook ไม่มีปุ่มลบ (ลบทำนอกคอนโซลโดยสองคนเท่านั้น)

export const exitTodoIcons: Record<string, keyof typeof icons> = { retention_due: 'clock' }
// สิทธิ์เดียวกับฝั่ง server (canSeeRetention): เจ้าของ / customer_admin / customer_approver
export const canReadExit = (staff: ConsoleCtx['staff']) =>
  staff.role === 'owner' || (['customer_admin', 'customer_approver'] as const).some((p) => staff.permissions?.includes(p))

export type Closure = { closedAt: string | null, retainUntil: string, due: boolean }
type OpenRequest = { id: string, kind?: string, reason: string, requester_name: string, created_at: string, mine: boolean, status?: string, expires_at?: string | null }
export type ExitPanelData = {
  company: { id: string, tenant_code: string, tenant_name: string }
  status: string
  usage: { members: { active: number | null }, closure?: Closure | null } | null
  openAdminRequest: OpenRequest | null
  openExportRequest?: OpenRequest | null
  can: { requestSuspension: boolean, approveSuspension: boolean } // requestSuspension = customer_admin ใช้ขอปิด/เปิดคืน/ส่งออกด้วย
}
export type ExportLink = { link: string, expiresAt: string | null, maxDownloads: number | null, requestId: string | null }

const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'
const people = new Intl.NumberFormat('th-TH')

function useSend(ctx: ConsoleCtx, setError: (message: string) => void) {
  const [busy, setBusy] = useState(false)
  const send = useCallback(async (path: string, body: Record<string, unknown>, done: string) => {
    setBusy(true)
    setError('')
    try {
      const result = await api<unknown>(path, body, ctx.csrf)
      ctx.notify(done)
      ctx.refreshBadges()
      return result ?? true
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
      return undefined
    } finally {
      setBusy(false)
    }
  }, [ctx])
  return { busy, send }
}

export function ExitPanel({ ctx, data, onChanged }: { ctx: ConsoleCtx, data: ExitPanelData, onChanged: () => void }) {
  const [confirm, setConfirm] = useState<ConfirmState>()
  const [error, setError] = useState('')
  const { busy, send } = useSend(ctx, setError)
  const { company } = data
  const closure = data.usage?.closure ?? null
  const closed = !!closure
  const known = data.status !== 'unknown'
  const pendingExit = data.openAdminRequest && (data.openAdminRequest.kind === 'tenant_close' || data.openAdminRequest.kind === 'tenant_reopen') ? data.openAdminRequest : null
  const otherPending = data.openAdminRequest && !pendingExit ? data.openAdminRequest : null
  const facts = [{ label: 'บริษัท', value: <>{company.tenant_name} · <span className="code">{company.tenant_code}</span></> }]

  function askClose() {
    setConfirm({
      title: closed ? `ขอเปิด ${company.tenant_name} คืน?` : `ขอปิด ${company.tenant_name}?`,
      tone: closed ? 'primary' : 'danger',
      description: closed
        ? 'คำขอจะรอเจ้าหน้าที่อีกคนอนุมัติ (คุณอนุมัติเองไม่ได้) เมื่ออนุมัติแล้วผู้ใช้ของบริษัทบันทึกและแก้ไขข้อมูลได้ตามเดิม'
        : 'คำขอจะรอเจ้าหน้าที่อีกคนอนุมัติ (คุณอนุมัติเองไม่ได้) เมื่อปิดแล้ว ผู้ใช้ยังเข้าระบบ ดู และส่งออกข้อมูลได้ แต่บันทึกหรือแก้ไขอะไรไม่ได้ ระบบเก็บข้อมูลไว้ 5 ปีนับจากวันปิด ตามกฎหมายการบัญชี คำเชิญที่ยังไม่ได้ใช้จะถูกยกเลิก',
      details: [...facts, { label: 'ผู้ใช้ที่ได้รับผล', value: `${data.usage?.members.active == null ? '–' : people.format(data.usage.members.active)} คน` },
        ...(closure ? [{ label: 'เก็บข้อมูลถึง', value: day(closure.retainUntil) }] : [])],
      confirmLabel: closed ? 'ส่งคำขอเปิดคืน' : 'ส่งคำขอปิดบริษัท',
      reasonLabel: closed ? 'เหตุผลที่เปิดคืน' : 'เหตุผลที่ปิดบริษัท',
      onConfirm: (reason) => void send('/console/admin-requests', { tenantId: company.id, action: closed ? 'reopen' : 'close', reason }, 'ส่งคำขอแล้ว รอผู้อนุมัติคนที่สอง')
        .then((ok) => ok && onChanged()),
    })
  }
  function askExport() {
    setConfirm({
      title: `ขอส่งออกข้อมูลทั้งชุดของ ${company.tenant_name}?`, tone: 'primary',
      description: 'คำขอจะรอเจ้าหน้าที่อีกคนอนุมัติ ผู้อนุมัติจะได้ลิงก์ดาวน์โหลดแสดงครั้งเดียว ใช้ได้ภายใน 24 ชั่วโมง ไม่เกิน 3 ครั้ง ระบบนี้ไม่เก็บไฟล์และไม่เก็บลิงก์ ส่งลิงก์ให้ลูกค้าเองทางช่องทางที่ยืนยันตัวตนแล้ว',
      details: [...facts, { label: 'ไฟล์ที่ได้', value: 'ZIP รวมไฟล์ Excel และ CSV ทุกหมวด (ผังบัญชี เอกสาร สมุดรายวัน ลูกค้า/ผู้จำหน่าย สินค้า ยอดยกมา งบทดลอง)' }],
      confirmLabel: 'ส่งคำขอส่งออก', reasonLabel: 'เหตุผลที่ขอส่งออก (เช่น ลูกค้าขอข้อมูลก่อนเลิกใช้)',
      onConfirm: (reason) => void send('/exit/export-requests', { tenantId: company.id, reason }, 'ส่งคำขอแล้ว รอผู้อนุมัติคนที่สอง').then((ok) => ok && onChanged()),
    })
  }
  function cancelRequest(request: OpenRequest) {
    setConfirm({
      title: 'ยกเลิกคำขอนี้?', confirmLabel: 'ยกเลิกคำขอ', description: 'คำขอจะออกจากกล่องรออนุมัติ ถ้ายังจำเป็นต้องส่งใหม่',
      onConfirm: () => void send(`/console/admin-requests/${request.id}/cancel`, {}, 'ยกเลิกคำขอแล้ว').then((ok) => ok && onChanged()),
    })
  }
  const pendingNote = (request: OpenRequest, title: string) => <div className="callout" role="status"><Icon name="clock" /><span>
    <strong>{title}</strong>
    <p>โดย {request.requester_name} · {ago(request.created_at)} · เหตุผล “{request.reason}”
      {request.status === 'approving' || request.status === 'verifying' ? ' · กำลังดำเนินการที่ Core' : ''}
      {request.expires_at && request.status === 'pending' && <> · หมดอายุ {formatDate(request.expires_at, true)} ถ้ายังไม่มีผู้อนุมัติ</>}</p></span>
    <span className="callout-actions">{request.mine && request.status === 'pending' ? <button type="button" className="btn" disabled={busy} onClick={() => cancelRequest(request)}>ยกเลิกคำขอ</button>
      : <a className="btn" href="#/approvals">ไปที่รออนุมัติ</a>}</span></div>

  return <div className="stack" data-testid="exit-panel">
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    <section aria-labelledby="exit-close-title" className="stack">
      <h2 id="exit-close-title">สถานะการปิดบริษัท</h2>
      <dl className="facts">
        <div><dt>สถานะ</dt><dd>{!known ? <Chip tone="pending">ไม่ทราบสถานะ</Chip> : closed ? <Chip tone="bad">ปิดแล้ว</Chip> : <Chip tone="allowed">เปิดใช้งาน</Chip>}</dd></div>
        {closure && <div><dt>ปิดเมื่อ</dt><dd>{formatDate(closure.closedAt, true)}</dd></div>}
        {closure && <div><dt>เก็บข้อมูลถึงวันที่</dt><dd>{day(closure.retainUntil)}{closure.due && <> <Chip tone="bad">ครบกำหนดแล้ว</Chip></>}</dd></div>}
      </dl>
      <p className="hint">{closed
        ? 'ผู้ใช้ของบริษัทเข้าระบบ ดู และส่งออกข้อมูลได้ แต่บันทึกหรือแก้ไขไม่ได้ เมื่อครบกำหนดเก็บ บริษัทจะขึ้นในหน้า "บริษัทครบกำหนดเก็บข้อมูล" เพื่อดำเนินการตามขั้นตอน'
        : 'ปิดบริษัทเมื่อลูกค้าเลิกใช้บริการ ข้อมูลยังเก็บไว้ 5 ปีตามกฎหมายการบัญชี ลูกค้ายังเข้าดูและส่งออกได้ตลอดช่วงนั้น'}</p>
      {pendingExit && pendingNote(pendingExit, pendingExit.kind === 'tenant_close' ? 'มีคำขอปิดบริษัทนี้รออนุมัติ' : 'มีคำขอเปิดบริษัทนี้คืนรออนุมัติ')}
      {otherPending && <p className="hint">มีคำขอระงับ/เปิดใช้บริษัทนี้ค้างอยู่ รอให้คำขอนั้นจบก่อนจึงขอปิดหรือเปิดคืนได้</p>}
      {data.can.requestSuspension && known && !data.openAdminRequest && data.status !== 'suspended' && <div className="actions">
        <button type="button" disabled={busy} className={closed ? 'btn primary' : 'btn danger-outline'} onClick={askClose} data-testid="exit-close-request">
          <Icon name={closed ? 'power' : 'ban'} size={17} />{closed ? 'ขอเปิดบริษัทคืน' : 'ขอปิดบริษัท'}</button></div>}
      {data.status === 'suspended' && <p className="hint">บริษัทถูกระงับอยู่ ต้องเปิดใช้ก่อนจึงขอปิดหรือเปิดคืนได้</p>}
    </section>
    <section aria-labelledby="exit-export-title" className="stack">
      <h2 id="exit-export-title">ส่งออกข้อมูลทั้งชุด</h2>
      <p className="hint">Super User ของบริษัทส่งออกเองได้ที่ ตั้งค่า › กิจการ ในโปรแกรม ใช้คำขอนี้เมื่อลูกค้าเข้าระบบเองไม่ได้ ต้องมีผู้อนุมัติอีกคน</p>
      {data.openExportRequest && pendingNote(data.openExportRequest, 'มีคำขอส่งออกข้อมูลของบริษัทนี้รออนุมัติ')}
      {data.can.requestSuspension && known && !data.openExportRequest && <div className="actions">
        <button type="button" className="btn" disabled={busy} onClick={askExport} data-testid="exit-export-request"><Icon name="download" size={17} />ขอส่งออกข้อมูลทั้งชุด</button></div>}
    </section>
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </div>
}

// ลิงก์ดาวน์โหลดข้อมูลทั้งชุด แสดงครั้งเดียวกับผู้อนุมัติ ระบบไม่เก็บลิงก์ ปิดก่อนคัดลอกต้องยืนยันอีกครั้ง
export function ExportLinkOnce({ issued, company, onClose }: { issued: ExportLink, company: string, onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const [leaving, setLeaving] = useState(false)
  useRestoreFocus()
  const close = () => { if (copied || leaving) onClose(); else setLeaving(true) }
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => { event.preventDefault(); close() }}
    aria-labelledby="export-once-title" className="invite-once" data-testid="export-link-dialog">
    <div className="dialog-head">
      <span className="dialog-icon"><Icon name="download" size={20} /></span>
      <div><h2 id="export-once-title">ลิงก์ดาวน์โหลดข้อมูลทั้งชุด</h2><p className="dialog-context"><b>{company}</b></p></div>
    </div>
    <div className="callout warn"><Icon name="alert" /><span><b>แสดงครั้งเดียวเท่านั้น</b> ระบบไม่เก็บลิงก์และไม่เก็บไฟล์ ปิดหน้าต่างแล้วดูอีกไม่ได้ ถ้าลิงก์หายให้ส่งคำขอใหม่</span></div>
    <label><span>ลิงก์ดาวน์โหลด</span>
      <textarea readOnly rows={3} value={issued.link} onFocus={(e) => e.currentTarget.select()} className="code invite-link" data-testid="export-link" /></label>
    <dl className="confirm-facts">
      <div><dt>ลิงก์หมดอายุ</dt><dd>{issued.expiresAt ? formatDate(issued.expiresAt, true) : '–'} (ภายใน 24 ชั่วโมง)</dd></div>
      <div><dt>ดาวน์โหลดได้</dt><dd>{issued.maxDownloads ?? 3} ครั้ง</dd></div>
      {issued.requestId && <div><dt>เลขอ้างอิง</dt><dd className="code">{issued.requestId}</dd></div>}
    </dl>
    <p className="hint">ส่งลิงก์ให้ลูกค้าเองทางช่องทางที่ยืนยันตัวตนแล้ว ผู้เปิดลิงก์กดดาวน์โหลดแล้วได้ไฟล์ ZIP ระบบสร้างไฟล์ตอนกดดาวน์โหลดและไม่เก็บสำเนา</p>
    {leaving && <div className="callout warn" role="alert"><Icon name="alert" /><span><strong>ปิดหน้าต่างโดยยังไม่ได้คัดลอกลิงก์?</strong> ปิดแล้วดูลิงก์นี้อีกไม่ได้ กด "ปิดหน้าต่าง" อีกครั้งเพื่อยืนยัน</span></div>}
    <div className="actions end">
      <button type="button" className="btn" onClick={() => {
        void navigator.clipboard?.writeText(issued.link).then(() => setCopied(true)).catch(() => undefined)
      }}><Icon name={copied ? 'check' : 'copy'} size={16} />{copied ? 'คัดลอกแล้ว' : 'คัดลอกลิงก์'}</button>
      <button type="button" className="btn primary" onClick={close} data-testid="export-link-close">{copied ? 'คัดลอกแล้ว ปิดหน้าต่าง' : 'ปิดหน้าต่าง'}</button>
    </div>
  </dialog>
}

type DueItem = { tenantId: string, tenantCode: string | null, companyName: string | null, closedAt: string | null, retainUntil: string, members: number | null }
type Due = { today: string | null, items: DueItem[], checklist: string[], runbook: string }

// บริษัทที่ปิดแล้วครบกำหนดเก็บข้อมูล: รายการ + ขั้นตอนตรวจ ไม่มีปุ่มลบ
export function ExitDuePage({ ctx }: { ctx: ConsoleCtx }) {
  const [data, setData] = useState<Due>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setData(await api<Due>('/exit/due'))
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [ctx])
  useEffect(() => { void load() }, [load])
  return <>
    <PageHeader title="บริษัทครบกำหนดเก็บข้อมูล" purpose="บริษัทที่ปิดแล้วและเก็บข้อมูลครบ 5 ปี ดำเนินการตามขั้นตอนด้านล่างนอกคอนโซล โดยสองคน หน้านี้ไม่มีปุ่มลบข้อมูล"
      action={<button type="button" className="btn" disabled={loading} onClick={() => void load()}><Icon name="refresh" size={16} />โหลดใหม่</button>} />
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {!data && loading && <Skeleton rows={4} />}
    {data && <>
      <section className="panel" aria-labelledby="due-list-title" data-testid="exit-due-list">
        <div className="panel-head"><h2 id="due-list-title">ครบกำหนดแล้ว</h2><span className="meta">ณ วันที่ {day(data.today)}</span></div>
        {data.items.length === 0 ? <EmptyState icon="check" title="ยังไม่มีบริษัทที่ครบกำหนด" hint="บริษัทที่ปิดแล้วจะขึ้นที่นี่เมื่อถึงวันครบกำหนดเก็บข้อมูล" />
          : <div className="table-wrap"><table className="data-table">
            <thead><tr><th scope="col">บริษัท</th><th scope="col">ปิดเมื่อ</th><th scope="col">เก็บถึงวันที่</th><th scope="col">ผู้ใช้</th><th scope="col"><span className="sr-only">เปิด</span></th></tr></thead>
            <tbody>{data.items.map((item) => <tr key={item.tenantId}>
              <td><strong>{item.companyName ?? '–'}</strong>{item.tenantCode && <span className="code block">{item.tenantCode}</span>}</td>
              <td>{formatDate(item.closedAt)}</td>
              <td>{day(item.retainUntil)} <Chip tone="bad">ครบกำหนด</Chip></td>
              <td>{item.members == null ? '–' : people.format(item.members)} คน</td>
              <td className="row-go"><a href={`#/companies/${item.tenantId}/exit`} aria-label={`เปิด ${item.companyName ?? 'บริษัท'}`}><Icon name="arrow" size={16} /></a></td>
            </tr>)}</tbody>
          </table></div>}
      </section>
      <section className="panel" aria-labelledby="due-steps-title" data-testid="exit-due-checklist">
        <div className="panel-head"><h2 id="due-steps-title">ขั้นตอนเมื่อครบกำหนด</h2></div>
        <ol className="stack">{data.checklist.map((step, index) => <li key={index}>{step}</li>)}</ol>
        <p className="hint">คู่มือ: {data.runbook} · ทำโดยผู้มีสิทธิ์ฐานข้อมูลสองคน (คนทำและคนตรวจ) ลบข้อมูลส่วนบุคคลของผู้ใช้ก่อน แล้วจึงลบบริษัท</p>
      </section>
    </>}
  </>
}
