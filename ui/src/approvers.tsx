import { useCallback, useEffect, useState } from 'react'
import { Alert, ApiError, Chip, ConfirmDialog, EmptyState, Icon, Skeleton, api, type ConfirmState } from './common.tsx'
import { formatDate } from './admin.tsx'
import { PageHeader, ago, type ConsoleCtx } from './console.tsx'

// SVC-OPS-APPROVER หน้า "ผู้อนุมัติ": ทะเบียนผู้อนุมัติของหน้าอนุมัติใน Core (อ่านจาก Core ทุกครั้ง)
// - ผู้อนุมัติใหม่และรหัสผ่านที่ลืมของผู้อนุมัติ: ทีมปฏิบัติการดำเนินการ (คอนโซลไม่มีทางเพิ่ม/เลือกบัญชี/ออกลิงก์)
// - เจ้าของ/สิทธิ์จัดการบัญชีลูกค้าขอปิด · เจ้าของขอเปิดคืนเฉพาะคนที่ถูกปิดจากคอนโซล
// - ทุกคำขอเข้ากล่องรออนุมัติเดิม ให้เจ้าหน้าที่ที่มีสิทธิ์อนุมัติอีกคนตัดสิน (server และ Core ตรวจซ้ำทุกเงื่อนไข)
// - บัญชีเจ้าหน้าที่ที่ผูกถูกปิดแล้ว แต่ยังอนุมัติได้ที่ Core = เตือนให้ขอปิด

// สิทธิ์เดียวกับฝั่ง server (canSeeApprovers)
export const canReadApprovers = (staff: ConsoleCtx['staff']) =>
  staff.role === 'owner' || (['customer_admin', 'customer_approver'] as const).some((p) => staff.permissions?.includes(p))

type Approver = {
  userId: string, username: string, displayName: string, status: 'active' | 'inactive' | 'disabled', linkedStaffId: string | null, linkedStaffName: string | null,
  linkedStaffDisabled: boolean, scriptAccount: boolean, suspended: boolean, openSessions: number, canEnable: boolean,
  lastChange: { action: string, at: string | null, requestId: string | null } | null
}
type OpenRequest = { id: string, kind: string, userId: string, userLabel: string | null, reason: string, requesterName: string, status: string, createdAt: string, mine: boolean }
type Page = { items: Approver[], scriptOnlyApprovers: number, openRequests: OpenRequest[], can: { enable: boolean, disable: boolean, approve: boolean } }

const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'ดำเนินการไม่สำเร็จ'
const kindLabel: Record<string, string> = { approver_enable: 'ขอเปิดคืน', approver_disable: 'ขอปิดผู้อนุมัติ' }

function StatusOf({ item }: { item: Approver }) {
  if (item.status === 'active') return <Chip tone="allowed">อนุมัติได้</Chip>
  if (item.status === 'disabled') return <Chip tone="bad">ปิดโดยทีมปฏิบัติการ</Chip>
  return <Chip tone="denied">ปิดแล้ว</Chip>
}

