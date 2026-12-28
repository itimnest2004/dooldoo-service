import { useState } from 'react'
import { Icon, useRestoreFocus } from './common.tsx'
import { formatDate } from './admin.tsx'

// SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ใช้ครั้งเดียว: แสดงเฉพาะในหน้าต่างนี้ ระบบไม่เก็บลิงก์ ปิดแล้วดูอีกไม่ได้ (หายต้องออกลิงก์ใหม่)
// ไม่ส่งอีเมล เจ้าหน้าที่ส่งให้ผู้ใช้เองหลังยืนยันตัวตน · ปิดก่อนคัดลอกต้องยืนยันอีกครั้ง
export type ResetLink = { link: string, expiresAt: string | null, requestId: string | null, replacedLiveLink?: boolean }

export function ResetLinkOnce({ issued, who, onClose }: { issued: ResetLink, who: string, onClose: () => void }) {
  const [copied, setCopied] = useState(false)
  const [leaving, setLeaving] = useState(false)
  useRestoreFocus()
  const close = () => { if (copied || leaving) onClose(); else setLeaving(true) }
  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => { event.preventDefault(); close() }}
    aria-labelledby="reset-once-title" className="invite-once" data-testid="reset-link-dialog">
    <div className="dialog-head">
      <span className="dialog-icon"><Icon name="check" size={20} /></span>
      <div><h2 id="reset-once-title">ลิงก์ตั้งรหัสผ่านใหม่</h2><p className="dialog-context"><b>{who}</b></p></div>
    </div>
    <div className="callout warn"><Icon name="alert" /><span><b>แสดงครั้งเดียวเท่านั้น</b> ระบบไม่เก็บลิงก์นี้ ปิดหน้าต่างแล้วดูอีกไม่ได้ ถ้าลิงก์หายให้ออกลิงก์ใหม่ (ลิงก์เดิมจะใช้ไม่ได้ทันที)</span></div>
    <label><span>ลิงก์ตั้งรหัสผ่าน</span>
      <textarea readOnly rows={3} value={issued.link} onFocus={(e) => e.currentTarget.select()} className="code invite-link" aria-describedby="reset-once-hint" data-testid="reset-link" /></label>
    <dl className="confirm-facts">
      <div><dt>ลิงก์หมดอายุ</dt><dd>{issued.expiresAt ? formatDate(issued.expiresAt, true) : '—'} (ใช้ได้ครั้งเดียว ภายใน 24 ชั่วโมง)</dd></div>
      {issued.replacedLiveLink && <div><dt>ลิงก์ก่อนหน้า</dt><dd>ใช้ไม่ได้แล้ว</dd></div>}
      {issued.requestId && <div><dt>เลขอ้างอิง</dt><dd className="code">{issued.requestId}</dd></div>}
    </dl>
    <p id="reset-once-hint" className="hint">ส่งลิงก์ให้เจ้าของบัญชีเองทางช่องทางที่ยืนยันตัวตนแล้ว ผู้ใช้เปิดลิงก์แล้วตั้งรหัสผ่านใหม่ เมื่อตั้งเสร็จ ทุกอุปกรณ์ที่เข้าระบบอยู่จะถูกออกจากระบบ และล้างการล็อกจากรหัสผิด</p>
    {leaving && <div className="callout warn" role="alert"><Icon name="alert" /><span><strong>ปิดหน้าต่างโดยยังไม่ได้คัดลอกลิงก์?</strong> ปิดแล้วดูลิงก์นี้อีกไม่ได้ กด "ปิดหน้าต่าง" อีกครั้งเพื่อยืนยัน</span></div>}
    <div className="actions end">
      <button type="button" className="btn" onClick={() => {
        void navigator.clipboard?.writeText(issued.link).then(() => setCopied(true)).catch(() => undefined)
      }}><Icon name={copied ? 'check' : 'copy'} size={16} />{copied ? 'คัดลอกแล้ว' : 'คัดลอกลิงก์'}</button>
      <button type="button" className="btn primary" onClick={close} data-testid="reset-link-close">{copied ? 'คัดลอกแล้ว ปิดหน้าต่าง' : 'ปิดหน้าต่าง'}</button>
    </div>
  </dialog>
}
