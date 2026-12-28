import { audit, hasPermission, type Staff } from './auth.ts'
import { CoreTransportError, safeCode, safeRequestId, type CoreResult } from './core-client.ts'
import { HttpError } from './input.ts'
import type { Context } from './provisioning.ts'
import { client, safeText, viaCore } from './support.ts'

// SVC-OPS-1229 แพ็ก 3 สถานะระบบ เตือนก่อนล่ม และค้นข้อผิดพลาดของระบบ (docs/plan/artifact/SVC-OPS-1229/PACK-3.md ใน repo หลัก)
// - ตรวจ (อ่านอย่างเดียว): การเชื่อมต่อ Core (แยกเหตุ) · กุญแจค้นหา · ขั้น schema เทียบโค้ด · ใบรับรอง client/server/CA · งาน retention/สำรอง
// - เกณฑ์: ใบรับรองเหลือ < 14 วัน = เตือน, < 3 วัน = แดง · retention สำเร็จล่าสุด > 26 ชม. = เตือน · สำรองสำเร็จล่าสุด > 7 วัน = เตือน
// - ไม่มีการกระทำ infra ใด ๆ (migrate, deploy, หมุนใบรับรอง, กู้คืน) แสดงสถานะและอ้างอิงหัวข้อใน runbook เท่านั้น (E11)
// - ไม่เก็บ/ไม่ log ใบรับรอง พาธไฟล์ token หรือ body ของ Core

export type Level = 'ok' | 'warn' | 'error' | 'unknown'
export type OpsCheck = { key: string, level: Level, title: string, detail: string, runbook: string | null }

export const opsThresholds = { certWarnDays: 14, certErrorDays: 3, retentionHours: 26, backupDays: 7 } as const
// อ้างอิงขั้นตอนใน dooldoo/docs/plan/release/runbook.md (ข้อความอย่างเดียว ไม่มีปุ่มสั่ง)
export const runbookRefs = {
  connection: 'คู่มือ deploy หัวข้อ 3 (systemd) และ 5.2 (ตรวจหลัง deploy)',
  searchKey: 'คู่มือ deploy หัวข้อ 1.2.1 กุญแจลายนิ้วมือคำค้น',
  schema: 'คู่มือ deploy หัวข้อ 5.1 migrate ฐานข้อมูล (ทำในช่วงปล่อยรุ่นหลังสำรองเท่านั้น)',
  cert: 'คู่มือ deploy หัวข้อ 5.5 หมุนใบรับรอง',
  retention: 'คู่มือ deploy หัวข้อ 5.4 งานรายวัน',
  backup: 'คู่มือ deploy หัวข้อ 1.3 สำรองข้อมูล',
} as const

const DAY = 86_400_000
const HOUR = 3_600_000
const control = /[\u0000-\u001f\u007f]/
const when = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : null
const call = (ctx: Context) => ({ sessionToken: ctx.token })

export const canReadErrors = (staff: Staff) => staff.role === 'owner' || hasPermission(staff, 'support') || hasPermission(staff, 'customer_admin')

// ---------- เหตุที่เชื่อมต่อ Core ไม่ได้ ----------

// ข้อความไทยที่บอกเหตุจริง (ไม่ใช่ "เชื่อมต่อไม่ได้" รวม ๆ) จากรหัสของ socket/TLS · ไม่มีรายละเอียดภายใน
export function transportMessage(err: unknown) {
  if (!(err instanceof CoreTransportError)) return 'เชื่อมต่อ Core ไม่ได้'
  if (err.code === 'TIMEOUT') return 'Core ตอบช้าเกินกำหนด'
  if (err.code === 'CONFIG') return 'อ่านใบรับรองของ Service ไม่ได้ ตรวจไฟล์และสิทธิ์ไฟล์'
  if (err.code === 'BAD_RESPONSE') return 'คำตอบจาก Core ไม่ถูกต้อง'
  switch (err.reason) {
    case 'REFUSED': return 'Core ไม่ได้เปิดรับการเชื่อมต่อภายใน (โปรเซสหยุดหรือยังไม่เปิด เช่น ฐานข้อมูลยังไม่ migrate ถึงโค้ดรุ่นนี้ Core จะไม่เริ่มทำงาน)'
    case 'SERVER_CERT_EXPIRED': return 'ใบรับรองของ Core หมดอายุหรือยังไม่ถึงวันเริ่มใช้'
    case 'SERVER_CERT_UNTRUSTED': return 'ใบรับรองของ Core ไม่ตรงกับ CA หรือชื่อที่ Service เชื่อถือ'
    case 'CLIENT_CERT_REJECTED': return 'Core ไม่ยอมรับใบรับรองของ Service (หมดอายุ ถูกเพิกถอน หรือออกจาก CA อื่น)'
    case 'RESET': return 'Core ตัดการเชื่อมต่อระหว่างจับมือ TLS (มักเกิดจาก Core ไม่ยอมรับใบรับรองของ Service)'
    default: return 'เชื่อมต่อ Core ไม่ได้'
  }
}

