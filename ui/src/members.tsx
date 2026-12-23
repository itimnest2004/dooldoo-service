import { useEffect, useRef, useState } from 'react'
import { ApiError, Chip, EmptyState, Icon, Skeleton, api } from './common.tsx'

// RBAC-204 แท็บ "ผู้ใช้ในบริษัท" อ่านอย่างเดียวจาก Core (owner และ staff) ไม่มีปุ่มแก้ไขใด ๆ
// การแก้สิทธิ์ทำที่หน้าสิทธิ์ของบริษัทโดย Super User ของบริษัทเอง

type Role = { roleId: string, name: string, system: boolean }
export type Member = {
  userId: string, displayName: string, status: 'active' | 'disabled' | 'suspended' | 'removed' | 'unknown', isSuperUser: boolean, roles: Role[], legacyAdmin?: boolean,
}
type Page = { rbacMode: 'rbac' | 'legacy' | 'unknown', items: Member[], nextCursor: string | null }

const statusLabel: Record<Member['status'], { label: string, tone: 'allowed' | 'denied' | 'pending' | 'bad' }> = {
  active: { label: 'ใช้งาน', tone: 'allowed' },
  disabled: { label: 'ปิดใช้งาน', tone: 'denied' },
  suspended: { label: 'ถูกระงับ', tone: 'bad' },
  removed: { label: 'ถอนออกแล้ว', tone: 'denied' },
  unknown: { label: 'ไม่ทราบ', tone: 'pending' },
}

