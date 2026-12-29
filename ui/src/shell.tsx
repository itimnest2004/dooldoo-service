// เปลือกคอนโซล: แถบเมนูซ้ายจัดกลุ่ม บัญชีอยู่ล่างสุด · สี ฟอนต์ ขนาด ชุดเดียวกับ Dooldoo หลัก (Clean Console) · จอไม่เกิน 900px ใช้ลิ้นชักเมนู
import { useRef, useState, type ReactNode } from 'react'
import type { Staff } from '../../src/auth.ts'
import { Brand, BrandLockup, Icon, type icons } from './common.tsx'

export type NavItem = { id: string, label: string, icon: keyof typeof icons, count?: number }
export type NavGroup = { label: string, items: NavItem[] }
type SidebarProps = { groups: NavGroup[], page: string, staff: Staff, onPassword: () => void, onLogout: () => void }

const BrandLink = () => <a className="sidebar-brand" href="#/overview" aria-label="Dooldoo Service หน้าภาพรวม"><BrandLockup height={26} /></a>

function SideContent({ groups, page, staff, onPassword, onLogout, onSelect }: SidebarProps & { onSelect?: (after?: () => void) => void }) {
  return <>
    <nav aria-label="เมนูหลัก" className="side-nav">{groups.map((group) => <div key={group.label}>
      <h2 className="side-label">{group.label}</h2>
      <ul>{group.items.map((item) => <li key={item.id}>
        <a href={`#/${item.id}`} className="side-item" aria-current={page === item.id ? 'page' : undefined} onClick={onSelect && (() => onSelect(() => document.getElementById('content')?.focus()))}>
          <Icon name={item.icon} /><span>{item.label}</span>
          {!!item.count && <span className="side-count" aria-label={`${item.count} รายการ`}>{item.count}</span>}
        </a></li>)}</ul>
    </div>)}</nav>
    <div className="side-account">
      <span className="avatar" aria-hidden="true">{staff.display_name.trim().slice(0, 1) || '?'}</span>
      <span className="side-who"><strong>{staff.display_name}</strong><small>{staff.role === 'owner' ? 'เจ้าของ' : 'เจ้าหน้าที่'}{staff.permissions?.length ? ` · ${staff.permissions.length} สิทธิ์เพิ่ม` : ''}</small></span>
      <div className="side-account-actions">
        <button type="button" className="side-item" onClick={() => onSelect ? onSelect(onPassword) : onPassword()}><Icon name="key" /><span>เปลี่ยนรหัสผ่าน</span></button>
        <button type="button" className="side-item" onClick={() => onSelect ? onSelect(onLogout) : onLogout()}><Icon name="logout" /><span>ออกจากระบบ</span></button>
      </div>
    </div>
  </>
}

export function Sidebar(props: SidebarProps) {
  const [drawer, setDrawer] = useState(false)
  const opener = useRef<HTMLButtonElement>(null)
  // คืนโฟกัสที่ปุ่มเมนูก่อน แล้วค่อยทำงานต่อ (หน้าต่างที่เปิดถัดไปจะคืนโฟกัสมาถูกที่)
  const dismiss = (after?: () => void) => { setDrawer(false); requestAnimationFrame(() => { opener.current?.focus(); after?.() }) }
  return <>
    <aside className="sidebar"><BrandLink /><SideContent {...props} /></aside>
    <header className="mobile-bar">
      <button type="button" ref={opener} className="bar-btn" aria-label="เปิดเมนูหลัก" aria-expanded={drawer} onClick={() => setDrawer(true)}><Icon name="menu" size={20} /></button>
      <BrandLink />
    </header>
    {drawer && <dialog className="drawer" aria-label="เมนูหลัก" ref={(element) => { if (element && !element.open) element.showModal() }}
      onCancel={(event) => { event.preventDefault(); dismiss() }} onClick={(event) => { if (event.target === event.currentTarget) dismiss() }}>
      <div className="drawer-body">
        <div className="drawer-head"><strong>เมนู</strong><button type="button" className="bar-btn" aria-label="ปิดเมนู" onClick={() => dismiss()}><Icon name="x" /></button></div>
        <SideContent {...props} onSelect={dismiss} />
      </div>
    </dialog>}
  </>
}

// หน้าเข้าสู่ระบบสองคอลัมน์แบบเดียวกับ Dooldoo หลัก (แผงแบรนด์แสดงตั้งแต่จอ 1024px)
export function Gate({ children }: { children: ReactNode }) {
  return <div className="gate">
    <aside className="gate-brand">
      <BrandLockup height={44} />
      <div>
        <p className="gate-title">คอนโซลดูแลลูกค้า Dooldoo</p>
        <p>สร้างบริษัท ดูแลผู้ใช้ แพ็กเกจ และช่วยเหลือลูกค้าได้จากที่เดียว</p>
        <ul>
          <li><strong>งานสำคัญใช้สองคน</strong><span>ผู้ขอและผู้อนุมัติต้องเป็นคนละคนเสมอ</span></li>
          <li><strong>แยกฐานข้อมูลรายบริษัท</strong><span>แต่ละบริษัทมีฐานข้อมูลของตัวเอง ไม่ปนกัน</span></li>
          <li><strong>ตรวจย้อนหลังได้</strong><span>ทุกการเปลี่ยนแปลงมีบันทึกว่าใครทำ เมื่อไร เพราะอะไร</span></li>
        </ul>
      </div>
      <span aria-hidden="true" />
    </aside>
    <main className="gate-main"><Brand /><section className="gate-card">{children}</section></main>
  </div>
}