// คำตอบที่ไม่ใช่ 200 ของ /admin/system
export function refusalMessage(result: CoreResult) {
  const code = safeCode(result.body.code)
  if (result.status === 503 && code === 'SEARCH_KEY_MISSING') return 'ยังไม่ได้ตั้งกุญแจค้นหา Core จึงปิดการเชื่อมต่อภายในไว้'
  const message = safeText(result.body.error) || 'Core ปฏิเสธคำขอ'
  return `${message} (${result.status}${code ? ` ${code}` : ''})`
}

// ---------- เรียก /admin/system (แคชสั้น ๆ ให้ภาพรวม/หน้าสถานะ/สิ่งที่ต้องทำ ใช้ผลเดียวกัน) ----------

type Fetched = { result: CoreResult } | { error: unknown }
// แคชต่อ session (token) ผลของเจ้าหน้าที่คนหนึ่งไม่ใช้กับอีกคน
let cache: { at: number, token: string, value: Promise<Fetched> } | null = null
const CACHE_MS = 5_000

export function clearOpsCache() {
  cache = null
}

async function fetchSystem(ctx: Context): Promise<Fetched> {
  const core = ctx.core.client
  if (!core) return { error: new CoreTransportError('CONFIG', 'ยังไม่ได้เชื่อมต่อ Core') }
  const now = Date.now()
  if (!cache || cache.token !== ctx.token || now - cache.at > CACHE_MS) {
    cache = { at: now, token: ctx.token, value: core.adminSystem(call(ctx)).then((result) => ({ result }), (error: unknown) => ({ error })) }
  }
  return cache.value
}

// ผู้เรียกเดิม (console.ts systemStatus) ได้ CoreResult หรือ throw แบบเดียวกับ client.adminSystem
export async function coreSystem(ctx: Context): Promise<CoreResult> {
  const fetched = await fetchSystem(ctx)
  if ('error' in fetched) throw fetched.error
  return fetched.result
}

// ---------- ประเมินผล (ฟังก์ชันบริสุทธิ์ ทดสอบได้) ----------

export type OpsInput = {
  now: number
  configured: boolean
  configReason?: string
  clientCertExpiresAt: string | null
  core: { body: Record<string, any> } | { status: number, code?: string, message: string } | { transport: string, reason?: string }
}

function certCheck(key: string, title: string, expiresAt: string | null, now: number, missing: string): OpsCheck {
  if (!expiresAt) return { key, level: 'unknown', title, detail: missing, runbook: runbookRefs.cert }
  const ms = Date.parse(expiresAt) - now
  const date = new Date(expiresAt).toLocaleDateString('th-TH', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'Asia/Bangkok' })
  if (ms <= 0) return { key, level: 'error', title: `${title}หมดอายุแล้ว`, detail: `หมดอายุเมื่อ ${date}`, runbook: runbookRefs.cert }
  const days = Math.floor(ms / DAY)
  const left = days >= 1 ? `เหลือ ${days} วัน` : `เหลือ ${Math.max(1, Math.floor(ms / HOUR))} ชั่วโมง`
  if (ms < opsThresholds.certErrorDays * DAY) return { key, level: 'error', title: `${title}ใกล้หมดอายุมาก (${left})`, detail: `หมดอายุ ${date} หมุนใบทันที`, runbook: runbookRefs.cert }
  if (ms < opsThresholds.certWarnDays * DAY) return { key, level: 'warn', title: `${title}ใกล้หมดอายุ (${left})`, detail: `หมดอายุ ${date} ควรหมุนใบก่อนเหลือ ${opsThresholds.certErrorDays} วัน`, runbook: runbookRefs.cert }
  return { key, level: 'ok', title, detail: `${left} (หมดอายุ ${date})`, runbook: null }
}

