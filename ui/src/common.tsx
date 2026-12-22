import type { FormEvent, ReactNode } from 'react'

export class ApiError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.status = status
  }
}

export async function api<T>(path: string, body?: Record<string, unknown>, csrf?: string): Promise<T> {
  const res = await fetch('/api' + path, body && {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Service-Request': '1', ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
    body: JSON.stringify(body),
  })
  const result = await res.json()
  if (!res.ok) throw new ApiError(result.error, res.status)
  return result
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
}

export function Icon({ name, size = 18 }: { name: keyof typeof icons, size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">{icons[name]}</svg>
}

export function BrandMark({ size = 32 }: { size?: number }) {
  return <svg className="brand-mark" width={size} height={size} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
    <rect width="32" height="32" rx="8" fill="#5647E5" />
    <path d="M10.5 8.5h6.2a7.5 7.5 0 0 1 0 15H10.5v-15Z" fill="none" stroke="#fff" strokeWidth="2.6" strokeLinejoin="round" />
    <circle cx="16.4" cy="16" r="2.1" fill="#fff" />
  </svg>
}

export function Brand() {
  return <div className="brand"><BrandMark /><span>Dooldoo <b>Service</b></span></div>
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

