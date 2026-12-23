import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { Alert, ApiError, Chip, EmptyState, Icon, Skeleton, api, formValues, icons } from './common.tsx'
import { moduleCodes, modules, type ModuleCode } from '../../src/modules.ts'
import { MemberPicker, memberName, shortId, type Member } from './members.tsx'

const timestamp = new Intl.DateTimeFormat('th-TH', { dateStyle: 'medium', timeStyle: 'short' })
const shortLabels: Record<ModuleCode, string> = { hr: 'HR', payroll: 'เงินเดือน', transportation: 'ขนส่ง' }
const uuidPattern = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'

type CoreStatus = { enabled: boolean, message: string, missing: string[] }
type TenantSummary = { tenantId: string, tenantCode: string, companyName: string, status: 'active' | 'suspended', entitlements: Record<ModuleCode, boolean> }
type Operation = 'create_tenant' | 'assign_super_user' | 'revoke_super_user'
type DraftStatus = 'drafted' | 'approved' | 'submitting' | 'unconfirmed' | 'executed' | 'rejected' | 'expired' | 'failed' | 'cancelled'
type Draft = {
  id: string, operation: Operation, tenantId: string | null, tenantLabel: string, approvalId: string, idempotencyKey: string, confirmationRef: string,
  reason: string, summary: Record<string, unknown>, status: DraftStatus, maybeSent: boolean, requestedByName: string, attemptCount: number,
  lastErrorCode: string | null, lastErrorMessage: string | null, coreRequestId: string | null, result: Record<string, unknown> | null,
  createdAt: string, expiresAt: string,
}
type TenantDetail = {
  tenant: TenantSummary, rbacMode: 'legacy' | 'rbac', rbacRevision: number, activeSuperUserCount: number,
  superUsers?: { userId?: string, displayName?: string }[], drafts: Draft[],
}
// RBAC-204 ข้อมูลที่เครื่องมืออนุมัติของ Core (scripts/provision-approval.ts) ใช้คำนวณ digest ให้ตรงกับที่คอนโซลส่ง
type Handoff = { idempotencyKey: string, requesterStaffId: string, tenantId: string | null, body: Record<string, unknown> }
// RBAC-404 ผู้ใช้เป้าหมาย (ชื่อ ณ ตอนสร้างร่าง) และร่างก่อน/หลังเมื่อเปลี่ยนเป้าหมาย
type DraftLinks = { target: { userId: string, displayName: string | null } | null, supersedes: string | null, supersededBy: string | null }
type TimelineEntry = {
  id: number, action: string, outcome: string | null, http_status: number | null, core_request_id: string | null, attempt_id: string | null,
  staff_name: string, created_at: string, draft_id?: string, tenant_label?: string, operation?: Operation, detail?: Record<string, unknown>,
}
type View = 'tenants' | 'drafts' | 'audit'
type Dialog =
  | { kind: 'create' }
  | { kind: 'super', action: 'assign' | 'revoke', detail: TenantDetail }
  | { kind: 'submit', draft: Draft }
  | { kind: 'cancel', draft: Draft }
  | { kind: 'retarget', draft: Draft, target: DraftLinks['target'] }

const statusInfo: Record<DraftStatus, { label: string, tone: 'allowed' | 'pending' | 'denied' | 'bad' }> = {
  drafted: { label: 'ร่าง · รออนุมัติที่ Core', tone: 'pending' },
  approved: { label: 'อนุมัติแล้ว · พร้อมส่ง', tone: 'allowed' },
  submitting: { label: 'กำลังส่งไป Core', tone: 'pending' },
  unconfirmed: { label: 'ผลไม่ชัดเจน · ลองส่งซ้ำ', tone: 'pending' },
  executed: { label: 'ดำเนินการแล้ว', tone: 'allowed' },
  rejected: { label: 'ถูกปฏิเสธ', tone: 'bad' },
  expired: { label: 'หมดอายุ', tone: 'denied' },
  failed: { label: 'Core ปฏิเสธ', tone: 'bad' },
  cancelled: { label: 'ยกเลิกแล้ว', tone: 'denied' },
}
const operationLabel: Record<Operation, string> = { create_tenant: 'สร้างบริษัท + Super User คนแรก', assign_super_user: 'แต่งตั้ง Super User', revoke_super_user: 'ถอน Super User' }
const actionLabel: Record<string, string> = {
  draft_created: 'เตรียมร่างคำขอ', submit: 'ส่งไป Core', retry: 'ลองส่งซ้ำด้วยคีย์เดิม', result: 'ผลจาก Core', executed: 'Core ดำเนินการแล้ว',
  approval_checked: 'ตรวจสถานะอนุมัติ', cancelled: 'ยกเลิกร่าง', expired: 'ร่างหมดอายุ', superseded: 'เปลี่ยนผู้ใช้เป้าหมาย (ยกเลิกร่างนี้ สร้างร่างใหม่)',
}
const steps: DraftStatus[][] = [['drafted'], ['approved', 'submitting', 'unconfirmed'], ['executed']]