export function ApproversPage({ ctx }: { ctx: ConsoleCtx }) {
  const [data, setData] = useState<Page>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [confirm, setConfirm] = useState<ConfirmState>()
  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setData(await api<Page>('/console/approvers'))
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
    } finally {
      setLoading(false)
    }
  }, [ctx])
  useEffect(() => { void load() }, [load])

  const send = useCallback(async (path: string, body: Record<string, unknown>, done: string) => {
    setBusy(true)
    setError('')
    try {
      await api<unknown>(path, body, ctx.csrf)
      ctx.notify(done)
      ctx.refreshBadges()
      void load()
      return true
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else setError(errorText(err))
      return false
    } finally {
      setBusy(false)
    }
  }, [ctx, load])

  const openFor = (userId: string) => data?.openRequests.find((r) => r.userId === userId)
  const account = (item: Approver) => <>{item.displayName} · <span className="code">{item.username}</span></>
  function askDisable(item: Approver) {
    setConfirm({
      title: `ขอปิดผู้อนุมัติ ${item.displayName}?`, tone: 'danger', confirmLabel: 'ส่งคำขอปิด', reasonLabel: 'เหตุผลที่ปิด (เช่น ลาออก ย้ายงาน สงสัยบัญชีรั่ว)',
      description: 'คำขอจะรอเจ้าหน้าที่ที่มีสิทธิ์อนุมัติอีกคนตัดสิน เมื่ออนุมัติแล้วบัญชีนี้ยืนยันคำขอที่หน้าอนุมัติไม่ได้อีก ถูกออกจากหน้าอนุมัติทันที และลิงก์ตั้งรหัสผ่านที่ค้างจะใช้ไม่ได้',
      details: [{ label: 'บัญชี', value: account(item) }, { label: 'เข้าหน้าอนุมัติอยู่', value: `${item.openSessions} เซสชัน` }],
      onConfirm: (reason) => void send('/console/approvers/requests', { action: 'disable', userId: item.userId, reason }, 'ส่งคำขอแล้ว รอผู้อนุมัติคนที่สอง'),
    })
  }
  function askEnable(item: Approver) {
    setConfirm({
      title: `ขอเปิดผู้อนุมัติ ${item.displayName} คืน?`, tone: 'primary', confirmLabel: 'ส่งคำขอเปิดคืน', reasonLabel: 'เหตุผลที่เปิดคืน (เช่น กลับมาทำหน้าที่)',
      description: 'คำขอจะรอเจ้าหน้าที่ที่มีสิทธิ์อนุมัติอีกคนตัดสิน เปิดคืนได้เฉพาะคนที่ถูกปิดจากคอนโซล ถ้าบัญชีเพิ่งตั้งรหัสผ่านใหม่ภายใน 72 ชั่วโมงหรือมีลิงก์ค้าง ระบบจะไม่เปิดให้ เมื่อเปิดแล้วทุกเซสชันเดิมของบัญชีถูกปิด',
      details: [{ label: 'บัญชี', value: account(item) }, ...(item.linkedStaffName ? [{ label: 'เจ้าหน้าที่ที่ผูก', value: item.linkedStaffName }] : [])],
      onConfirm: (reason) => void send('/console/approvers/requests', { action: 'enable', userId: item.userId, reason }, 'ส่งคำขอแล้ว รอผู้อนุมัติคนที่สอง'),
    })
  }
  function askCancel(request: OpenRequest) {
    setConfirm({
      title: 'ยกเลิกคำขอนี้?', confirmLabel: 'ยกเลิกคำขอ', description: 'คำขอจะออกจากกล่องรออนุมัติ ถ้ายังจำเป็นต้องส่งใหม่',
      onConfirm: () => void send(`/console/admin-requests/${request.id}/cancel`, {}, 'ยกเลิกคำขอแล้ว'),
    })
  }

  if (!canReadApprovers(ctx.staff)) return <>
    <PageHeader title="ผู้อนุมัติ" purpose="ผู้ที่ยืนยันคำขอสร้างบริษัทและ Super User ที่หน้าอนุมัติใน Core" />
    <section className="panel"><EmptyState icon="shield" title="คุณยังไม่มีสิทธิ์ดูทะเบียนผู้อนุมัติ" hint="ต้องเป็นเจ้าของคอนโซล หรือมีสิทธิ์จัดการบัญชีลูกค้า หรือสิทธิ์อนุมัติระงับ/เปิดบริษัท" /></section>
  </>
  const staffOff = data?.items.filter((i) => i.status === 'active' && i.linkedStaffDisabled) ?? []
  return <>
    <PageHeader title="ผู้อนุมัติ" purpose="ผู้ที่ยืนยันคำขอสร้างบริษัทและ Super User ที่หน้าอนุมัติใน Core ขอปิดหรือเปิดคืนได้จากที่นี่ ทุกครั้งต้องมีเจ้าหน้าที่อีกคนอนุมัติ"
      action={<button type="button" className="btn" disabled={loading} onClick={() => void load()}><Icon name="refresh" size={16} />โหลดใหม่</button>} />
    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    <div className="callout" data-testid="approver-ops-note"><Icon name="info" /><span>
      <strong>เพิ่มผู้อนุมัติใหม่ และผู้อนุมัติลืมรหัสผ่าน: ให้ทีมปฏิบัติการดำเนินการ</strong>
      <p>ผู้อนุมัติต้องเป็นอิสระจากเจ้าหน้าที่คอนโซล คอนโซลจึงเพิ่มคน เลือกบัญชี หรือออกลิงก์ตั้งรหัสผ่านให้บัญชีผู้อนุมัติไม่ได้ ติดต่อทีมปฏิบัติการพร้อมชื่อผู้ใช้ของผู้อนุมัติ</p>
    </span></div>
    {!data && loading && <Skeleton rows={4} />}
    {data && <>
      {staffOff.length > 0 && <div className="callout warn" role="alert" data-testid="approver-staff-disabled"><Icon name="alert" /><span>
        <strong>บัญชีเจ้าหน้าที่ถูกปิดแล้ว แต่ยังเป็นผู้อนุมัติอยู่ {staffOff.length} คน</strong>
        <p>{staffOff.map((i) => i.displayName).join(', ')} ยังยืนยันคำขอที่หน้าอนุมัติใน Core ได้ ควรขอปิดผู้อนุมัติ</p>
      </span></div>}
      {data.openRequests.length > 0 && <section className="panel" aria-labelledby="approver-open-title" data-testid="approver-open">
        <div className="panel-head"><h2 id="approver-open-title">คำขอที่รออนุมัติ</h2><a className="meta" href="#/approvals">ไปที่รออนุมัติ</a></div>
        <ul className="stack">{data.openRequests.map((r) => <li key={r.id} className="callout" role="status"><Icon name="clock" /><span>
          <strong>{kindLabel[r.kind] ?? 'คำขอ'} · {r.userLabel ?? 'บัญชีผู้ใช้'}</strong>
          <p>โดย {r.requesterName} · {ago(r.createdAt)} · เหตุผล “{r.reason}”{r.status !== 'pending' && ' · กำลังดำเนินการที่ Core'}</p></span>
          <span className="callout-actions">{r.mine && r.status === 'pending'
            ? <button type="button" className="btn" disabled={busy} onClick={() => askCancel(r)}>ยกเลิกคำขอ</button>
            : <a className="btn" href="#/approvals">{data.can.approve && !r.mine ? 'ไปอนุมัติ' : 'ดูในรออนุมัติ'}</a>}</span></li>)}</ul>
      </section>}

      <section className="panel" aria-labelledby="approver-list-title" data-testid="approver-list">
        <div className="panel-head"><h2 id="approver-list-title">ทะเบียนผู้อนุมัติ</h2><span className="meta">{data.items.filter((i) => i.status === 'active').length} คนอนุมัติได้</span></div>
        {data.items.length === 0 ? <EmptyState icon="shield" title="ยังไม่มีผู้อนุมัติ" hint="ทีมปฏิบัติการเป็นผู้ลงทะเบียนผู้อนุมัติ" />
          : <div className="table-wrap"><table className="data-table">
            <thead><tr><th scope="col">ผู้อนุมัติ</th><th scope="col">สถานะ</th><th scope="col">ผูกกับเจ้าหน้าที่</th><th scope="col">เปลี่ยนล่าสุดจากคอนโซล</th><th scope="col"><span className="sr-only">จัดการ</span></th></tr></thead>
            <tbody>{data.items.map((item) => {
              const pending = openFor(item.userId)
              return <tr key={item.userId}>
                <td><a className="strong-link" href={`#/users/${item.userId}`}>{item.displayName}</a><span className="code block">{item.username}</span></td>
                <td><span className="chip-row"><StatusOf item={item} />{item.suspended && <Chip tone="bad">บัญชีถูกระงับ</Chip>}
                  {item.status === 'active' && item.openSessions > 0 && <Chip tone="pending">เข้าอยู่ {item.openSessions}</Chip>}</span></td>
                <td>{item.linkedStaffName ?? (item.linkedStaffId ? 'เจ้าหน้าที่ (บัญชีถูกลบ)' : '–')}
                  {item.linkedStaffDisabled && <span className="block"><Chip tone="bad">บัญชีเจ้าหน้าที่ถูกปิด</Chip></span>}
                  {item.linkedStaffDisabled && item.status === 'active' && <span className="meta block">ควรขอปิดผู้อนุมัติ</span>}</td>
                <td>{item.lastChange ? <>{item.lastChange.action === 'approver.disable' ? 'ปิด' : 'เปิดคืน'} {formatDate(item.lastChange.at, true)}</> : <span className="meta">ทีมปฏิบัติการตั้ง</span>}</td>
                <td><div className="actions end">
                  {pending ? <Chip tone="pending">{kindLabel[pending.kind]}ค้างอยู่</Chip>
                    : item.status === 'active' && data.can.disable ? <button type="button" className="btn danger-outline" disabled={busy} onClick={() => askDisable(item)} data-testid="approver-disable"><Icon name="ban" size={16} />ขอปิด</button>
                    : item.status === 'inactive' && item.canEnable && data.can.enable ? <button type="button" className="btn" disabled={busy || item.suspended} onClick={() => askEnable(item)} data-testid="approver-enable"><Icon name="power" size={16} />ขอเปิดคืน</button>
                    : item.status === 'inactive' && !item.canEnable ? <span className="meta">เปิดได้โดยทีมปฏิบัติการ</span>
                    : null}
                </div></td>
              </tr>
            })}</tbody>
          </table></div>}
        {data.scriptOnlyApprovers > 0 && <p className="hint">มีผู้อนุมัติที่ตั้งด้วยสคริปต์ของทีมปฏิบัติการอีก {data.scriptOnlyApprovers} บัญชี (จัดการนอกคอนโซล)</p>}
      </section>
    </>}
    <ConfirmDialog state={confirm} onClose={() => setConfirm(undefined)} />
  </>
}
