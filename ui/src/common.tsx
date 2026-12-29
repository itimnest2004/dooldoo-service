import { useEffect, useRef, useState, type CSSProperties, type FormEvent, type ReactNode } from 'react'
import markUrl from './assets/dooldoo-mark.png'
import wordmarkUrl from './assets/dooldoo-wordmark.png'

export class ApiError extends Error {
  readonly status: number
  // FIX6-1224-B (R6-02) รหัสผิดพลาดจาก server (ถ้ามี) เช่น CSRF_INVALID, CORE_SESSION, TICKET_CLOSED
  readonly code?: string

  constructor(message: string, status: number, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export async function api<T>(path: string, body?: Record<string, unknown>, csrf?: string): Promise<T> {
  const res = await fetch('/api' + path, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Request': '1', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: JSON.stringify(body),
  })
  const result = await res.json()
  if (!res.ok) throw new ApiError(result.error, res.status, typeof result.code === 'string' ? result.code : undefined)
  return result
}

// SVC-P2 ส่งออกไฟล์ (CSV): POST แบบเดียวกับ api() แล้วบันทึกไฟล์ผ่านลิงก์ชั่วคราว (blob) · ผิดพลาด = ApiError ข้อความไทยจาก server
export async function downloadFile(path: string, body: Record<string, unknown>, csrf: string, fallbackName: string) {
  const res = await fetch('/api' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Request': '1', 'X-CSRF-Token': csrf },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const result = await res.json().catch(() => ({})) as { error?: string, code?: string }
    throw new ApiError(result.error ?? 'ส่งออกไม่สำเร็จ กรุณาลองใหม่', res.status, typeof result.code === 'string' ? result.code : undefined)
  }
  const blob = await res.blob()
  const name = /filename="([\w.-]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? fallbackName
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { rows: Number(res.headers.get('x-export-rows') ?? 0) }
}

export const formValues = (event: FormEvent<HTMLFormElement>) => {
  event.preventDefault()
  return Object.fromEntries(new FormData(event.currentTarget))
}

export const icons = {
  building: <><path d="M4 21V5.5A1.5 1.5 0 0 1 5.5 4h8A1.5 1.5 0 0 1 15 5.5V21" /><path d="M15 10h3.5A1.5 1.5 0 0 1 20 11.5V21" /><path d="M2.5 21h19M8 8h3M8 12h3M8 16h3" /></>,
  inbox: <><path d="M3 13.5 5.6 5.7A2 2 0 0 1 7.5 4.3h9a2 2 0 0 1 1.9 1.4L21 13.5" /><path d="M3 13.5V18a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-4.5h-5.2a1 1 0 0 0-.9.6 3.2 3.2 0 0 1-5.8 0 1 1 0 0 0-.9-.6Z" /></>,
  users: <><circle cx="9" cy="8" r="3.5" /><path d="M2.5 20a6.5 6.5 0 0 1 13 0" /><path d="M16 4.7a3.5 3.5 0 0 1 0 6.6M18 14.2a6.5 6.5 0 0 1 3.5 5.8" /></>,
  search: <><circle cx="11" cy="11" r="6.5" /><path d="m20 20-4.2-4.2" /></>,
  download: <><path d="M12 4v11" /><path d="m7 10.5 5 5 5-5" /><path d="M4.5 20h15" /></>,
  history: <><path d="M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5" /><path d="M3.5 3.8v4.7H8.2M12 7.5V12l3 2" /></>,
  check: <path d="m4.5 12.5 5 5 10-11" />,
  x: <path d="m6 6 12 12M18 6 6 18" />,
  alert: <><path d="M12 3.5 2.8 19.5h18.4L12 3.5Z" /><path d="M12 10v4.5M12 17.3v.2" /></>,
  logout: <><path d="M14.5 4H6.5A1.5 1.5 0 0 0 5 5.5v13A1.5 1.5 0 0 0 6.5 20h8" /><path d="M10 12h10.5m-3.5-3.5 3.5 3.5-3.5 3.5" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  info: <><circle cx="12" cy="12" r="9" /><path d="M12 11v5.5M12 7.7v.2" /></>,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4.5 20.5a7.5 7.5 0 0 1 15 0" /></>,
  shield: <><path d="M12 3 4.5 6v5.5c0 4.6 3.1 8.2 7.5 9.5 4.4-1.3 7.5-4.9 7.5-9.5V6L12 3Z" /><path d="m8.8 12 2.4 2.4 4.2-4.8" /></>,
  send: <path d="M21 3 10.5 13.5M21 3l-6.5 18-4-7.5L3 9.5 21 3Z" />,
  copy: <><rect x="8.5" y="8.5" width="11" height="11" rx="2" /><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" /></>,
  refresh: <><path d="M20 12a8 8 0 1 1-2.6-5.9L20 8.5" /><path d="M20 3.8v4.7h-4.7" /></>,
  // CON-ADMIN
  home: <><path d="M3.5 11 12 4l8.5 7" /><path d="M5.5 9.5V20h13V9.5" /><path d="M10 20v-5.5h4V20" /></>,
  key: <><circle cx="8" cy="14" r="4" /><path d="m11 11 8.5-8.5M16.5 5.5l2 2M14.5 7.5l1.5 1.5" /></>,
  list: <path d="M8 6.5h12M8 12h12M8 17.5h12M4 6.5h.01M4 12h.01M4 17.5h.01" />,
  lifebuoy: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="12" r="3.8" /><path d="m5.6 5.6 3.7 3.7M14.7 14.7l3.7 3.7M18.4 5.6l-3.7 3.7M9.3 14.7l-3.7 3.7" /></>,
  // SVC-REDESIGN
  menu: <path d="M4 6.5h16M4 12h16M4 17.5h16" />,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  back: <path d="M19 12H5m5-5-5 5 5 5" />,
  ban: <><circle cx="12" cy="12" r="9" /><path d="m5.7 5.7 12.6 12.6" /></>,
  unlock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2" /><path d="M8 10.5V7a4 4 0 0 1 7.6-1.7" /></>,
  power: <><path d="M12 3v8" /><path d="M6.4 6.6a8 8 0 1 0 11.2 0" /></>,
  server: <><rect x="3.5" y="4" width="17" height="7" rx="1.5" /><rect x="3.5" y="13" width="17" height="7" rx="1.5" /><path d="M7.5 7.5h.01M7.5 16.5h.01" /></>,
  note: <><path d="M5 4.5h14v10l-5 5H5z" /><path d="M14 19.5v-5h5M8.5 9h7M8.5 12.5h4" /></>,
  chart: <path d="M4 20h16M7 16v-4M12 16V8M17 16v-7" />,
  play: <path d="M8 5.5v13l10-6.5-10-6.5Z" />,
  // HELP-CONTACT
  chat: <><path d="M4.5 5.5h15a1.5 1.5 0 0 1 1.5 1.5v9a1.5 1.5 0 0 1-1.5 1.5H10l-4.5 3.5V17.5h-1A1.5 1.5 0 0 1 3 16V7a1.5 1.5 0 0 1 1.5-1.5Z" /><path d="M7.5 10h9M7.5 13.5h6" /></>,
  phone: <path d="M6.6 3.5h2.6l1.4 4.2-2 1.4a11 11 0 0 0 6.3 6.3l1.4-2 4.2 1.4v2.6a2 2 0 0 1-2.2 2A16.5 16.5 0 0 1 4.6 5.7a2 2 0 0 1 2-2.2Z" />,
}

export function Icon({ name, size = 18 }: { name: keyof typeof icons, size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{icons[name]}</svg>
}

// โลโก้จริงของ Dooldoo (ยีราฟ) ชุดเดียวกับ Core ใช้เป็น mask สีตาม currentColor
function maskStyle(url: string, ratio: number, height: number): CSSProperties {
  return {
    display: 'inline-block', height, width: Math.round(height * ratio), flexShrink: 0, backgroundColor: 'currentColor',
    WebkitMaskImage: `url(${url})`, maskImage: `url(${url})`, WebkitMaskSize: 'contain', maskSize: 'contain',
    WebkitMaskRepeat: 'no-repeat', maskRepeat: 'no-repeat', WebkitMaskPosition: 'center', maskPosition: 'center',
  }
}

export function BrandMark({ size = 32 }: { size?: number }) {
  return <span className="brand-mark" aria-hidden="true" style={{ width: size, height: size, borderRadius: Math.round(size * 0.24) }}>
    <span style={maskStyle(markUrl, 1, Math.round(size * 0.78))} />
  </span>
}

export function BrandWordmark({ height = 24 }: { height?: number }) {
  return <span className="brand-wordmark" role="img" aria-label="DoolDoo" style={maskStyle(wordmarkUrl, 800 / 222, height)} />
}

/** โลโก้รวม DoolDoo Service (ชิ้นเดียว ใช้ทั้งหน้าเข้าสู่ระบบและแถบข้าง) */
export function BrandLockup({ height = 26 }: { height?: number }) {
  return <span className="brand-lockup"><BrandWordmark height={height} /><span className="brand-word">Service</span></span>
}

export function Brand() {
  return <div className="brand"><BrandLockup height={30} /></div>
}

export function Chip({ tone, children }: { tone: 'allowed' | 'pending' | 'denied' | 'bad', children: ReactNode }) {
  return <span className={`chip ${tone}`}><span className="chip-dot" aria-hidden="true" />{children}</span>
}

export function EmptyState({ icon, title, hint }: { icon: keyof typeof icons, title: string, hint?: string }) {
  return <div className="empty"><span className="empty-icon"><Icon name={icon} size={26} /></span><strong>{title}</strong>{hint && <p>{hint}</p>}</div>
}

export function Skeleton({ rows = 4 }: { rows?: number }) {
  return <div className="skeleton" role="status" aria-label="กำลังโหลด">{Array.from({ length: rows }, (_, i) => <span key={i} />)}</div>
}

export function Alert({ tone, children, onClose }: { tone: 'error' | 'success', children: ReactNode, onClose?: () => void }) {
  return <div className={`alert ${tone}`} role={tone === 'error' ? 'alert' : 'status'}>
    <Icon name={tone === 'error' ? 'alert' : 'check'} /><span>{children}</span>
    {onClose && <button type="button" className="icon-btn" aria-label="ปิดข้อความ" onClick={onClose}><Icon name="x" size={16} /></button>}
  </div>
}


// CON-UIFIX กล่องยืนยันการกระทำอันตราย ใช้ <dialog> และคลาสเดิมของคอนโซล (dialog-head/dialog-icon/actions end)
// Esc หรือ ยกเลิก = ไม่ทำ · ปิดแล้วคืนโฟกัสให้ปุ่มที่เปิดกล่อง
// SVC-REDESIGN reasonLabel = ต้องกรอกเหตุผล (1–500 ตัวอักษร) ก่อนยืนยัน ค่าส่งให้ onConfirm(reason) · details = ข้อเท็จจริงที่ควรตรวจก่อนกด
export type ConfirmState = {
  title: string, description?: ReactNode, confirmLabel: string, tone?: 'danger' | 'primary', onConfirm: (reason?: string) => void,
  reasonLabel?: string, reasonHint?: string, details?: { label: string, value: ReactNode }[],
}

// UIFIX2 S-M5 กล่องที่ mount ตอนเปิด/unmount ตอนปิด: จำปุ่มที่โฟกัสอยู่ตอนเปิด แล้วคืนโฟกัสเมื่อปิด
// จับตอน render ครั้งแรก (ก่อน showModal ใน ref ย้ายโฟกัสเข้ากล่อง) ไม่ใช่ใน useEffect
export function useRestoreFocus() {
  const [opener] = useState(() => document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null)
  useEffect(() => () => { if (opener?.isConnected) requestAnimationFrame(() => { if (opener.isConnected) opener.focus() }) }, [opener])
}

export function ConfirmDialog({ state, onClose }: { state: ConfirmState | undefined, onClose: () => void }) {
  const opener = useRef<HTMLElement | null>(null)
  const [reason, setReason] = useState('')
  if (state && !opener.current && document.activeElement instanceof HTMLElement) opener.current = document.activeElement
  if (!state) { opener.current = null; return null }
  const needsReason = !!state.reasonLabel
  const ready = !needsReason || reason.trim().length > 0
  const close = (confirmed: boolean) => {
    const back = opener.current
    const text = reason.trim()
    opener.current = null
    setReason('')
    onClose()
    if (confirmed) state.onConfirm(needsReason ? text : undefined)
    else if (back?.isConnected) requestAnimationFrame(() => back.focus())
  }
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} aria-labelledby="confirm-dialog-title" data-testid="confirm-dialog"
    onCancel={(event) => { event.preventDefault(); close(false) }}>
    <form className="stack" onSubmit={(event) => { event.preventDefault(); if (ready) close(true) }}>
      <div className="dialog-head">
        <span className={state.tone === 'primary' ? 'dialog-icon' : 'dialog-icon danger'}><Icon name="alert" size={20} /></span>
        <div><h2 id="confirm-dialog-title">{state.title}</h2>{state.description && <p className="dialog-context">{state.description}</p>}</div>
      </div>
      {state.details && <dl className="confirm-facts">{state.details.map((item) => <div key={item.label}><dt>{item.label}</dt><dd>{item.value}</dd></div>)}</dl>}
      {needsReason && <label><span>{state.reasonLabel} <span className="req">(จำเป็น)</span></span>
        <textarea name="reason" rows={3} maxLength={500} required autoFocus value={reason} onChange={(event) => setReason(event.target.value)} />
        <span className="hint split-hint"><span>{state.reasonHint ?? 'บันทึกไว้ในบันทึกตรวจสอบทั้งฝั่งคอนโซลและ Core'}</span><span>{reason.length}/500</span></span></label>}
      <div className="actions end">
        <button type="button" className="btn" autoFocus={!needsReason} onClick={() => close(false)}>ยกเลิก</button>
        <button type="submit" className={state.tone === 'primary' ? 'btn primary' : 'btn danger'} disabled={!ready}>{state.confirmLabel}</button>
      </div>
    </form>
  </dialog>
}