const summaryLabels: Record<string, string> = {
  companyName: 'ชื่อบริษัท', vatRate: 'อัตรา VAT (%)', taxIdProvided: 'ระบุเลขภาษี', initialSuperUserId: 'Super User คนแรก (บัญชี Core)',
  action: 'การดำเนินการ', userId: 'ผู้ใช้ (บัญชี Core)', expectedRbacRevision: 'รุ่นข้อมูลสิทธิ์ที่คาดไว้',
}
// UI-RBAC #9 รหัสผิดพลาดจาก Core/Service แปลเป็นข้อความไทย รหัสดิบเก็บไว้ในส่วนพับสำหรับตรวจสอบ
const errorCodeLabel: Record<string, string> = {
  APPROVAL_REQUIRED: 'ยังไม่ได้รับอนุมัติที่ Core (หรือการอนุมัติหมดอายุ/ถูกถอน)',
  TARGET_NOT_ELIGIBLE: 'ผู้ใช้เป้าหมายไม่เข้าเกณฑ์แล้ว (เช่น ถูกระงับหรือถอนออกจากบริษัท)',
  LAST_SUPER_USER: 'ถอนไม่ได้ เพราะต้องเหลือ Super User ที่ใช้งานได้อย่างน้อยหนึ่งคน',
  STALE_RBAC_REVISION: 'ข้อมูลสิทธิ์ของบริษัทเปลี่ยนไปหลังสร้างร่าง ต้องสร้างร่างใหม่',
  CUTOVER_NOT_READY: 'บริษัทยังไม่พร้อมสลับใช้ระบบสิทธิ์ใหม่',
  CUTOVER_GATE_MISSING: 'ยังไม่มีผลเทียบสิทธิ์เก่า-ใหม่หรือการรับรองจากเจ้าของบริษัท',
  IDEMPOTENCY_CONFLICT: 'คีย์กันส่งซ้ำนี้ถูกใช้กับข้อมูลอื่นแล้ว',
  REQUEST_IN_PROGRESS: 'Core กำลังดำเนินการคำขอนี้อยู่ ลองตรวจสถานะอีกครั้งภายหลัง',
  REPLAY_WINDOW_EXPIRED: 'เลยเวลาที่ส่งซ้ำด้วยคีย์เดิมได้แล้ว',
  STATE_CONFLICT: 'สถานะของร่างหรือบริษัทเปลี่ยนไปแล้ว',
  INVALID_REQUEST: 'ข้อมูลคำขอไม่ถูกต้อง',
  TIMEOUT: 'Core ตอบช้าเกินเวลา ผลอาจยังไม่ชัดเจน',
  NETWORK: 'เชื่อมต่อ Core ไม่ได้',
  BAD_RESPONSE: 'คำตอบจาก Core ไม่ถูกต้อง',
  CONFIG: 'ยังตั้งค่าการเชื่อมต่อ Core ไม่ครบ',
}
const codeText = (code: string) => errorCodeLabel[code] ?? 'Core ปฏิเสธคำขอ'
const uuidLike = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/
// UI-RBAC #8 บนหน้าจอย่อ UUID เป็น #8 ตัวแรก ค่าเต็มอยู่ในกล่องคัดลอกสำหรับผู้อนุมัติ/ส่วนพับ
const shortValue = (value: string) => (uuidLike.test(value) ? `#${value.slice(0, 8)}` : value)
function summaryText(key: string, value: unknown) {
  if (key === 'taxIdProvided') return value ? 'ระบุแล้ว (ไม่แสดงเลข)' : 'ไม่ระบุ'
  if (key === 'action') return value === 'assign' ? 'แต่งตั้ง' : 'ถอน'
  return String(value)
}
const summaryEntries = (draft: Draft) => Object.entries(draft.summary).map(([key, value]): [string, string] => [summaryLabels[key] ?? key, summaryText(key, value)])

const short = (id: string | null | undefined) => (id ? id.slice(0, 8) : '')
const when = (value: string) => timestamp.format(new Date(value))

function ModeChip({ mode }: { mode: 'legacy' | 'rbac' }) {
  return mode === 'rbac' ? <Chip tone="allowed">ระบบสิทธิ์ใหม่ (RBAC)</Chip> : <Chip tone="pending">ระบบสิทธิ์แบบเดิม · ยังไม่สลับ</Chip>
}

function StatusChip({ status }: { status: DraftStatus }) {
  return <Chip tone={statusInfo[status].tone}>{statusInfo[status].label}</Chip>
}

function Stepper({ status }: { status: DraftStatus }) {
  const bad = ['rejected', 'failed', 'expired', 'cancelled'].includes(status)
  const index = steps.findIndex((group) => group.includes(status))
  const reached = status === 'executed' ? 2 : index
  const labels = ['ร่าง', bad ? statusInfo[status].label : 'อนุมัติที่ Core', 'Core ดำเนินการ']
  return <ol className="stepper" aria-label="สถานะคำขอ">
    {labels.map((label, i) => {
      const state = bad && i === 1 ? 'bad' : bad && i === 2 ? 'todo' : i < reached || status === 'executed' ? 'done' : i === reached ? 'current' : 'todo'
      return <li key={i} data-state={state} aria-current={state === 'current' ? 'step' : undefined}>
        <span className="step-dot" aria-hidden="true">{state === 'done' ? <Icon name="check" size={12} /> : state === 'bad' ? <Icon name="x" size={12} /> : i + 1}</span>
        <span>{label}</span>
      </li>
    })}
  </ol>
}

function Facts({ items }: { items: [string, ReactNode][] }) {
  return <dl className="facts">{items.map(([name, value]) => <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}</dl>
}

function CopyButton({ text, label }: { text: string, label: string }) {
  const [done, setDone] = useState(false)
  return <button type="button" className="btn" onClick={() => {
    void navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 2000) }).catch(() => undefined)
  }}><Icon name={done ? 'check' : 'copy'} size={16} />{done ? 'คัดลอกแล้ว' : label}</button>
}

function Handoff({ draft, handoff: given, target }: { draft: Draft, handoff?: Handoff | null, target?: DraftLinks['target'] }) {
  // RBAC-404 ข้อมูลผู้อนุมัติต้องเป็นของร่างที่แสดงอยู่เท่านั้น (คีย์ต้องตรง) กันสลับร่างเร็ว ๆ แล้วได้ body ของร่างอื่น
  const handoff = given && given.idempotencyKey === draft.idempotencyKey ? given : undefined
  const lines = [
    `คำขอ: ${operationLabel[draft.operation]}`,
    `บริษัท: ${draft.tenantLabel}`,
    ...(target && draft.operation !== 'create_tenant' ? [`ผู้ใช้เป้าหมาย: ${target.displayName ?? '(ไม่มีชื่อ)'} #${shortId(target.userId)} (${target.userId})`] : []),
    ...summaryEntries(draft).map(([name, value]) => `${name}: ${value}`),
    `รหัสอ้างอิงการอนุมัติ (Approval ID): ${draft.approvalId}`,
    `รหัสอ้างอิงหลักฐานยืนยัน (Confirmation ref): ${draft.confirmationRef}`,
    `เหตุผล: ${draft.reason}`,
    `ผู้ขอ: ${draft.requestedByName}`,
    `หมดอายุ: ${when(draft.expiresAt)}`,
  ]
  // body ครบทุกฟิลด์ (รวมเลขภาษีถ้ามี) ตามลำดับสัญญา ใช้เป็นไฟล์ --body ของเครื่องมืออนุมัติได้ตรง ๆ
  const body = handoff ? JSON.stringify(handoff.body, null, 2) : ''
  const tool = handoff ? [
    `Idempotency-Key: ${handoff.idempotencyKey}`,
    `ผู้ขอ (Service staff ID): ${handoff.requesterStaffId}`,
    ...(handoff.tenantId ? [`Tenant ID: ${handoff.tenantId}`] : []),
    `คำสั่ง: node scripts/provision-approval.ts approve --approver <รหัสผู้อนุมัติของคุณ> --requester ${handoff.requesterStaffId} --key ${handoff.idempotencyKey}`
      + `${handoff.tenantId ? ` --tenant ${handoff.tenantId}` : ''} --body body.json --evidence <รหัสหลักฐานเจ้าของบริษัท>`,
  ] : []
  const all = [...lines, ...tool, ...(handoff ? ['body.json:', body] : [])].join('\n')
  // UI-RBAC #8 คำสั่งเครื่องมืออนุมัติและ body.json อยู่ในส่วนพับ ปุ่มคัดลอกยังได้ค่าเต็มครบสำหรับผู้อนุมัติ
  return <div className="handoff">
    <div className="handoff-head"><strong>รายละเอียดสำหรับผู้อนุมัติ</strong>
      <span className="actions wrap">{handoff && <CopyButton text={body} label="คัดลอก body JSON" />}<CopyButton text={all} label="คัดลอกทั้งหมด" /></span></div>
    <p className="hint">กด “คัดลอกทั้งหมด” แล้วส่งให้ผู้อนุมัติ ข้อความที่คัดลอกมีรหัสเต็มทุกตัว คำสั่งเครื่องมือ และ body.json</p>
    <pre>{lines.join('\n')}</pre>
    {handoff ? <details className="fold">
      <summary>คำสั่งเครื่องมืออนุมัติและ body.json (สำหรับผู้อนุมัติ)</summary>
      <pre>{tool.join('\n')}</pre>
      <p className="hint">body.json (ต้องตรงทุกตัวอักษรกับที่คอนโซลจะส่ง ห้ามแก้)</p>
      <pre className="handoff-body">{body}</pre>
    </details> : <p className="hint">กำลังโหลดคีย์กันส่งซ้ำและ body สำหรับผู้อนุมัติ…</p>}
    <p className="hint">ส่งผ่านช่องทางงานที่ได้รับอนุมัติ ผู้อนุมัติเป็นบุคคลที่ลงทะเบียนไว้ใน Core และไม่ใช่เจ้าของคอนโซลนี้ อนุมัติที่ Core เท่านั้น ข้อมูลนี้มีเลขภาษี (ถ้าระบุ) ห้ามวางในช่องทางสาธารณะ</p>
  </div>
}