function jobCheck(key: 'retention' | 'backup', job: Record<string, any> | null | undefined, now: number): OpsCheck {
  const title = key === 'retention' ? 'งานล้างข้อมูลรายวัน' : 'การสำรองฐานข้อมูล'
  const limitMs = key === 'retention' ? opsThresholds.retentionHours * HOUR : opsThresholds.backupDays * DAY
  const limitText = key === 'retention' ? `${opsThresholds.retentionHours} ชั่วโมง` : `${opsThresholds.backupDays} วัน`
  const runbook = runbookRefs[key]
  if (job === undefined) return { key, level: 'unknown', title, detail: 'ยังตรวจไม่ได้', runbook }
  if (job === null) return { key, level: 'unknown', title, detail: 'ฐานข้อมูลยังไม่มีตารางบันทึกการรัน', runbook }
  const lastOkAt = when(job.lastOkAt)
  const lastRunAt = when(job.lastRunAt)
  const detailText = safeText(job.lastDetail, 200)
  const failedLast = job.lastOk === false && lastRunAt
  if (!lastOkAt) {
    return { key, level: 'warn', title: `${title}ยังไม่มีบันทึกว่าสำเร็จ`, detail: failedLast ? `รันล่าสุดล้ม${detailText ? `: ${detailText}` : ''}` : 'ยังไม่เคยบันทึกผลการรัน ตรวจว่าตั้งงานตามคู่มือแล้ว', runbook }
  }
  const age = now - Date.parse(lastOkAt)
  const hours = Math.floor(age / HOUR)
  const ageText = hours < 48 ? `${hours} ชั่วโมงก่อน` : `${Math.floor(age / DAY)} วันก่อน`
  if (age > limitMs) return { key, level: 'warn', title: `${title}ไม่ได้สำเร็จเกิน ${limitText}`, detail: `สำเร็จครั้งล่าสุด ${ageText}${failedLast ? ' · รันล่าสุดล้ม' : ''}`, runbook }
  if (failedLast && Date.parse(lastRunAt!) > Date.parse(lastOkAt)) return { key, level: 'warn', title: `${title}รันล่าสุดล้ม`, detail: `${detailText || 'ไม่มีรายละเอียด'} · สำเร็จครั้งล่าสุด ${ageText}`, runbook }
  return { key, level: 'ok', title, detail: `สำเร็จครั้งล่าสุด ${ageText}${detailText ? ` · ${detailText}` : ''}`, runbook: null }
}

