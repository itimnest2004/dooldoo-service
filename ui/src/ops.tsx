import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import { Alert, ApiError, EmptyState, Icon, Skeleton, api, formValues, type icons } from './common.tsx'
import { formatDate } from './admin.tsx'
import { PageHeader, type ConsoleCtx } from './console.tsx'

// SVC-OPS-1229 แพ็ก 3 รายการตรวจเตือนก่อนระบบล่ม (ใช้ในหน้าสถานะระบบ) และหน้า "ข้อผิดพลาดของระบบ" (ค้นอย่างเดียว)
// หน้านี้ไม่มีปุ่มสั่ง migrate, deploy, หมุนใบรับรอง หรือกู้คืน ใด ๆ แสดงสถานะและหัวข้อในคู่มือที่ต้องทำบนเครื่องเท่านั้น

export type OpsLevel = 'ok' | 'warn' | 'error' | 'unknown'
export type OpsCheck = { key: string, level: OpsLevel, title: string, detail: string, runbook: string | null }

export const canReadErrors = (staff: ConsoleCtx['staff']) =>
  staff.role === 'owner' || (['support', 'customer_admin'] as const).some((p) => staff.permissions?.includes(p))

// ไอคอนของรายการใน "สิ่งที่ต้องทำ" (key = ops_<ชื่อการตรวจ>)
export const opsTodoIcons: Record<string, keyof typeof icons> = {
  ops_connection: 'server', ops_search_key: 'key', ops_schema: 'alert', ops_cert_client: 'shield', ops_cert_server: 'shield',
  ops_cert_ca: 'shield', ops_retention: 'clock', ops_backup: 'history',
}

const levelTone: Record<OpsLevel, string> = { ok: 'up', warn: 'warn', error: 'down', unknown: 'unknown' }
const levelLabel: Record<OpsLevel, string> = { ok: 'ปกติ', warn: 'ควรดูแล', error: 'ต้องแก้ทันที', unknown: 'ไม่ทราบ' }
const checkIcons: Record<string, keyof typeof icons> = {
  connection: 'server', search_key: 'key', schema: 'list', cert_client: 'shield', cert_server: 'shield', cert_ca: 'shield', retention: 'clock', backup: 'history',
}

export function OpsChecks({ checks, errors, canSearch }: { checks: OpsCheck[], errors?: { last24h: number, lastAt: string | null } | null, canSearch?: boolean }) {
  const problems = checks.filter((c) => c.level === 'error' || c.level === 'warn')
  const worst = problems.some((c) => c.level === 'error') ? 'error' : problems.length ? 'warn' : 'ok'
  return <section className="panel" aria-labelledby="ops-title" data-ops-checks>
    <div className="panel-head"><h2 id="ops-title">เตือนก่อนระบบล่ม</h2>
      <span className="meta">{problems.length ? `${problems.length} เรื่องต้องดูแล` : 'ทุกข้อปกติ'}</span></div>
    {worst !== 'ok' && <div className={worst === 'error' ? 'callout danger-callout' : 'callout warn'} data-ops-summary={worst}>
      <Icon name="alert" /><span><strong>{worst === 'error' ? 'มีเรื่องที่ทำให้ระบบหยุดหรือจะหยุดเร็ว ๆ นี้' : 'มีเรื่องที่ควรดูแลก่อนกลายเป็นปัญหา'}</strong>
        <p>คอนโซลนี้แสดงสถานะอย่างเดียว การแก้ (migrate, deploy, หมุนใบรับรอง, กู้คืน) ทำบนเครื่องตามหัวข้อในคู่มือ deploy ที่ระบุในแต่ละรายการ</p></span></div>}
    <ul className="health-list">
      {checks.map((check) => <li key={check.key} data-check={check.key} data-level={check.level}>
        <div className="health-name"><Icon name={checkIcons[check.key] ?? 'info'} /><div><strong>{check.title}</strong>
          {check.runbook && <span className="meta">ขั้นตอน: {check.runbook}</span>}</div></div>
        <span className={`health ${levelTone[check.level]}`}><span className="health-dot" aria-hidden="true" />{levelLabel[check.level]}</span>
        <div className="health-facts"><span className={check.level === 'error' ? 'tone-bad' : undefined}>{check.detail}</span></div>
      </li>)}
      {errors && <li data-check="errors">
        <div className="health-name"><Icon name="alert" /><div><strong>ข้อผิดพลาดของระบบ 24 ชั่วโมงล่าสุด</strong><span className="meta">คำขอที่ Core ตอบ 5xx</span></div></div>
        <span className={`health ${errors.last24h ? 'warn' : 'up'}`}><span className="health-dot" aria-hidden="true" />{errors.last24h ? `${errors.last24h} ครั้ง` : 'ไม่มี'}</span>
        <div className="health-facts">{errors.lastAt && <span>ล่าสุด {formatDate(errors.lastAt, true)}</span>}
          {canSearch && <a className="text-link" href="#/errors">ค้นข้อผิดพลาด</a>}</div>
      </li>}
    </ul>
  </section>
}

// ---------------- ข้อผิดพลาดของระบบ ----------------

type ErrorItem = {
  requestId: string | null, occurredAt: string | null, source: 'public' | 'internal', method: string | null, route: string | null, status: number | null,
  tenantCode: string | null, companyName: string | null, errorKind: string | null, errorCode: string | null, message: string | null,
}
type ErrorPage = { items: ErrorItem[], nextCursor: string | null, range: { from: string | null, to: string | null } }