function Timeline({ rows, showDraft = false }: { rows: TimelineEntry[], showDraft?: boolean }) {
  if (!rows.length) return <EmptyState icon="history" title="ยังไม่มีประวัติ" />
  return <ol className="timeline">{rows.map((row) => {
    const bad = row.outcome === 'failed' || row.outcome === 'rejected'
    return <li key={row.id} className={bad ? 'revoke' : row.outcome === 'executed' ? 'grant' : 'neutral'}>
      <span className="tl-dot" aria-hidden="true"><Icon name={row.outcome === 'executed' ? 'check' : bad ? 'x' : 'clock'} size={12} /></span>
      <div>
        <strong>{actionLabel[row.action] ?? row.action}{showDraft && row.operation ? ` · ${operationLabel[row.operation]}` : ''}</strong>
        <div className="meta">{when(row.created_at)} · {row.staff_name}{showDraft && row.tenant_label ? ` · ${row.tenant_label}` : ''}</div>
        <div className="meta tl-ids">
          {row.http_status ? <span>HTTP {row.http_status}</span> : null}
          {row.core_request_id ? <span>requestId {short(row.core_request_id)}</span> : null}
          {row.attempt_id ? <span>attempt {short(row.attempt_id)}</span> : null}
          {typeof row.detail?.code === 'string' ? <span title={row.detail.code}>{codeText(row.detail.code)}</span> : null}
        </div>
      </div>
    </li>
  })}</ol>
}

