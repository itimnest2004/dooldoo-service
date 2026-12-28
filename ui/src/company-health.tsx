import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, EmptyState, Icon, Skeleton, api, type icons } from './common.tsx'
import { formatDate } from './admin.tsx'
import type { ConsoleCtx } from './console.tsx'

// SVC-OPS-1229 แพ็ก 4 แท็บ "ความพร้อม/ตรวจข้อมูล" ในหน้าบริษัท (อ่านอย่างเดียว ผ่าน Core)
// แสดงเฉพาะชื่อข้อ ผล ยอดต่าง และจำนวนรายการที่ผิด ไม่มีเลขที่เอกสาร/ชื่อคู่ค้า ถ้าต้องไล่ต่อให้ขอเข้าช่วยเหลือ (ขั้นตอนเดิม)
// ไม่มีปุ่มแก้ข้อมูลของบริษัทในหน้านี้

type Status = 'pass' | 'warn' | 'fail' | 'skip' | 'timeout' | 'error'
type Item = { key: string, group: 'onboarding' | 'data' | 'close', label: string, status: Status, difference: string | null, count: number | null, value: number | null, severity: 'block' | 'warn' | null }
type Health = {
  profile: { companyName: string | null, taxIdMasked: string | null, province: string | null } | null
  ready: boolean, healthy: boolean, period: { code: string, startDate: string | null, endDate: string | null, locked: boolean } | null
  asOf: string | null, items: Item[], summary: Record<Status, number>, checkedAt: string | null, durationMs: number | null, canSupport: boolean
}

export const canCheckHealth = (staff: ConsoleCtx['staff']) => staff.role === 'owner' || staff.permissions?.includes('customer_admin') === true