export function evaluate(input: OpsInput): OpsCheck[] {
  const { now } = input
  const checks: OpsCheck[] = []
  const core = input.core
  const body = 'body' in core ? core.body : null
  // 1) การเชื่อมต่อ
  if (!input.configured) {
    checks.push({ key: 'connection', level: 'warn', title: 'ยังไม่ได้ตั้งค่าการเชื่อมต่อ Core', detail: safeText(input.configReason) || 'ตั้ง env ของ Core ใน Service ตาม README', runbook: runbookRefs.connection })
  } else if (body) {
    checks.push({ key: 'connection', level: 'ok', title: 'เชื่อมต่อ Core', detail: 'ปกติ', runbook: null })
  } else if ('code' in core && core.code === 'SEARCH_KEY_MISSING') {
    // Core ตอบได้ (ผ่าน mTLS) แต่ปิดการเชื่อมต่อภายในเพราะยังไม่ได้ตั้งกุญแจ = ไม่ใช่ปัญหาการเชื่อมต่อ
    checks.push({ key: 'connection', level: 'ok', title: 'เชื่อมต่อ Core', detail: 'ติดต่อได้ (ใบรับรองผ่าน) แต่ Core ปิดการใช้งานภายในไว้', runbook: null })
  } else {
    const detail = 'transport' in core ? core.transport : 'message' in core ? core.message : 'Core ไม่ตอบ'
    checks.push({ key: 'connection', level: 'error', title: 'เชื่อมต่อ Core ไม่ได้', detail, runbook: runbookRefs.connection })
  }
  // 2) กุญแจค้นหา
  if (body) checks.push({ key: 'search_key', level: 'ok', title: 'กุญแจค้นหา', detail: 'ตั้งแล้ว', runbook: null })
  else if ('code' in core && core.code === 'SEARCH_KEY_MISSING') {
    checks.push({ key: 'search_key', level: 'error', title: 'ยังไม่ได้ตั้งกุญแจค้นหา', detail: 'Core ปิดการเชื่อมต่อภายในจนกว่าจะตั้งกุญแจแล้วเริ่ม Core ใหม่ ฟีเจอร์ที่ใช้ Core ทั้งหมดใช้ไม่ได้ชั่วคราว', runbook: runbookRefs.searchKey })
  } else checks.push({ key: 'search_key', level: 'unknown', title: 'กุญแจค้นหา', detail: 'ยังตรวจไม่ได้ (ติดต่อ Core ไม่ได้)', runbook: null })
  // 3) ขั้น schema เทียบโค้ด (Core ใช้ src/schema-check.ts เดิม)
  const schema = body?.schema
  if (schema?.ok === true) checks.push({ key: 'schema', level: 'ok', title: 'ขั้นฐานข้อมูลตรงกับโค้ด', detail: `ขั้นที่โค้ดต้องการ ${safeText(schema.requiredStep, 10) || '–'}`, runbook: null })
  else if (schema?.ok === false) {
    const missing = Array.isArray(schema.missing) ? schema.missing.map((item: unknown) => safeText(item, 80)).filter(Boolean).slice(0, 5) : []
    const more = typeof schema.missingCount === 'number' && schema.missingCount > missing.length ? ` และอีก ${schema.missingCount - missing.length} รายการ` : ''
    checks.push({ key: 'schema', level: 'error', title: 'ขั้นฐานข้อมูลต่ำกว่าโค้ด', detail: `โค้ดต้องการขั้น ${safeText(schema.requiredStep, 10) || '–'} ฐานยังขาด ${missing.join(', ') || 'บางรายการ'}${more} · Core จะเริ่มใหม่ไม่ได้จนกว่าจะ migrate`, runbook: runbookRefs.schema })
  } else checks.push({ key: 'schema', level: 'unknown', title: 'ขั้นฐานข้อมูล', detail: body ? 'Core รุ่นนี้ยังไม่รายงาน' : 'ยังตรวจไม่ได้', runbook: null })
  // 4) ใบรับรอง
  checks.push(certCheck('cert_client', 'ใบรับรองของ Service ', input.clientCertExpiresAt, now, 'ยังไม่ได้ตั้งค่าใบรับรอง หรืออ่านไฟล์ไม่ได้'))
  const serverExpired = 'reason' in core && core.reason === 'SERVER_CERT_EXPIRED'
  if (serverExpired) checks.push({ key: 'cert_server', level: 'error', title: 'ใบรับรองของ Core หมดอายุแล้ว', detail: 'Service ปฏิเสธการเชื่อมต่อเพราะใบของ Core หมดอายุ', runbook: runbookRefs.cert })
  else checks.push(certCheck('cert_server', 'ใบรับรองของ Core ', when(body?.tls?.serverCertExpiresAt), now, body ? 'Core รุ่นนี้ยังไม่รายงาน' : 'ยังตรวจไม่ได้'))
  checks.push(certCheck('cert_ca', 'ใบ CA ที่ Core ใช้ตรวจ Service ', when(body?.tls?.clientCaExpiresAt), now, body ? 'Core รุ่นนี้ยังไม่รายงาน' : 'ยังตรวจไม่ได้'))
  // 5) งานประจำ
  const jobs = body ? (body.jobs === null ? null : body.jobs ?? undefined) : undefined
  checks.push(jobCheck('retention', jobs === null ? null : jobs?.retention, now))
  checks.push(jobCheck('backup', jobs === null ? null : jobs?.backup, now))
  return checks
}

async function inputOf(ctx: Context): Promise<{ input: OpsInput, body: Record<string, any> | null }> {
  const now = Date.now()
  const coreClient = ctx.core.client
  const clientCertExpiresAt = when(coreClient?.certificateExpiry() ?? null)
  if (!coreClient) {
    return { input: { now, configured: false, configReason: 'reason' in ctx.core && typeof ctx.core.reason === 'string' ? ctx.core.reason : undefined, clientCertExpiresAt, core: { transport: 'ยังไม่ได้เชื่อมต่อ Core' } }, body: null }
  }
  const fetched = await fetchSystem(ctx)
  if ('error' in fetched) {
    const err = fetched.error
    return { input: { now, configured: true, clientCertExpiresAt, core: { transport: transportMessage(err), reason: err instanceof CoreTransportError ? err.reason : undefined } }, body: null }
  }
  const { result } = fetched
  if (result.status !== 200) {
    return { input: { now, configured: true, clientCertExpiresAt, core: { status: result.status, code: safeCode(result.body.code), message: refusalMessage(result) } }, body: null }
  }
  return { input: { now, configured: true, clientCertExpiresAt, core: { body: result.body } }, body: result.body }
}

export async function opsStatus(ctx: Context) {
  const { input, body } = await inputOf(ctx)
  const checks = evaluate(input)
  const errors = body?.errors && typeof body.errors.last24h === 'number' ? { last24h: body.errors.last24h, lastAt: when(body.errors.lastAt) } : null
  return { checks, errors, canReadErrors: canReadErrors(ctx.staff), thresholds: opsThresholds, checkedAt: new Date(input.now).toISOString() }
}