export function ProvisionPanel({ csrf, onSessionEnd }: { csrf: string, onSessionEnd: () => void }) {
  const [view, setView] = useState<View>('tenants')
  const [core, setCore] = useState<CoreStatus>()
  const [tenants, setTenants] = useState<TenantSummary[]>()
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState('')
  const [detail, setDetail] = useState<TenantDetail>()
  const [drafts, setDrafts] = useState<Draft[]>()
  const [draftId, setDraftId] = useState('')
  const [draftTimeline, setDraftTimeline] = useState<TimelineEntry[]>()
  const [handoff, setHandoff] = useState<Handoff | null>()
  const [links, setLinks] = useState<DraftLinks>()
  const [audit, setAudit] = useState<TimelineEntry[]>()
  const [dialog, setDialog] = useState<Dialog>()
  const [error, setError] = useState('')
  const [dialogError, setDialogError] = useState('')
  const [status, setStatus] = useState('')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState(false)
  const searchSeq = useRef(0)
  // ร่างที่ผู้ใช้เลือกล่าสุด ใช้ทิ้งผลโหลดของร่างก่อนหน้าที่กลับมาช้า (RBAC-203d)
  const openingDraft = useRef('')
  const dialogOpen = useRef(false)
  dialogOpen.current = !!dialog

  function fail(err: unknown, inDialog = false) {
    if (err instanceof ApiError && err.status === 401) return onSessionEnd()
    const message = err instanceof Error ? err.message : 'ดำเนินการไม่สำเร็จ'
    if (inDialog) setDialogError(message)
    else setError(message)
  }

  async function loadTenants(query: string, cursor?: string) {
    const seq = ++searchSeq.current
    setLoading(true)
    try {
      const params = new URLSearchParams()
      if (query.trim()) params.set('q', query.trim())
      if (cursor) params.set('cursor', cursor)
      const page = await api<{ items: TenantSummary[], nextCursor: string | null }>(`/provision/tenants${params.size ? `?${params}` : ''}`)
      if (seq !== searchSeq.current) return
      setTenants((current) => cursor ? [...(current ?? []), ...page.items] : page.items)
      setNextCursor(page.nextCursor)
      setError('')
    } catch (err) {
      if (seq === searchSeq.current) { setTenants([]); fail(err) }
    } finally {
      if (seq === searchSeq.current) setLoading(false)
    }
  }

  async function loadDetail(id: string) {
    setSelected(id)
    setDetail(undefined)
    try {
      setDetail(await api<TenantDetail>(`/provision/tenants/${id}`))
    } catch (err) {
      fail(err)
    }
  }

  async function loadDrafts(select?: string) {
    try {
      const rows = await api<Draft[]>('/provision/drafts')
      setDrafts(rows)
      const id = select ?? draftId
      if (id) await openDraft(id)
    } catch (err) {
      fail(err)
    }
  }

  async function openDraft(id: string) {
    openingDraft.current = id
    setDraftId(id)
    setDraftTimeline(undefined)
    setHandoff(undefined)
    setLinks(undefined)
    try {
      const result = await api<{ draft: Draft, timeline: TimelineEntry[], handoff: Handoff | null } & DraftLinks>(`/provision/drafts/${id}`)
      setDrafts((rows) => rows?.map((row) => row.id === id ? result.draft : row))
      // ไทม์ไลน์และข้อมูลผู้อนุมัติต้องเป็นของร่างที่แสดงอยู่เท่านั้น
      if (openingDraft.current === id) {
        setDraftTimeline(result.timeline)
        setHandoff(result.handoff)
        setLinks({ target: result.target, supersedes: result.supersedes, supersededBy: result.supersededBy })
      }
    } catch (err) {
      fail(err)
    }
  }

  useEffect(() => {
    void api<CoreStatus>('/provision/status').then((result) => {
      setCore(result)
      if (result.enabled) void loadTenants('')
    }).catch((err) => fail(err))
  }, [])

  useEffect(() => {
    if (!core?.enabled) return
    const timer = setTimeout(() => void loadTenants(search), 300)
    return () => clearTimeout(timer)
  }, [search])

  useEffect(() => {
    if (view === 'drafts' && !drafts) void loadDrafts()
    if (view === 'audit') void api<TimelineEntry[]>('/provision/audit').then(setAudit).catch((err) => fail(err))
  }, [view])

  // RBAC-404 กดซ้ำเร็ว ๆ (ก่อนปุ่มถูกปิดจาก state) ต้องไม่ส่งคำขอเขียนซ้อน เช่น ได้ร่างสองฉบับ
  const inflight = useRef(false)
  async function post<T>(path: string, body: Record<string, unknown>) {
    if (inflight.current) return undefined
    inflight.current = true
    setBusy(true)
    setDialogError('')
    setError('')
    try {
      return await api<T>(path, body, csrf)
    } catch (err) {
      fail(err, dialogOpen.current)
      return undefined
    } finally {
      inflight.current = false
      setBusy(false)
    }
  }

  async function createDraft(body: Record<string, unknown>) {
    const draft = await post<Draft>('/provision/drafts', body)
    if (!draft) return
    setDialog(undefined)
    setStatus('สร้างร่างคำขอแล้ว ส่งรายละเอียดให้ผู้อนุมัติใน Core ตรวจและอนุมัติ')
    // ตั้งร่างใหม่ก่อนเปลี่ยนมุมมอง: effect ของ view จะโหลดรายการด้วย draftId นี้ ไม่ย้อนไปเปิดร่างเดิม (RBAC-203d)
    openingDraft.current = draft.id
    setDraftId(draft.id)
    setDrafts(undefined)
    setView('drafts')
    await loadDrafts(draft.id)
    if (selected) void loadDetail(selected)
  }

  async function refreshAfter(id: string) {
    await loadDrafts(id)
    if (selected) void loadDetail(selected)
    void loadTenants(search)
  }

  async function check(draft: Draft) {
    setStatus('')
    const result = await post<{ draft: Draft, known: boolean }>(`/provision/drafts/${draft.id}/check`, {})
    if (!result) return
    setStatus(result.known ? `สถานะที่ Core: ${statusInfo[result.draft.status].label}` : 'Core ไม่แสดงสถานะอนุมัติ ให้ตรวจที่เครื่องมืออนุมัติของ Core')
    await openDraft(draft.id)
  }

  async function submitDraft(draft: Draft, body: Record<string, unknown>) {
    const result = await post<{ draft: Draft, ok: boolean, message?: string }>(`/provision/drafts/${draft.id}/submit`, body)
    if (!result) return
    setDialog(undefined)
    if (result.ok) setStatus(result.message ?? 'Core ดำเนินการแล้ว')
    else setError(result.message ?? 'Core ยังไม่ดำเนินการ')
    await refreshAfter(draft.id)
  }

  async function cancelDraft(draft: Draft, body: Record<string, unknown>) {
    if (!(await post(`/provision/drafts/${draft.id}/cancel`, body))) return
    setDialog(undefined)
    setStatus('ยกเลิกร่างแล้ว หากผู้อนุมัติอนุมัติไปแล้ว ให้ขอเพิกถอนที่ Core')
    await refreshAfter(draft.id)
  }

  // RBAC-404 เปลี่ยนผู้ใช้เป้าหมาย: ร่างเดิมถูกยกเลิก ได้ร่างใหม่ที่ต้องขออนุมัติใหม่ (การอนุมัติเดิมใช้ไม่ได้)
  async function retargetDraft(draft: Draft, body: Record<string, unknown>) {
    const result = await post<{ draft: Draft, superseded: Draft }>(`/provision/drafts/${draft.id}/retarget`, body)
    if (!result) return
    setDialog(undefined)
    setStatus('เปลี่ยนผู้ใช้เป้าหมายแล้ว ร่างเดิมถูกยกเลิก ร่างใหม่มีรหัสอ้างอิงการอนุมัติและคีย์กันส่งซ้ำใหม่ ต้องส่งให้ผู้อนุมัติอนุมัติใหม่ที่ Core และแจ้งเพิกถอนการอนุมัติเดิม (ถ้ามี)')
    openingDraft.current = result.draft.id
    setDraftId(result.draft.id)
    await loadDrafts(result.draft.id)
    if (selected) void loadDetail(selected)
  }

  const nav: { id: View, label: string }[] = [
    { id: 'tenants', label: 'บริษัท' },
    { id: 'drafts', label: 'ร่างและสถานะอนุมัติ' },
    { id: 'audit', label: 'ประวัติผู้ให้บริการ' },
  ]
  const draft = drafts?.find((row) => row.id === draftId)
  const disabled = core !== undefined && !core.enabled

  return <section className="provision" aria-label="จัดการบริษัทและ Super User">
    <div className="callout legacy-note"><Icon name="info" />
      <div>
        <strong>บริษัทที่มีอยู่เดิมยังใช้ระบบสิทธิ์แบบเดิม จนถึงวันสลับใช้ระบบสิทธิ์ใหม่</strong>
        <p>ไม่มีผู้ใช้เดิมคนใดกลายเป็น Super User โดยอัตโนมัติ การแต่งตั้ง Super User คนแรกของบริษัทเดิมคือการสลับใช้ระบบสิทธิ์ใหม่ ต้องผ่านการเทียบสิทธิ์เก่า-ใหม่และเจ้าของบริษัทรับรองก่อน บริษัทที่ยังไม่พร้อมใช้ระบบเดิมต่อไป ทุกรายการต้องมีผู้อนุมัติที่ลงทะเบียนไว้ใน Core อนุมัติที่ Core (คอนโซลนี้ไม่มีปุ่มอนุมัติ)</p>
      </div>
    </div>

    {disabled && <div className="callout warn" role="status"><Icon name="alert" />
      <div>
        <strong>{core.message}</strong>
        <p>ส่วนนี้ปิดอยู่จนกว่าจะตั้งค่า env ที่ใช้เชื่อมต่อ Core ผ่าน mTLS บน loopback ให้ครบ: <span className="code">{core.missing.join(', ')}</span></p>
      </div>
    </div>}

    <div className="seg" role="tablist" aria-label="มุมมอง">
      {nav.map((item) => <button key={item.id} role="tab" aria-selected={view === item.id} onClick={() => { setView(item.id); setStatus('') }}>{item.label}</button>)}
    </div>

    {error && <Alert tone="error" onClose={() => setError('')}>{error}</Alert>}
    {status && <Alert tone="success" onClose={() => setStatus('')}>{status}</Alert>}

    {view === 'tenants' && <div className="split">
      <section className="panel list-panel" aria-label="รายชื่อบริษัทจาก Core">
        <div className="search"><Icon name="search" size={17} />
          <input type="search" aria-label="ค้นหาบริษัท" value={search} disabled={disabled} placeholder="ค้นหาชื่อหรือรหัสบริษัท" onChange={(e) => setSearch(e.target.value)} /></div>
        <button className="btn primary block new-btn" disabled={disabled || !core} onClick={() => { setDialogError(''); setDialog({ kind: 'create' }) }}><Icon name="plus" size={17} />สร้างบริษัทใหม่</button>
        {disabled ? <EmptyState icon="alert" title={core.message} hint="ตั้งค่าการเชื่อมต่อ Core ก่อนจึงดูรายชื่อและสร้างร่างคำขอได้" />
          : !tenants ? <Skeleton rows={5} /> : <>
            <p className="list-meta" aria-live="polite">{loading ? 'กำลังค้นหา…' : `${tenants.length} บริษัท${nextCursor ? ' (ยังมีต่อ)' : ''}`}</p>
            {tenants.length === 0 && !loading && <EmptyState icon="search" title="ไม่พบบริษัท" hint="ลองค้นด้วยชื่อหรือรหัสอื่น" />}
            <ul className="company-list">{tenants.map((item) => <li key={item.tenantId}>
              <button aria-pressed={item.tenantId === selected} onClick={() => void loadDetail(item.tenantId)}>
                <strong>{item.companyName}</strong>
                <span className="code">{item.tenantCode}{item.status === 'suspended' ? ' · ระงับ' : ''}</span>
                <span className="mini">{moduleCodes.map((code) => <span key={code} className={item.entitlements[code] ? 'mini-chip allowed' : 'mini-chip'}>{shortLabels[code]}</span>)}</span>
              </button></li>)}</ul>
            {nextCursor && <button className="btn block" disabled={loading} onClick={() => void loadTenants(search, nextCursor)}>โหลดเพิ่ม</button>}
          </>}
      </section>

      {detail ? <section className="panel detail" aria-label={`รายละเอียด ${detail.tenant.companyName}`}>
        <div className="detail-head">
          <div><h2>{detail.tenant.companyName}</h2><p className="code">{detail.tenant.tenantCode}</p></div>
          <ModeChip mode={detail.rbacMode} />
        </div>
        {detail.rbacMode === 'legacy' && <div className="callout"><Icon name="info" />
          <span>บริษัทนี้ยังใช้ระบบสิทธิ์แบบเดิม ผู้ใช้เดิมใช้สิทธิ์แบบเดิมต่อไป การแต่งตั้ง Super User คนแรกคือการสลับใช้ระบบสิทธิ์ใหม่ (ต้องผ่านการเทียบสิทธิ์เก่า-ใหม่และเจ้าของบริษัทรับรอง)</span></div>}
        <Facts items={[
          ['สถานะบริษัท', detail.tenant.status === 'active' ? 'ใช้งาน' : 'ระงับ'],
          ['ระบบสิทธิ์', <ModeChip mode={detail.rbacMode} />],
          ['รุ่นข้อมูลสิทธิ์ (revision)', <span className="code">{detail.rbacRevision}</span>],
          ['Super User ที่ใช้งานได้', `${detail.activeSuperUserCount} คน`],
        ]} />
        <h3 className="section-title">สิทธิ์โมดูลตามสัญญา</h3>
        <ul className="entitlements">{moduleCodes.map((code) => <li key={code}>
          <span>{modules[code]}</span><Chip tone={detail.tenant.entitlements[code] ? 'allowed' : 'denied'}>{detail.tenant.entitlements[code] ? 'อนุญาต' : 'ไม่อนุญาต'}</Chip></li>)}</ul>
        <p className="hint">แก้สิทธิ์โมดูลได้ที่แท็บ “บริษัท” ของคอนโซลหลัก</p>

        <h3 className="section-title">Super User</h3>
        {detail.superUsers?.length ? <ul className="rows">{detail.superUsers.map((user, i) => <li key={user.userId ?? i}>
          <span className="avatar" aria-hidden="true"><Icon name="user" size={16} /></span><div className="row-main"><strong>{user.displayName ?? 'Super User'}</strong>{user.userId && <span className="code" title="รหัสบัญชี 8 ตัวแรก">#{shortId(user.userId)}</span>}</div></li>)}</ul>
          : <p className="hint">Core ส่งเฉพาะจำนวน Super User ({detail.activeSuperUserCount} คน) รายชื่อดูได้จากรายการที่ดำเนินการผ่านคอนโซลนี้ด้านล่าง</p>}
        <div className="actions wrap">
          <button className="btn primary" disabled={busy} onClick={() => { setDialogError(''); setDialog({ kind: 'super', action: 'assign', detail }) }}><Icon name="plus" size={16} />{detail.rbacMode === 'legacy' ? 'แต่งตั้ง Super User (สลับใช้ระบบสิทธิ์ใหม่)' : 'แต่งตั้ง Super User'}</button>
          <button className="btn danger-outline" disabled={busy || detail.rbacMode !== 'rbac'} title={detail.rbacMode !== 'rbac' ? 'บริษัทยังใช้ระบบสิทธิ์แบบเดิม ถอนไม่ได้' : undefined} onClick={() => { setDialogError(''); setDialog({ kind: 'super', action: 'revoke', detail }) }}>ถอน Super User</button>
        </div>

        <h3 className="section-title">คำขอของบริษัทนี้</h3>
        {detail.drafts.length ? <ul className="rows draft-rows">{detail.drafts.map((row) => <li key={row.id}>
          <div className="row-main"><div className="row-title"><strong>{operationLabel[row.operation]}</strong><StatusChip status={row.status} /></div>
            <div className="meta">{when(row.createdAt)} · {row.requestedByName}</div></div>
          <button className="btn" onClick={() => { setView('drafts'); void loadDrafts(row.id) }}>ดูสถานะ</button></li>)}</ul>
          : <p className="hint">ยังไม่มีคำขอ</p>}
      </section> : <section className="panel detail">
        {disabled ? <EmptyState icon="alert" title="ยังใช้งานไม่ได้" hint="ส่วนนี้เปิดเมื่อเชื่อมต่อ Core แล้ว" />
          : selected ? <Skeleton rows={5} /> : <EmptyState icon="building" title="เลือกบริษัทจากรายการ" hint="ดูโหมด RBAC จำนวน Super User และสร้างร่างแต่งตั้ง/ถอนได้ที่นี่" />}
      </section>}
    </div>}

    {view === 'drafts' && <div className="split staff-split">
      <section className="panel" aria-label="รายการร่างคำขอ">
        <div className="panel-head"><h2>ร่างคำขอ</h2><button className="btn ghost" onClick={() => void loadDrafts()}><Icon name="refresh" size={16} />โหลดใหม่</button></div>
        {!drafts ? <Skeleton rows={4} /> : drafts.length === 0 ? <EmptyState icon="inbox" title="ยังไม่มีร่างคำขอ" hint="สร้างร่างจากแท็บ “บริษัท”" /> :
          <ul className="company-list">{drafts.map((row) => <li key={row.id}>
            <button aria-pressed={row.id === draftId} onClick={() => void openDraft(row.id)}>
              <strong>{operationLabel[row.operation]}</strong>
              <span className="code">{row.tenantLabel}</span>
              <span><StatusChip status={row.status} /></span>
            </button></li>)}</ul>}
      </section>
      {draft ? <section className="panel detail" aria-label="รายละเอียดคำขอ">
        <div className="detail-head"><div><h2>{operationLabel[draft.operation]}</h2><p className="code">{draft.tenantLabel}</p></div><StatusChip status={draft.status} /></div>
        <Stepper status={draft.status} />
        {draft.lastErrorMessage && ['drafted', 'unconfirmed', 'failed'].includes(draft.status) && <Alert tone="error">{draft.lastErrorCode ? <><b>{codeText(draft.lastErrorCode)}</b> · </> : null}{draft.lastErrorMessage}</Alert>}
        {links?.supersededBy && <div className="callout warn"><Icon name="alert" /><span>ร่างนี้ถูกยกเลิกเพราะเปลี่ยนผู้ใช้เป้าหมาย การอนุมัติของร่างนี้ใช้กับเป้าหมายใหม่ไม่ได้{' '}
          <button type="button" className="btn ghost" onClick={() => void openDraft(links.supersededBy!)}>เปิดร่างใหม่ #{shortId(links.supersededBy)}</button></span></div>}
        {links?.supersedes && ['drafted', 'approved'].includes(draft.status) && <div className="callout"><Icon name="info" /><span>ร่างนี้สร้างแทนร่าง #{shortId(links.supersedes)} หลังเปลี่ยนผู้ใช้เป้าหมาย ต้องได้รับอนุมัติใหม่ที่ Core</span></div>}
        {draft.status === 'unconfirmed' && <div className="callout warn"><Icon name="alert" /><span>ผลจาก Core ยังไม่ชัดเจน (อาจ commit แล้ว) ให้ลองส่งซ้ำด้วยคีย์เดิม Core จะคืนผลเดิมโดยไม่ทำซ้ำ</span></div>}
        {draft.status === 'executed' && draft.result && <div className="callout ok"><Icon name="check" /><span>
          Core ดำเนินการแล้ว{typeof draft.result.tenantCode === 'string' ? ` · รหัสบริษัท ${draft.result.tenantCode}` : ''}{typeof draft.result.rbacRevision === 'number' ? ` · รุ่นข้อมูลสิทธิ์ ${draft.result.rbacRevision}` : ''}</span></div>}
        <Facts items={[
          ['ผู้ขอ', draft.requestedByName],
          ...(draft.operation !== 'create_tenant' && links?.target && links.target.userId === draft.summary.userId ? [['ผู้ใช้เป้าหมาย',
            <span><b>{links.target.displayName ?? 'ไม่มีชื่อที่แสดง'}</b> <span className="code">#{shortId(links.target.userId)}</span></span>] as [string, ReactNode]] : []),
          ['เหตุผล', <span className="note">{draft.reason}</span>],
          ...summaryEntries(draft).map(([name, value]): [string, ReactNode] => [name, <span className="code">{shortValue(value)}</span>]),
          ['รหัสอ้างอิงการอนุมัติ', <span className="code">#{short(draft.approvalId)}</span>],
          ['รหัสอ้างอิงหลักฐานยืนยัน', <span className="code">#{short(draft.confirmationRef)}</span>],
          ['ส่งแล้ว', `${draft.attemptCount} ครั้ง`],
          ['หมดอายุอนุมัติ', when(draft.expiresAt)],
        ]} />
        <details className="fold">
          <summary>รหัสสำหรับตรวจสอบย้อนหลัง (trace)</summary>
          <Facts items={[
            ['รหัสอ้างอิงการอนุมัติ (Approval ID)', <span className="code">{draft.approvalId}</span>],
            ['รหัสอ้างอิงหลักฐานยืนยัน (Confirmation ref)', <span className="code">{draft.confirmationRef}</span>],
            ['คีย์กันส่งซ้ำ (Idempotency-Key)', <span className="code">{draft.idempotencyKey}</span>],
            ['รหัสคำขอที่ Core (requestId)', <span className="code">{draft.coreRequestId ?? '—'}</span>],
            ...(draft.lastErrorCode ? [['รหัสผิดพลาด', <span className="code">{draft.lastErrorCode}</span>] as [string, ReactNode]] : []),
          ]} />
        </details>
        {['drafted', 'approved'].includes(draft.status) && <Handoff draft={draft} handoff={handoff} target={links?.target} />}
        <div className="actions wrap">
          {/* UI-RBAC #7 ยังเป็นร่าง: ปุ่มหลักคือตรวจสถานะอนุมัติ ปุ่มส่งลดน้ำหนักจนกว่าจะอนุมัติแล้ว/ผลไม่ชัดเจน (Core ปฏิเสธถ้ายังไม่อนุมัติ) */}
          {['drafted', 'approved'].includes(draft.status) && <button className={draft.status === 'drafted' ? 'btn primary' : 'btn'} disabled={busy || disabled} onClick={() => void check(draft)}><Icon name="refresh" size={16} />ตรวจสถานะอนุมัติที่ Core</button>}
          {['drafted', 'approved', 'unconfirmed'].includes(draft.status) && <button className={draft.status === 'drafted' ? 'btn ghost' : 'btn primary'} disabled={busy || disabled}
            title={draft.status === 'drafted' ? 'ยังไม่ได้รับอนุมัติ Core จะปฏิเสธจนกว่าผู้อนุมัติอนุมัติ' : undefined}
            onClick={() => { setDialogError(''); setDialog({ kind: 'submit', draft }) }}><Icon name="send" size={16} />{draft.status === 'unconfirmed' ? 'ลองส่งซ้ำ (คีย์เดิม)' : 'ส่งไป Core'}</button>}
          {['drafted', 'approved'].includes(draft.status) && !draft.maybeSent && draft.operation !== 'create_tenant' && draft.tenantId && <button className="btn" disabled={busy || disabled || !links}
            onClick={() => { setDialogError(''); setDialog({ kind: 'retarget', draft, target: links?.target ?? null }) }}><Icon name="user" size={16} />เปลี่ยนผู้ใช้เป้าหมาย</button>}
          {['drafted', 'approved'].includes(draft.status) && !draft.maybeSent && <button className="btn danger-outline" disabled={busy} onClick={() => { setDialogError(''); setDialog({ kind: 'cancel', draft }) }}>ยกเลิกร่าง</button>}
        </div>
        {draft.status === 'drafted' && <p className="hint">ส่งไป Core ได้เมื่อผู้อนุมัติอนุมัติแล้ว กด “ตรวจสถานะอนุมัติที่ Core” ก่อน</p>}
        <h3 className="section-title">ไทม์ไลน์ของคำขอนี้</h3>
        {draftTimeline ? <Timeline rows={draftTimeline} /> : <Skeleton rows={3} />}
      </section> : <section className="panel detail"><EmptyState icon="shield" title="เลือกร่างคำขอ" hint="ดูสถานะ ร่าง → อนุมัติที่ Core → Core ดำเนินการ และส่งไป Core ได้ที่นี่" /></section>}
    </div>}

    {view === 'audit' && <section className="panel" aria-label="ประวัติผู้ให้บริการ">
      <div className="panel-head"><h2>ประวัติผู้ให้บริการ (audit)</h2><span className="meta">เก็บ 365 วัน · แก้ไขไม่ได้</span></div>
      {audit ? <Timeline rows={audit} showDraft /> : <Skeleton rows={5} />}
    </section>}

    {dialog && <ProvisionDialog key={dialog.kind === 'super' ? dialog.detail.tenant.tenantId : dialog.kind === 'create' ? 'create' : dialog.draft.id}
      dialog={dialog} busy={busy} error={dialogError} onClose={() => { setDialog(undefined); setDialogError('') }} onSessionEnd={onSessionEnd}
      onCreate={(body) => void createDraft(body)} onSubmit={(d, body) => void submitDraft(d, body)} onCancel={(d, body) => void cancelDraft(d, body)}
      onRetarget={(d, body) => void retargetDraft(d, body)} />}
  </section>
}

function Reason({ label = 'เหตุผล', hint }: { label?: string, hint: string }) {
  const [length, setLength] = useState(0)
  return <label><span>{label} <span className="req">(จำเป็น)</span></span>
    <textarea name="reason" maxLength={500} rows={3} required onChange={(e) => setLength(e.target.value.length)} />
    <span className="hint split-hint"><span>{hint}</span><span>{length}/500</span></span></label>
}

function ProvisionDialog({ dialog, busy, error, onClose, onCreate, onSubmit, onCancel, onRetarget, onSessionEnd }: {
  dialog: Dialog, busy: boolean, error: string, onClose: () => void, onSessionEnd: () => void,
  onCreate: (body: Record<string, unknown>) => void, onSubmit: (draft: Draft, body: Record<string, unknown>) => void, onCancel: (draft: Draft, body: Record<string, unknown>) => void,
  onRetarget: (draft: Draft, body: Record<string, unknown>) => void,
}) {
  // RBAC-404 ผู้ใช้ที่เลือกจากรายชื่อสมาชิก (ไม่พิมพ์ UUID) ตัวที่แสดงในกล่อง "ผู้ที่เลือก" คือตัวที่ส่งจริง
  const [target, setTarget] = useState<Member>()
  const danger = dialog.kind === 'cancel' || (dialog.kind === 'super' && dialog.action === 'revoke')
  const title = dialog.kind === 'create' ? 'สร้างร่าง: บริษัทใหม่ + Super User คนแรก'
    : dialog.kind === 'super' ? (dialog.action === 'assign' ? 'สร้างร่าง: แต่งตั้ง Super User' : 'สร้างร่าง: ถอน Super User')
      : dialog.kind === 'retarget' ? 'เปลี่ยนผู้ใช้เป้าหมาย (ต้องอนุมัติใหม่)'
        : dialog.kind === 'submit' ? (dialog.draft.status === 'unconfirmed' ? 'ลองส่งซ้ำไป Core' : 'ส่งไป Core') : 'ยกเลิกร่างคำขอ'
  const context = dialog.kind === 'create' ? 'บริษัทใหม่' : dialog.kind === 'super' ? dialog.detail.tenant.companyName : dialog.draft.tenantLabel
  const action = dialog.kind === 'submit' ? 'ส่งไป Core' : dialog.kind === 'cancel' ? 'ยกเลิกร่าง' : dialog.kind === 'retarget' ? 'ยกเลิกร่างนี้และสร้างร่างใหม่' : 'สร้างร่างคำขอ'
  const icon: keyof typeof icons = danger ? 'alert' : dialog.kind === 'submit' ? 'send' : 'check'
  const picking = dialog.kind === 'super' || dialog.kind === 'retarget'

  function submit(event: FormEvent<HTMLFormElement>) {
    const values = formValues(event)
    if (dialog.kind === 'create') onCreate({ operation: 'create_tenant', ...values })
    else if (dialog.kind === 'super') {
      if (!target) return
      onCreate({
        operation: dialog.action === 'assign' ? 'assign_super_user' : 'revoke_super_user', tenantId: dialog.detail.tenant.tenantId,
        expectedRbacRevision: dialog.detail.rbacRevision, userId: target.userId, confirmationRef: values.confirmationRef, reason: values.reason,
      })
    } else if (dialog.kind === 'retarget') {
      if (!target) return
      onRetarget(dialog.draft, { userId: target.userId, confirmationRef: values.confirmationRef, reason: values.reason })
    } else if (dialog.kind === 'submit') onSubmit(dialog.draft, { confirm: true, reason: values.reason })
    else onCancel(dialog.draft, { reason: values.reason })
  }

  return <dialog ref={(element) => { if (element && !element.open) element.showModal() }} onCancel={(event) => {
    event.preventDefault()
    if (!busy) onClose()
  }} aria-labelledby="provision-title" aria-describedby="provision-context">
    <form onSubmit={submit}>
      <div className="dialog-head">
        <span className={danger ? 'dialog-icon danger' : 'dialog-icon'}><Icon name={icon} size={20} /></span>
        <div><h2 id="provision-title">{title}</h2><p id="provision-context" className="dialog-context"><b>{context}</b></p></div>
      </div>

      {dialog.kind === 'create' && <>
        <div className="callout"><Icon name="info" /><span>บริษัทใหม่ไม่มีสิทธิ์โมดูลเสริมตั้งต้น และใช้ระบบสิทธิ์ใหม่ (RBAC) ตั้งแต่เริ่ม ต้องมีผู้อนุมัติที่ลงทะเบียนไว้ใน Core อนุมัติก่อนจึงสร้างได้</span></div>
        <label><span>ชื่อบริษัท <span className="req">(จำเป็น)</span></span><input name="companyName" required maxLength={200} /></label>
        <div className="field-row">
          <label>เลขประจำตัวผู้เสียภาษี<input name="taxId" inputMode="numeric" pattern="\d{13}" maxLength={13} title="ตัวเลข 13 หลัก" /><span className="hint">ไม่บังคับ · 13 หลัก</span></label>
          <label>อัตรา VAT (%)<input name="vatRate" required defaultValue="7" inputMode="decimal" pattern="\d{1,3}(\.\d{1,2})?" title="0–100 ทศนิยมไม่เกินสองตำแหน่ง" /></label>
        </div>
        <label><span>บัญชี Core ของ Super User คนแรก <span className="req">(จำเป็น)</span></span><input name="initialSuperUserId" required pattern={uuidPattern} placeholder="UUID ของบัญชี Core ที่ยืนยันแล้ว" title="UUID" />
          <span className="hint">บริษัทใหม่ยังไม่มีรายชื่อสมาชิกให้เลือก และคอนโซลค้นบัญชีลูกค้าทั้งแพลตฟอร์มไม่ได้ ใช้รหัสบัญชีที่เจ้าของบริษัทยืนยันมาเป็นลายลักษณ์อักษร (วิธีผูกด้วยรหัสอ้างอิงรออนุมัติ RBAC-404.3)</span></label>
      </>}

      {dialog.kind === 'super' && <>
        {dialog.action === 'assign' && dialog.detail.rbacMode === 'legacy' && <div className="callout warn"><Icon name="alert" /><span>บริษัทนี้ยังใช้ระบบสิทธิ์แบบเดิม การแต่งตั้งครั้งแรกคือ <b>การสลับใช้ระบบสิทธิ์ใหม่</b> ต้องผ่านการเทียบสิทธิ์เก่า-ใหม่และเจ้าของบริษัทรับรองก่อน Core จะปฏิเสธถ้ายังไม่พร้อม</span></div>}
        {dialog.action === 'revoke' && <div className="callout warn"><Icon name="alert" /><span>ถอนแล้วต้องเหลือ Super User ที่ใช้งานได้อย่างน้อยหนึ่งคน สมาชิกและบทบาทอื่นของผู้ใช้ยังคงอยู่</span></div>}
        <Facts items={[['ระบบสิทธิ์', <ModeChip mode={dialog.detail.rbacMode} />], ['รุ่นข้อมูลสิทธิ์ที่คาดไว้', <span className="code">{dialog.detail.rbacRevision}</span>]]} />
        <MemberPicker tenantId={dialog.detail.tenant.tenantId} companyName={dialog.detail.tenant.companyName}
          operation={dialog.action === 'assign' ? 'assign_super_user' : 'revoke_super_user'} value={target} onChange={setTarget} onSessionEnd={onSessionEnd} />
      </>}

      {dialog.kind === 'retarget' && <>
        <div className="callout warn"><Icon name="alert" /><span>การอนุมัติผูกกับผู้ใช้เป้าหมายเดิม จึง<b>ใช้กับคนใหม่ไม่ได้</b> ระบบจะยกเลิกร่างนี้และสร้างร่างใหม่ (รหัสอ้างอิงการอนุมัติและคีย์กันส่งซ้ำใหม่) ต้องส่งให้ผู้อนุมัติอนุมัติใหม่ที่ Core และแจ้งเพิกถอนการอนุมัติเดิม (ถ้ามี)</span></div>
        <Facts items={[
          ['รายการ', operationLabel[dialog.draft.operation]],
          ['เป้าหมายเดิม', dialog.target ? <span>{dialog.target.displayName ?? 'ไม่มีชื่อที่แสดง'} <span className="code">#{shortId(dialog.target.userId)}</span></span> : <span className="code">{shortValue(String(dialog.draft.summary.userId))}</span>],
        ]} />
        <MemberPicker tenantId={dialog.draft.tenantId!} companyName={dialog.draft.tenantLabel} operation={dialog.draft.operation as 'assign_super_user' | 'revoke_super_user'}
          current={String(dialog.draft.summary.userId)} value={target} onChange={setTarget} onSessionEnd={onSessionEnd} />
      </>}

      {(dialog.kind === 'create' || picking) && <>
        <label><span>รหัสอ้างอิงหลักฐานยืนยัน <span className="req">(จำเป็น)</span></span><input name="confirmationRef" required pattern={uuidPattern} placeholder="UUID จากทะเบียนอนุมัติของ Core" title="UUID" />
          <span className="hint">{dialog.kind === 'retarget' ? 'หลักฐานต้องระบุผู้ใช้คนใหม่ ห้ามใช้รหัสของร่างเดิม' : 'อ้างหลักฐานจากเจ้าของบริษัทลูกค้า ไม่ใส่ข้อมูลอ่อนไหวในช่องเหตุผล'}</span></label>
        <Reason hint="เหตุผลทางธุรกิจ (ไม่ใส่ข้อมูลอ่อนไหว ใช้รหัสอ้างอิงแทน)" />
        <p className="hint">ขั้นนี้สร้างเพียงร่างและยังไม่ส่งอะไรไป Core ระบบสร้างรหัสอ้างอิงการอนุมัติและคีย์กันส่งซ้ำใหม่ให้ แล้วคุณส่งรายละเอียดให้ผู้อนุมัติ</p>
      </>}

      {dialog.kind === 'submit' && <>
        <Facts items={[['รายการ', operationLabel[dialog.draft.operation]], ['บริษัท', dialog.draft.tenantLabel], ['เหตุผลของร่าง', <span className="note">{dialog.draft.reason}</span>], ['ส่งแล้ว', `${dialog.draft.attemptCount} ครั้ง`]]} />
        {dialog.draft.status === 'unconfirmed' && <div className="callout"><Icon name="info" /><span>ส่งซ้ำด้วยคีย์กันส่งซ้ำเดิม ถ้า Core ทำสำเร็จไปแล้วจะคืนผลเดิม ไม่สร้างซ้ำ</span></div>}
        <Reason label="เหตุผลที่ส่งตอนนี้" hint="บันทึกใน audit ผู้ให้บริการ" />
        <label className="check"><input type="checkbox" required /><span>ฉันตรวจรายละเอียดแล้ว และผู้อนุมัติ (คนละคนกับฉัน) อนุมัติรายการนี้ใน Core แล้ว</span></label>
      </>}

      {dialog.kind === 'cancel' && <>
        <p className="hint">ยกเลิกเฉพาะร่างฝั่งคอนโซล หากผู้อนุมัติอนุมัติไปแล้ว ให้แจ้งเพิกถอนที่ Core</p>
        <Reason hint="บันทึกใน audit ผู้ให้บริการ" />
      </>}

      {error && <Alert tone="error">{error}</Alert>}
      <div className="actions end">
        <button type="button" className="btn" disabled={busy} onClick={onClose}>ปิด</button>
        <button className={danger ? 'btn danger' : 'btn primary'} disabled={busy || (picking && !target)} title={picking && !target ? 'เลือกผู้ใช้จากรายชื่อก่อน' : undefined}>{busy ? 'กำลังดำเนินการ…' : action}</button>
      </div>
    </form>
  </dialog>
}