const tone: Record<Status, string> = { pass: 'up', warn: 'warn', fail: 'down', skip: 'unknown', timeout: 'warn', error: 'unknown' }
const statusLabel: Record<Status, string> = { pass: 'ผ่าน', warn: 'ควรดูแล', fail: 'ไม่ผ่าน', skip: 'ไม่เกี่ยวข้อง', timeout: 'ตรวจไม่ทันเวลา', error: 'ตรวจไม่ได้' }
const itemIcons: Record<string, keyof typeof icons> = {
  periods: 'clock', chart: 'list', opening_clearing: 'chart', opening_locked: 'shield', active_users: 'users', super_user: 'user',
  trial_balance: 'chart', ar_tieout: 'inbox', ap_tieout: 'send', asset_accounts: 'building', close: 'check',
}
const baht = new Intl.NumberFormat('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
const number = new Intl.NumberFormat('th-TH')

// คำแนะนำสั้นเมื่อไม่ผ่าน (สิ่งที่ลูกค้าต้องทำเองในแอป หรือเหตุที่ต้องขอเข้าช่วยเหลือ)
function hint(item: Item): string | null {
  if (item.status === 'pass' || item.status === 'skip') return null
  if (item.status === 'timeout') return 'ข้อมูลมากจนตรวจไม่ทันในรอบนี้ ลองตรวจอีกครั้ง'
  if (item.status === 'error') return 'ตรวจข้อนี้ไม่ได้ในรอบนี้ ลองตรวจอีกครั้ง'
  switch (item.key) {
    case 'periods': return item.value === 0 ? 'ยังไม่มีงวดบัญชี ลูกค้าต้องตั้งงวดบัญชีก่อนบันทึกเอกสาร' : 'ไม่มีงวดบัญชีที่ครอบวันนี้ ลูกค้าต้องเพิ่มงวดถัดไป'
    case 'chart': return item.value === 0 ? 'ผังบัญชียังว่าง' : `ยังไม่ได้กำหนดบทบาทบัญชีหลัก ${number.format(item.count ?? 0)} รายการ (ลูกหนี้ เจ้าหนี้ กำไรสะสม บัญชีพักยอดยกมา)`
    case 'opening_clearing': return item.difference ? 'ยอดยกมายังกรอกไม่ครบ ยอดที่ค้างอยู่ในบัญชีพักต้องเป็นศูนย์ก่อนล็อกยอดยกมา' : 'ยังไม่ได้กำหนดบัญชีพักยอดยกมา'
    case 'opening_locked': return item.value === null ? 'ยังไม่ได้กำหนดวันตัดยอด' : `งวดก่อนวันตัดยอดยังไม่ล็อก ${number.format(item.count ?? 0)} งวด`
    case 'active_users': return 'ไม่มีผู้ใช้ที่ใช้งานอยู่ในบริษัทนี้'
    case 'super_user': return 'ไม่มี Super User ที่ใช้งานได้ ใช้ขั้นตอนเปลี่ยน Super User ในแท็บข้อมูลบริษัท'
    default: return item.group === 'onboarding' ? null : 'ต้องดูรายละเอียดในบริษัท ให้ขอเข้าช่วยเหลือ'
  }
}

function Facts({ item }: { item: Item }) {
  const facts: string[] = []
  if (item.difference && item.difference !== '0.00') facts.push(`ยอดต่าง ${baht.format(Number(item.difference))} บาท`)
  if (item.status !== 'pass' && item.status !== 'skip' && item.count) facts.push(`${number.format(item.count)} รายการ`)
  if (item.status === 'pass' && item.value !== null && (item.key === 'active_users' || item.key === 'super_user')) facts.push(`${number.format(item.value)} คน`)
  if (item.status === 'pass' && item.value !== null && item.key === 'chart') facts.push(`${number.format(item.value)} บัญชี`)
  if (item.status === 'pass' && item.value !== null && item.key === 'periods') facts.push(`${number.format(item.value)} งวด`)
  if (item.status === 'skip' && item.key === 'stock_fifo_dated') facts.push('บริษัทใช้ต้นทุนถัวเฉลี่ย')
  const help = hint(item)
  return <div className="health-facts">
    {facts.map((fact) => <b key={fact}>{fact}</b>)}
    {help && <span className={item.status === 'fail' ? 'tone-bad' : undefined}>{help}</span>}
  </div>
}

function ItemList({ items, label }: { items: Item[], label: string }) {
  return <ul className="health-list" aria-label={label}>
    {items.map((item) => <li key={item.key} data-health-item={item.key} data-status={item.status}>
      <div className="health-name"><Icon name={itemIcons[item.key] ?? (item.group === 'close' ? 'check' : 'info')} /><div><strong>{item.label}</strong>
        {item.group === 'close' && item.severity === 'block' && <span className="meta">ต้องผ่านก่อนล็อกงวด</span>}</div></div>
      <span className={`health ${tone[item.status]}`}><span className="health-dot" aria-hidden="true" />{statusLabel[item.status]}</span>
      <Facts item={item} />
    </li>)}
  </ul>
}

export function CompanyHealth({ ctx, tenantId, companyName, canSupportTab }: { ctx: ConsoleCtx, tenantId: string, companyName: string, canSupportTab: boolean }) {
  const allowed = canCheckHealth(ctx.staff)
  const [data, setData] = useState<Health>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)
  const run = useCallback(async () => {
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const result = await api<Health>(`/health/companies/${tenantId}`)
      if (mine === seq.current) setData(result)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else if (mine === seq.current) setError(err instanceof Error && err.message ? err.message : 'ตรวจไม่สำเร็จ')
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [tenantId])
  useEffect(() => { if (allowed) void run() }, [run, allowed])

  if (!allowed) {
    return <EmptyState icon="shield" title="ตรวจความพร้อมได้เฉพาะเจ้าของหรือผู้มีสิทธิ์จัดการบัญชีลูกค้า"
      hint="ขอให้เจ้าของเพิ่มสิทธิ์ “จัดการบัญชีลูกค้า” ในหน้าทีมผู้ให้บริการ" />
  }
  if (!data) {
    return <div className="stack" data-company-health>
      {error ? <div className="callout danger-callout" role="alert"><Icon name="alert" /><span><strong>ตรวจไม่สำเร็จ</strong><p>{error}</p></span>
        <span className="callout-actions"><button type="button" className="btn" onClick={() => void run()}>ลองอีกครั้ง</button></span></div>
        : <><p className="meta">กำลังตรวจความพร้อมและข้อมูลของ {companyName}…</p><Skeleton rows={6} /></>}
    </div>
  }

  const onboarding = data.items.filter((item) => item.group === 'onboarding')
  const health = data.items.filter((item) => item.group === 'data')
  const close = data.items.filter((item) => item.group === 'close' && item.key !== 'close')
  const closeHead = data.items.find((item) => item.key === 'close')
  const notReady = onboarding.filter((item) => item.status !== 'pass')
  const problems = [...health, ...(closeHead ? [closeHead] : [])].filter((item) => item.status !== 'pass' && item.status !== 'skip')
  const needsLook = notReady.length > 0 || problems.length > 0
  const supportHref = `#/companies/${tenantId}/support`

  return <div className="stack" data-company-health data-ready={data.ready ? 'yes' : 'no'}>
    {error && <div className="callout danger-callout" role="alert"><Icon name="alert" /><span><strong>ตรวจรอบล่าสุดไม่สำเร็จ แสดงผลรอบก่อน</strong><p>{error}</p></span></div>}
    <div className={data.ready && !problems.length ? 'callout ok' : data.ready ? 'callout warn' : 'callout danger-callout'} role="status" data-health-summary>
      <Icon name={data.ready && !problems.length ? 'check' : 'alert'} />
      <span><strong>{data.ready ? (problems.length ? `พร้อมใช้งาน แต่ข้อมูลมี ${problems.length} เรื่องที่ควรตรวจ` : 'พร้อมใช้งาน และข้อมูลผ่านทุกข้อ') : `ยังไม่พร้อม: ${notReady.length} ข้อในการตั้งระบบยังไม่ผ่าน`}</strong>
        <p>หน้านี้แสดงผลตรวจอย่างเดียว ไม่แสดงเลขที่เอกสารหรือชื่อคู่ค้า{needsLook ? ' ถ้าต้องดูรายละเอียดให้ขอเข้าช่วยเหลือบริษัท (ลูกค้าอนุญาต หรือขอแบบฉุกเฉินตามขั้นตอนเดิม)' : ''}</p></span>
    </div>

    <section aria-labelledby="health-profile"><h3 className="section-title" id="health-profile">ข้อมูลกิจการ</h3>
      <dl className="facts">
        <div><dt>ชื่อบริษัท</dt><dd>{data.profile?.companyName || companyName}</dd></div>
        <div><dt>เลขประจำตัวผู้เสียภาษี</dt><dd className="code">{data.profile?.taxIdMasked || <span className="meta">ยังไม่ได้กรอก</span>}</dd></div>
        <div><dt>จังหวัด</dt><dd>{data.profile?.province || <span className="meta">ไม่ทราบ (ที่อยู่ไม่ได้ระบุจังหวัด)</span>}</dd></div>
      </dl>
      <p className="meta">เลขประจำตัวผู้เสียภาษีแสดงเฉพาะ 4 หลักท้าย</p>
    </section>

    <section aria-labelledby="health-onboarding"><h3 className="section-title" id="health-onboarding">ความพร้อมในการเริ่มใช้งาน</h3>
      <ItemList items={onboarding} label="ความพร้อมในการเริ่มใช้งาน" /></section>
    <section aria-labelledby="health-data"><h3 className="section-title" id="health-data">สุขภาพข้อมูล{data.asOf && ` ณ ${formatDate(data.asOf)}`}</h3>
      <ItemList items={health} label="สุขภาพข้อมูล" /></section>
    <section aria-labelledby="health-close"><h3 className="section-title" id="health-close">
      เช็กลิสต์ปิดงวด{data.period ? ` งวด ${data.period.code}${data.period.locked ? ' (ล็อกแล้ว)' : ''}` : ''}</h3>
      {closeHead?.status === 'skip' ? <p className="meta">ยังไม่มีงวดบัญชีที่เริ่มแล้ว</p>
        : closeHead && (closeHead.status === 'timeout' || closeHead.status === 'error') ? <ItemList items={[closeHead]} label="เช็กลิสต์ปิดงวด" />
          : <ItemList items={close} label="เช็กลิสต์ปิดงวด" />}
    </section>

    <div className="actions wrap">
      <button type="button" className="btn" disabled={loading} onClick={() => void run()}><Icon name="refresh" size={16} />{loading ? 'กำลังตรวจ…' : 'ตรวจอีกครั้ง'}</button>
      {needsLook && canSupportTab && <a className="btn primary" href={supportHref} data-request-support><Icon name="lifebuoy" size={16} />ขอเข้าช่วยเหลือ</a>}
      {needsLook && !canSupportTab && <span className="meta">ถ้าต้องดูรายละเอียด ให้เจ้าหน้าที่ที่มีสิทธิ์เข้าช่วยเหลือบริษัทขอเข้าช่วยเหลือ</span>}
      <span className="meta">ตรวจเมื่อ {formatDate(data.checkedAt, true)}{data.durationMs !== null && ` · ใช้เวลา ${(data.durationMs / 1000).toFixed(1)} วินาที`}</span>
    </div>
  </div>
}