export const shortId = (id: string) => id.slice(0, 8)
export const memberName = (member: Pick<Member, 'displayName'>) => member.displayName || 'ไม่มีชื่อที่แสดง'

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
        {page.rbacMode === 'rbac' ? ` · Super User ${superCount} คน` : page.rbacMode === 'legacy' ? ' · ระบบสิทธิ์แบบเดิม (ยังไม่มีบทบาท)' : ''}
      </p>
      {page.rbacMode === 'legacy' && <p className="hint">บริษัทยังใช้ระบบสิทธิ์แบบเดิม ผู้ใช้ใช้สิทธิ์รายเมนูแบบเดิม จึงแสดงเพียงว่าใครเป็นผู้ดูแลแบบเดิม (แก้ไขข้อมูลบริษัทได้)</p>}
      {page.items.length === 0 ? <EmptyState icon="users" title="ยังไม่มีผู้ใช้ในบริษัทนี้" /> : <>
        <table className="member-table">
          <thead><tr><th scope="col">ผู้ใช้</th><th scope="col">สถานะ</th><th scope="col">Super User</th><th scope="col">{page.rbacMode === 'legacy' ? 'สิทธิ์' : 'บทบาท'}</th></tr></thead>
          <tbody>{page.items.map((member) => <tr key={member.userId}>
            <td><strong>{member.displayName || 'ไม่มีชื่อที่แสดง'}</strong><span className="code block" title="รหัสบัญชี 8 ตัวแรก">#{shortId(member.userId)}</span></td>
            <td><Chip tone={statusLabel[member.status].tone}>{statusLabel[member.status].label}</Chip></td>
            <td>{member.isSuperUser ? <Chip tone="allowed">Super User</Chip> : <span className="meta">—</span>}</td>
            <td><Roles member={member} mode={page.rbacMode} /></td>
          </tr>)}</tbody>
        </table>
        <ul className="member-cards">{page.items.map((member) => <li key={member.userId}>
          <div className="member-card-head">
            <span className="avatar" aria-hidden="true"><Icon name="user" size={16} /></span>
            <div className="row-main"><strong>{member.displayName || 'ไม่มีชื่อที่แสดง'}</strong><span className="code" title="รหัสบัญชี 8 ตัวแรก">#{shortId(member.userId)}</span></div>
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

// ---------- RBAC-404 เลือก Super User จากสมาชิกของบริษัท (ไม่ต้องพิมพ์ UUID) ----------
// เกณฑ์ตรงกับ targetProblem ใน src/provisioning.ts (backend ตรวจซ้ำ และ Core ตรวจอีกครั้งตอนยืนยันจริง)
export type PickOperation = 'assign_super_user' | 'revoke_super_user'
export function pickProblem(member: Pick<Member, 'status' | 'isSuperUser'>, operation: PickOperation, mode: Page['rbacMode'], current?: string, userId?: string) {
  if (current && userId === current) return 'เป้าหมายเดิมของร่างนี้'
  if (operation === 'assign_super_user') {
    if (member.status !== 'active') return `${statusLabel[member.status].label} · แต่งตั้งไม่ได้`
    if (mode === 'rbac' && member.isSuperUser) return 'เป็น Super User อยู่แล้ว'
    return undefined
  }
  if (mode !== 'rbac') return 'บริษัทยังใช้ระบบสิทธิ์แบบเดิม ถอนไม่ได้'
  return member.isSuperUser ? undefined : 'ไม่ได้เป็น Super User'
}

export function MemberPicker({ tenantId, companyName, operation, current, value, onChange, onSessionEnd }: {
  tenantId: string, companyName: string, operation: PickOperation, current?: string,
  value: Member | undefined, onChange: (member: Member | undefined) => void, onSessionEnd: () => void,
}) {
  const [page, setPage] = useState<Page>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [query, setQuery] = useState('')
  const active = useRef(tenantId)

  async function load(cursor?: string) {
    const target = tenantId
    setLoading(true)
    setError('')
    try {
      const next = await api<Page>(`/provision/tenants/${target}/members${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''}`)
      if (active.current !== target) return
      setPage((before) => cursor && before ? { ...next, items: [...before.items, ...next.items] } : next)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onSessionEnd()
      if (active.current === target) setError(err instanceof Error ? err.message : 'โหลดรายชื่อผู้ใช้ไม่สำเร็จ')
    } finally {
      if (active.current === target) setLoading(false)
    }
  }

  useEffect(() => {
    // เปลี่ยนบริษัท = ล้างรายชื่อและการเลือกเดิมทันที กันส่งผู้ใช้ของบริษัทก่อนหน้า
    active.current = tenantId
    setPage(undefined)
    setQuery('')
    onChange(undefined)
    void load()
  }, [tenantId])

  // ผู้ที่เลือกไว้ต้องยังอยู่ในรายชื่อล่าสุดและยังเข้าเกณฑ์ ไม่เช่นนั้นล้างการเลือก (เช่น โหลดใหม่แล้วถูกระงับ)
  useEffect(() => {
    if (!value || !page) return
    const fresh = page.items.find((item) => item.userId === value.userId)
    if (!fresh || pickProblem(fresh, operation, page.rbacMode, current, fresh.userId)) onChange(undefined)
    else if (fresh !== value) onChange(fresh)
  }, [page])

  const names = new Map<string, number>()
  for (const item of page?.items ?? []) names.set(item.displayName, (names.get(item.displayName) ?? 0) + 1)
  const text = query.trim().toLowerCase()
  const problemOf = (item: Member) => pickProblem(item, operation, page!.rbacMode, current, item.userId)
  // UI-RBAC #24 คนที่เลือกได้ขึ้นก่อนคนที่ถูกล็อก (คงลำดับเดิมภายในกลุ่ม)
  const shown = (page?.items ?? []).filter((item) => !text || item.displayName.toLowerCase().includes(text) || item.userId.startsWith(text))
    .map((item, index) => ({ item, index, locked: problemOf(item) ? 1 : 0 }))
    .sort((a, b) => a.locked - b.locked || a.index - b.index).map(({ item }) => item)
  const eligible = (page?.items ?? []).filter((item) => !problemOf(item)).length
  const group = `pick-${tenantId}`

  return <fieldset className="picker" aria-busy={loading}>
    <legend>{operation === 'assign_super_user' ? 'เลือกสมาชิกที่จะแต่งตั้ง' : 'เลือก Super User ที่จะถอน'} <span className="req">(จำเป็น)</span></legend>
    <p className="hint">รายชื่อจาก Core ของ <b>{companyName}</b> เท่านั้น แยกคนชื่อซ้ำด้วยรหัสบัญชี 8 ตัวแรก</p>
    <div className="search"><Icon name="search" size={17} />
      <input type="search" aria-label="ค้นหาผู้ใช้ในบริษัท" placeholder="ค้นหาชื่อหรือรหัสบัญชี" value={query} onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => { if (e.key === 'Enter') e.preventDefault() }} /></div>
    {error && <div className="alert error" role="alert"><Icon name="alert" /><span>{error}</span>
      <button type="button" className="btn" onClick={() => void load()}>ลองใหม่</button></div>}
    {!page && !error && <Skeleton rows={3} />}
    {page && <>
      <p className="list-meta" aria-live="polite">{shown.length} จาก {page.items.length} คน{page.nextCursor ? ' (ยังมีต่อ · ค้นเฉพาะรายชื่อที่โหลดแล้ว)' : ''} · เลือกได้ {eligible} คน</p>
      {page.items.length === 0 ? <EmptyState icon="users" title="ยังไม่มีผู้ใช้ในบริษัทนี้" hint="บริษัทต้องมีสมาชิกก่อนจึงแต่งตั้ง Super User ได้" />
        // UI-RBAC #19 Core ยังไม่รองรับคำค้นรายชื่อสมาชิก (รับเฉพาะ cursor/limit) จึงค้นในรายชื่อที่โหลดแล้ว และมีปุ่มโหลดรายชื่อเพิ่มตรงจุดที่ค้นไม่พบ
        : shown.length === 0 ? <div className="empty-more">
          <EmptyState icon="search" title="ไม่พบผู้ใช้ที่ตรงกับคำค้น" hint={page.nextCursor ? 'ค้นได้เฉพาะรายชื่อที่โหลดแล้ว ยังมีรายชื่อที่ยังไม่โหลด' : 'ลองค้นด้วยชื่ออื่นหรือรหัสบัญชี'} />
          {page.nextCursor && <button type="button" className="btn" disabled={loading} onClick={() => void load(page.nextCursor!)}>{loading ? 'กำลังโหลด…' : 'โหลดรายชื่อเพิ่ม'}</button>}
        </div>
          : <ul className="pick-list">{shown.map((member) => {
            const problem = pickProblem(member, operation, page.rbacMode, current, member.userId)
            const twin = (names.get(member.displayName) ?? 0) > 1
            const id = `${group}-${member.userId}`
            return <li key={member.userId}>
              <label htmlFor={id} className="pick-row" data-disabled={problem ? 'true' : undefined}>
                <input id={id} type="radio" name={group} value={member.userId} disabled={!!problem}
                  checked={value?.userId === member.userId} onChange={() => onChange(member)} />
                <span className="pick-main">
                  <strong>{memberName(member)}</strong>
                  <span className="code">#{shortId(member.userId)}</span>
                  <span className="pick-tags">
                    <Chip tone={statusLabel[member.status].tone}>{statusLabel[member.status].label}</Chip>
                    {member.isSuperUser && <Chip tone="allowed">Super User</Chip>}
                    {twin && <Chip tone="pending">ชื่อซ้ำ · ดูรหัส</Chip>}
                  </span>
                  {problem && <span className="hint">{problem}</span>}
                </span>
              </label>
            </li>
          })}</ul>}
      {page.nextCursor && shown.length > 0 && <button type="button" className="btn block" disabled={loading} onClick={() => void load(page.nextCursor!)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button>}
    </>}
    {value && <div className="picked" role="status" data-user-id={value.userId}>
      <span>ผู้ที่เลือก: <b>{memberName(value)}</b> <span className="code">#{shortId(value.userId)}</span> · บริษัท {companyName}</span>
    </div>}
  </fieldset>
}