const errorText = (err: unknown) => err instanceof Error && err.message ? err.message : 'โหลดข้อมูลไม่สำเร็จ'
// ค่าใน input type=datetime-local เป็นเวลาท้องถิ่น แปลงเป็น ISO (UTC) ก่อนส่ง
const toIso = (local: string) => local ? new Date(local).toISOString() : ''
const sourceLabel = { public: 'เว็บลูกค้า', internal: 'ช่องทางภายใน (คอนโซล)' }

export function ErrorsPage({ ctx }: { ctx: ConsoleCtx }) {
  const [query, setQuery] = useState('')
  const [items, setItems] = useState<ErrorItem[]>()
  const [next, setNext] = useState<string | null>(null)
  const [range, setRange] = useState<ErrorPage['range']>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const seq = useRef(0)

  const load = useCallback(async (params: string, cursor?: string) => {
    const mine = ++seq.current
    setLoading(true)
    setError('')
    try {
      const page = new URLSearchParams(params)
      if (cursor) page.set('cursor', cursor)
      const result = await api<ErrorPage>(`/ops/errors${page.size ? `?${page}` : ''}`)
      if (mine !== seq.current) return
      setItems((before) => cursor && before ? [...before, ...result.items] : result.items)
      setNext(result.nextCursor)
      setRange(result.range)
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) ctx.onSessionEnd()
      else if (mine === seq.current) setError(errorText(err))
    } finally {
      if (mine === seq.current) setLoading(false)
    }
  }, [ctx])
  useEffect(() => { void load(query) }, [query, load])

  function search(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event) as Record<string, string>
    const params = new URLSearchParams()
    if (values.requestId?.trim()) params.set('requestId', values.requestId.trim())
    if (values.tenant?.trim()) params.set('tenant', values.tenant.trim().toUpperCase().replace(/^([0-9A-F-]{36})$/, (id) => id.toLowerCase()))
    if (values.from) params.set('from', toIso(values.from))
    if (values.to) params.set('to', toIso(values.to))
    setQuery(params.toString())
  }

  return <>
    <PageHeader title="ข้อผิดพลาดของระบบ" purpose="ค้นคำขอที่ Core ตอบผิดพลาด (5xx) จากเลขอ้างอิงที่ลูกค้าแจ้ง ช่วงเวลา หรือบริษัท อ่านอย่างเดียว เก็บย้อนหลัง 30 วัน" />
    <section className="panel" aria-label="ค้นข้อผิดพลาด">
      <form className="filter-bar" onSubmit={search} data-errors-search>
        <label className="grow">เลขอ้างอิงคำขอ<input name="requestId" maxLength={80} placeholder="เช่น 6f1c…" autoComplete="off" /></label>
        <label>บริษัท<input name="tenant" maxLength={36} placeholder="รหัสบริษัท เช่น C000001" autoComplete="off" /></label>
        <label className="date">ตั้งแต่<input name="from" type="datetime-local" /></label>
        <label className="date">ถึง<input name="to" type="datetime-local" /></label>
        <button className="btn primary" disabled={loading}><Icon name="search" size={16} />ค้นหา</button>
      </form>
      <p className="hint">ไม่ระบุช่วงเวลา = 24 ชั่วโมงล่าสุด · ค้นได้ครั้งละไม่เกิน 31 วัน · ทุกการค้นถูกบันทึกในบันทึกตรวจสอบ · รายการไม่มีเนื้อหาคำขอ ข้อมูลลูกค้า หรือรหัสผ่าน</p>
      {error && <Alert tone="error">{error}</Alert>}
      {!items && loading && <Skeleton rows={4} />}
      {items && (items.length === 0 ? <EmptyState icon="check" title="ไม่พบข้อผิดพลาด" hint={range?.from ? `ช่วง ${formatDate(range.from, true)} – ${formatDate(range.to, true)}` : undefined} />
        : <div className="table-wrap"><table className="data-table" data-errors-table>
          <thead><tr><th>เวลา</th><th>เลขอ้างอิง</th><th>เส้นทาง</th><th>บริษัท</th><th>ชนิด / รหัส</th><th>ข้อความย่อ</th></tr></thead>
          <tbody>{items.map((item, index) => <tr key={`${item.requestId}-${index}`}>
            <td>{formatDate(item.occurredAt, true)}<div className="meta">{sourceLabel[item.source]}</div></td>
            <td><span className="code">{item.requestId ?? '–'}</span></td>
            <td><span className="code">{item.method ?? ''} {item.route ?? '–'}</span><div className="meta">ตอบ {item.status ?? '–'}</div></td>
            <td>{item.tenantCode ? <><a className="strong-link" href={`#/companies`}>{item.tenantCode}</a><div className="meta">{item.companyName ?? ''}</div></> : '–'}</td>
            <td>{item.errorKind ?? '–'}{item.errorCode && <div className="meta code">{item.errorCode}</div>}</td>
            <td>{item.message ?? '–'}</td>
          </tr>)}</tbody>
        </table></div>)}
      {next && <div className="actions end"><button type="button" className="btn" disabled={loading} onClick={() => void load(query, next)}>{loading ? 'กำลังโหลด…' : 'โหลดเพิ่ม'}</button></div>}
    </section>
  </>
}