// "สิ่งที่ต้องทำ" ของภาพรวม: เฉพาะรายการเตือน/แดง (Core ยังไม่ได้ตั้งค่าใน env = ไม่ขึ้น เพราะหน้าภาพรวมแจ้งอยู่แล้ว)
export async function opsTodo(ctx: Context) {
  if (!ctx.core.client) return []
  try {
    const { checks } = await opsStatus(ctx)
    return checks.filter((check) => check.level === 'error' || check.level === 'warn')
      .sort((a, b) => (a.level === b.level ? 0 : a.level === 'error' ? -1 : 1))
      .map((check) => ({ key: `ops_${check.key}`, count: 1, label: check.title, href: '#/system', level: check.level }))
  } catch {
    return []
  }
}

// ---------- ค้นข้อผิดพลาดของระบบ (อ่านอย่างเดียว ผ่าน Core) ----------

function param(params: URLSearchParams, key: string, max: number, pattern: RegExp, label: string) {
  if (params.getAll(key).length > 1) throw new HttpError('พารามิเตอร์ซ้ำ')
  const value = (params.get(key) ?? '').trim()
  if (!value) return undefined
  if (value.length > max || control.test(value) || !pattern.test(value)) throw new HttpError(`${label}ไม่ถูกต้อง`)
  return value
}

export async function searchErrors(ctx: Context, params: URLSearchParams) {
  if (!canReadErrors(ctx.staff)) throw new HttpError('ไม่มีสิทธิ์ค้นข้อผิดพลาดของระบบ', 403)
  for (const key of params.keys()) if (!['requestId', 'tenant', 'from', 'to', 'cursor'].includes(key)) throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
  const query = {
    requestId: param(params, 'requestId', 80, /^[A-Za-z0-9_.:-]+$/, 'เลขอ้างอิงคำขอ'),
    tenant: param(params, 'tenant', 36, /^(?:C[0-9]{6}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i, 'รหัสบริษัท'),
    from: param(params, 'from', 40, /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/, 'เวลาเริ่ม'),
    to: param(params, 'to', 40, /^\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2})?)?$/, 'เวลาสิ้นสุด'),
    cursor: param(params, 'cursor', 120, /^[A-Za-z0-9_-]+$/, 'หน้าถัดไป'),
    limit: '50',
  }
  const result = await viaCore(() => client(ctx).adminErrors(call(ctx), query))
  const body = result.body as Record<string, any>
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 100).map((item: Record<string, unknown>) => ({
    requestId: safeRequestId(item.requestId) ?? null,
    occurredAt: when(item.occurredAt),
    source: item.source === 'internal' ? 'internal' : 'public',
    method: typeof item.method === 'string' && /^[A-Z]{1,10}$/.test(item.method) ? item.method : null,
    route: safeText(item.route, 300) || null,
    status: typeof item.status === 'number' && item.status >= 500 && item.status <= 599 ? item.status : null,
    tenantCode: typeof item.tenantCode === 'string' && /^C[0-9]{6}$/.test(item.tenantCode) ? item.tenantCode : null,
    companyName: safeText(item.companyName, 200) || null,
    errorKind: safeText(item.errorKind, 60) || null,
    errorCode: safeCode(item.errorCode) ?? (typeof item.errorCode === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(item.errorCode) ? item.errorCode : null),
    message: safeText(item.message, 200) || null,
  }))
  const nextCursor = typeof body.nextCursor === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(body.nextCursor) ? body.nextCursor : null
  // audit ฝั่ง Service (E4) เก็บเงื่อนไข จำนวนที่พบ และ requestId ของ Core ที่บันทึกการค้นไว้
  await audit(ctx.db, ctx.staff, 'ops.error_search', {
    requestId: query.requestId ?? null, tenant: query.tenant ?? null, from: query.from ?? null, to: query.to ?? null,
    page: query.cursor ? 'next' : 'first', found: items.length, coreRequestId: result.requestId ?? null,
  })
  return { items, nextCursor, range: { from: when(body.range?.from), to: when(body.range?.to) } }
}

export async function opsGet(ctx: Context, path: string, params: URLSearchParams) {
  if (path === '/api/ops/status') {
    if ([...params.keys()].length) throw new HttpError('มีพารามิเตอร์ที่ไม่อนุญาต')
    return opsStatus(ctx)
  }
  if (path === '/api/ops/errors') return searchErrors(ctx, params)
  return undefined
}
