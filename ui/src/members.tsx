import { useEffect, useRef, useState } from 'react'
import { ApiError, Chip, EmptyState, Icon, Skeleton, api } from './common.tsx'

// RBAC-204 แท็บ "ผู้ใช้ในบริษัท" อ่านอย่างเดียวจาก Core (owner และ staff) ไม่มีปุ่มแก้ไขใด ๆ
// การแก้สิทธิ์ทำที่หน้าสิทธิ์ของบริษัทโดย Super User ของบริษัทเอง

type Role = { roleId: string, name: string, system: boolean }
type Member = { userId: string, displayName: string, status: 'active' | 'disabled' | 'unknown', isSuperUser: boolean, roles: Role[], legacyAdmin?: boolean }
type Page = { rbacMode: 'rbac' | 'legacy' | 'unknown', items: Member[], nextCursor: string | null }

const statusLabel: Record<Member['status'], { label: string, tone: 'allowed' | 'denied' | 'pending' }> = {
  active: { label: 'ใช้งาน', tone: 'allowed' },
  disabled: { label: 'ปิดใช้งาน', tone: 'denied' },
  unknown: { label: 'ไม่ทราบ', tone: 'pending' },
}

function Roles({ member, mode }: { member: Member, mode: Page['rbacMode'] }) {
  if (mode === 'legacy') return member.legacyAdmin ? <Chip tone="pending">ผู้ดูแลแบบเดิม</Chip> : <span className="meta">สิทธิ์แบบเดิม</span>
  if (!member.roles.length) return <span className="meta">ไม่มีบทบาท</span>
  return <span className="role-list">{member.roles.map((role) => <span key={role.roleId} className={role.system ? 'role-tag system' : 'role-tag'}>{role.name}</span>)}</span>
}

export function TenantMembers({ tenantId, companyName, onSessionEnd }: { tenantId: string, companyName: string, onSessionEnd: () => void }) {
  const [page, setPage] = useState<Page>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const current = useRef(tenantId)

  async function load(cursor?: string) {
    const target = tenantId
    setLoading(true)
    setError('')
    try {
      const next = await api<Page>(`/provision/tenants/${target}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
      // ทิ้งผลที่กลับมาช้าของบริษัทก่อนหน้า
      if (current.current !== target) return
      setPage((before) => cursor && before ? { ...next, items: [...before.items, ...next.items] } : next)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onSessionEnd()
      if (current.current === target) setError(err instanceof Error ? err.message : 'โหลดรายชื่อผู้ใช้ไม่สำเร็จ')
    } finally {
      if (current.current === target) setLoading(false)
    }
  }

  useEffect(() => {
    current.current = tenantId
    setPage(undefined)
    void load()
  }, [tenantId])

  const superCount = page?.items.filter((member) => member.isSuperUser).length ?? 0
  return <section className="members" aria-label={`ผู้ใช้ในบริษัท ${companyName}`}>
    <div className="callout"><Icon name="info" />
      <span>ดูอย่างเดียว · แก้ไขสิทธิ์ได้ที่หน้าสิทธิ์ของบริษัทโดย Super User ของบริษัท ข้อมูลนี้ไม่มีชื่อผู้ใช้สำหรับเข้าระบบ อีเมล หรือเบอร์โทร</span></div>
    {error && <div className="alert error" role="alert"><Icon name="alert" /><span>{error}</span></div>}
    {!page && !error && <Skeleton rows={4} />}
    {page && <>
      <p className="list-meta" aria-live="polite">
        {page.items.length} คน{page.nextCursor ? ' (ยังมีต่อ)' : ''}
        {page.rbacMode === 'rbac' ? ` · Super User ${superCount} คน` : page.rbacMode === 'legacy' ? ' · โหมด legacy (ยังไม่มีบทบาท)' : ''}
      </p>
      {page.rbacMode === 'legacy' && <p className="hint">บริษัทยังอยู่ในโหมด legacy ผู้ใช้ใช้สิทธิ์รายเมนูแบบเดิม จึงแสดงเพียงว่าใครเป็นผู้ดูแลแบบเดิม (แก้ไขข้อมูลบริษัทได้)</p>}
      {page.items.length === 0 ? <EmptyState icon="users" title="ยังไม่มีผู้ใช้ในบริษัทนี้" /> : <>
        <table className="member-table">
          <thead><tr><th scope="col">ผู้ใช้</th><th scope="col">สถานะ</th><th scope="col">Super User</th><th scope="col">{page.rbacMode === 'legacy' ? 'สิทธิ์' : 'บทบาท'}</th></tr></thead>
          <tbody>{page.items.map((member) => <tr key={member.userId}>
            <td><strong>{member.displayName || 'ไม่มีชื่อที่แสดง'}</strong><span className="code block">{member.userId}</span></td>
            <td><Chip tone={statusLabel[member.status].tone}>{statusLabel[member.status].label}</Chip></td>
            <td>{member.isSuperUser ? <Chip tone="allowed">Super User</Chip> : <span className="meta">—</span>}</td>
            <td><Roles member={member} mode={page.rbacMode} /></td>
          </tr>)}</tbody>
        </table>
        <ul className="member-cards">{page.items.map((member) => <li key={member.userId}>
          <div className="member-card-head">
            <span className="avatar" aria-hidden="true"><Icon name="user" size={16} /></span>
            <div className="row-main"><strong>{member.displayName || 'ไม่มีชื่อที่แสดง'}</strong><span className="code">{member.userId}</span></div>
          </div>
          <div className="member-card-tags">
            <Chip tone={statusLabel[member.status].tone}>{statusLabel[member.status].label}</Chip>
            {member.isSuperUser && <Chip tone="allowed">Super User</Chip>}
            <Roles member={member} mode={page.rbacMode} />
          </div>
        </li>)}</ul>
      </>}
      {page.nextCursor && <button className="btn block" disabled={loading} onClick={() => void load(page.nextCursor!)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button>}
    </>}
  </section>
}
