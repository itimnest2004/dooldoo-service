import { X509Certificate } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { Agent, request, type RequestOptions } from 'node:https'
import { checkMaterialFile, KeyFileError, realHost, type PermissionHost } from './key-file.ts'

// ไคลเอนต์ HTTP ภายในไป Core ตาม RBAC-10 ข้อ 3: mTLS บน loopback ปลายทางคงที่ ปิด redirect
// ห้าม log ใบรับรอง private key token หรือ body ทุกกรณี log ได้เพียงชื่อ operation สถานะ รหัส error และ requestId

export const coreEnvNames = {
  url: 'DOOLDOO_CORE_INTERNAL_URL',
  cert: 'DOOLDOO_CORE_CLIENT_CERT',
  key: 'DOOLDOO_CORE_CLIENT_KEY',
  ca: 'DOOLDOO_CORE_CA',
} as const

export const notConnectedMessage = 'ยังไม่ได้เชื่อมต่อ Core'
const basePath = '/internal/v1'
const maxResponse = 1024 * 1024
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const loopback = new Set(['127.0.0.1', '[::1]', 'localhost'])
const requestIdPattern = /^[\w.:-]{1,80}$/
const codePattern = /^[A-Z0-9_]{1,60}$/

// ค่าจาก Core ที่จะเข้า log/DB/หน้าจอ ต้องเป็นรูปแบบคงที่ กัน log injection (ขึ้นบรรทัดใหม่/อักขระควบคุม)
export function safeRequestId(value: unknown) {
  return typeof value === 'string' && requestIdPattern.test(value) ? value : undefined
}
export function safeCode(value: unknown) {
  return typeof value === 'string' && codePattern.test(value) ? value : undefined
}

export type CoreLog = (entry: { operation: string, status?: number, code?: string, requestId?: string, ms: number }) => void
export type CoreResult = {
  status: number
  body: Record<string, unknown>
  replay: boolean
  requestId?: string
}
export type TransportCode = 'TIMEOUT' | 'NETWORK' | 'CONFIG' | 'BAD_RESPONSE'

// SVC-OPS-1229 แพ็ก 3 เหตุของการเชื่อมต่อล้ม (แยกจาก code เดิมเพื่อไม่กระทบผู้เรียกเดิม) ใช้บอกเหตุในหน้าสถานะระบบ
export type TransportReason = 'REFUSED' | 'SERVER_CERT_EXPIRED' | 'SERVER_CERT_UNTRUSTED' | 'CLIENT_CERT_REJECTED' | 'RESET' | 'OTHER'

export class CoreTransportError extends Error {
  readonly code: TransportCode
  readonly reason: TransportReason | undefined

  constructor(code: TransportCode, message: string, reason?: TransportReason) {
    super(message)
    this.code = code
    this.reason = reason
  }
}

// SVC-OPS-1229 แพ็ก 3 จัดกลุ่มรหัส error ของ socket/TLS จาก Node (ไม่เก็บข้อความ/ใบรับรอง เฉพาะรหัส)
export function transportReasonOf(err: unknown): TransportReason {
  const code = typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : ''
  if (code === 'ECONNREFUSED') return 'REFUSED'
  if (code === 'CERT_HAS_EXPIRED' || code === 'CERT_NOT_YET_VALID') return 'SERVER_CERT_EXPIRED'
  if (['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'UNABLE_TO_GET_ISSUER_CERT', 'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_SIGNATURE_FAILURE'].includes(code)) return 'SERVER_CERT_UNTRUSTED'
  if (/^ERR_SSL_(SSLV3|TLSV1|TLSV13)_ALERT_(BAD_CERTIFICATE|CERTIFICATE_EXPIRED|CERTIFICATE_REVOKED|UNKNOWN_CA|CERTIFICATE_REQUIRED|CERTIFICATE_UNKNOWN|UNSUPPORTED_CERTIFICATE|ACCESS_DENIED)$/.test(code)) return 'CLIENT_CERT_REJECTED'
  if (code === 'ECONNRESET' || code === 'EPIPE') return 'RESET'
  return 'OTHER'
}

export type CoreCall = { sessionToken: string, timeoutMs?: number }
export type ListQuery = { q?: string, cursor?: string, limit?: number }

export type CoreSetup = { client: CoreClient, missing: [] } | { client?: undefined, missing: string[], reason: string }

const defaultLog: CoreLog = ({ operation, status, code, requestId, ms }) => {
  console.info(`core operation=${operation} status=${status ?? '-'} code=${code ?? '-'} requestId=${requestId ?? '-'} ms=${ms}`)
}

function validUrl(value: string) {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return undefined
  }
  const plainPath = url.pathname === '/' || url.pathname === ''
  if (url.protocol !== 'https:' || !loopback.has(url.hostname) || url.username || url.password || url.search || url.hash || !plainPath) return undefined
  return url
}

function loadAgent(paths: { cert: string, key: string, ca: string }, servername: string | undefined) {
  return new Agent({
    cert: readFileSync(paths.cert),
    key: readFileSync(paths.key),
    ca: readFileSync(paths.ca),
    rejectUnauthorized: true,
    keepAlive: false, // ไม่เก็บ connection ค้าง เพื่อให้การหมุน/เพิกถอนใบรับรองมีผลทุกคำขอ
    ...(servername ? { servername } : {}),
  })
}

// อ่านค่าตั้งต้นจาก env ถ้าขาดหรือไม่ถูกต้อง ฟีเจอร์ปิดและหน้าจอแสดง "ยังไม่ได้เชื่อมต่อ Core"
// RBAC-902 L-8 ไฟล์กุญแจ/ใบรับรองที่สิทธิ์ไม่ผ่านนโยบาย (ดู key-file.ts) ถูกปฏิเสธก่อนโหลด reason บอกสาเหตุโดยไม่มีเนื้อหาไฟล์
export function coreFromEnv(env: NodeJS.ProcessEnv = process.env, log: CoreLog = defaultLog, host?: PermissionHost): CoreSetup {
  const missing = (Object.values(coreEnvNames)).filter((name) => !env[name]?.trim())
  if (missing.length) return { missing, reason: 'ยังไม่ได้ตั้งค่า env ของ Core' }
  const url = validUrl(env[coreEnvNames.url]!.trim())
  if (!url) return { missing: [coreEnvNames.url], reason: 'DOOLDOO_CORE_INTERNAL_URL ต้องเป็น https บน loopback เท่านั้น' }
  const material = [coreEnvNames.cert, coreEnvNames.key, coreEnvNames.ca]
  try {
    const client = new CoreClient({
      url, cert: env[coreEnvNames.cert]!.trim(), key: env[coreEnvNames.key]!.trim(), ca: env[coreEnvNames.ca]!.trim(),
      servername: env.DOOLDOO_CORE_SERVERNAME?.trim() || undefined, log, host: host ?? realHost(env),
    })
    client.checkMaterial()
    return { client, missing: [] }
  } catch (err) {
    if (err instanceof KeyFileError) return { missing: material, reason: err.message }
    return { missing: material, reason: 'อ่านไฟล์ใบรับรองของ Core ไม่ได้' }
  }
}

type Options = { url: URL, cert: string, key: string, ca: string, servername?: string, log?: CoreLog, host?: PermissionHost }

export class CoreClient {
  readonly #options: Options
  #agent: Agent | undefined
  #stamp = ''

  constructor(options: Options) {
    this.#options = options
  }

  // โหลดใหม่เมื่อไฟล์ใบรับรองเปลี่ยน (หมุนก่อนหมดอายุ 30 วัน) โดยไม่ต้องรีสตาร์ต
  checkMaterial() {
    const { cert, key, ca, servername, host } = this.#options
    // ตรวจเจ้าของ/สิทธิ์ทุกครั้งก่อนใช้ (chmod ไม่เปลี่ยน mtime จึงตรวจเฉพาะตอนไฟล์เปลี่ยนไม่พอ) ไม่ผ่าน = ไม่โหลดและไม่ใช้ agent เดิมต่อ
    if (host) {
      checkMaterialFile(cert, coreEnvNames.cert, 'public', host)
      checkMaterialFile(key, coreEnvNames.key, 'key', host)
      checkMaterialFile(ca, coreEnvNames.ca, 'public', host)
    }
    const stamp = [cert, key, ca].map((path) => { const s = statSync(path); return `${s.mtimeMs}:${s.size}` }).join('|')
    if (!this.#agent || stamp !== this.#stamp) {
      this.#agent?.destroy()
      this.#agent = loadAgent({ cert, key, ca }, servername)
      this.#stamp = stamp
    }
    return this.#agent
  }

  async listTenants(call: CoreCall, query: ListQuery = {}) {
    const params = new URLSearchParams()
    if (query.q) params.set('q', query.q)
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.limit) params.set('limit', String(query.limit))
    return this.#send('tenants.list', 'GET', '/tenants' + (params.size ? `?${params}` : ''), call)
  }

  async getTenant(call: CoreCall, tenantId: string) {
    return this.#send('tenants.get', 'GET', `/tenants/${this.#uuid(tenantId)}`, call)
  }

  // RBAC-204 รายชื่อผู้ใช้ในบริษัท อ่านอย่างเดียว (owner และ staff)
  async listMembers(call: CoreCall, tenantId: string, query: { cursor?: string, limit?: number } = {}) {
    const params = new URLSearchParams()
    if (query.cursor) params.set('cursor', query.cursor)
    if (query.limit) params.set('limit', String(query.limit))
    return this.#send('tenants.members', 'GET', `/tenants/${this.#uuid(tenantId)}/members` + (params.size ? `?${params}` : ''), call)
  }

  // ส่วนเสริมนอก RBAC-10: อ่านสถานะอนุมัติ (อ่านอย่างเดียว) ถ้า Core ไม่รองรับจะได้ 404 และหน้าจอแสดงว่าไม่ทราบสถานะ
  async getApproval(call: CoreCall, approvalId: string) {
    return this.#send('approvals.get', 'GET', `/approvals/${this.#uuid(approvalId)}`, call)
  }

  async createTenant(call: CoreCall, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('tenant-provisions.create', 'POST', '/tenant-provisions', { timeoutMs: 130_000, ...call }, idempotencyKey, body)
  }

  async changeSuperUser(call: CoreCall, tenantId: string, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('tenants.super-users', 'POST', `/tenants/${this.#uuid(tenantId)}/super-users`, { timeoutMs: 20_000, ...call }, idempotencyKey, body)
  }

  // SVC-OPS-1229 แพ็ก 1 ส่งร่างให้ผู้อนุมัติในหน้าอนุมัติของ Core (ไม่อนุมัติเอง) Idempotency-Key = คีย์เดียวกับที่ใช้ส่งงานจริง
  async requestApproval(call: CoreCall, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('approval-requests.create', 'POST', '/approval-requests', { timeoutMs: 20_000, ...call }, idempotencyKey, body)
  }

  // SVC-OPS-1229 แพ็ก 1 ออกลิงก์เชิญ Super User คนแรกใหม่ (ผ่านการอนุมัติ) คำตอบมีรหัสเชิญใช้ครั้งเดียว ห้าม log/เก็บ
  async reissueFirstSuperUserInvite(call: CoreCall, tenantId: string, idempotencyKey: string, body: Record<string, unknown>) {
    return this.#send('tenants.first-super-user-invitations', 'POST', `/tenants/${this.#uuid(tenantId)}/first-super-user-invitations`, { timeoutMs: 20_000, ...call }, idempotencyKey, body)
  }

  // CON-SUPPORT เข้าช่วยเหลือบริษัท (Core src/internal-api/support.ts) คำตอบ launch มี launchCode ใช้ครั้งเดียว ห้าม log/เก็บ
  async supportTenant(call: CoreCall, tenantId: string) {
    return this.#send('support.tenant', 'GET', `/support/tenants/${this.#uuid(tenantId)}`, call)
  }

  // FIX4-1224-B (R4-04) serviceRequestId = เฉพาะการเข้าที่ออกให้คำขอนี้ (กู้คำขอที่ค้าง launching)
  async supportAccesses(call: CoreCall, serviceRequestId?: string) {
    return this.#send('support.accesses', 'GET', '/support/accesses' + (serviceRequestId ? `?serviceRequestId=${this.#uuid(serviceRequestId)}` : ''), call)
  }

  async supportApprove(call: CoreCall, body: Record<string, unknown>) {
    return this.#send('support.approve', 'POST', '/support/approvals', call, undefined, body)
  }

  async supportLaunch(call: CoreCall, body: Record<string, unknown>) {
    return this.#send('support.launch', 'POST', '/support/launches', call, undefined, body)
  }

  // FIX-1224-B (B-8) เจ้าของรีเซ็ตรหัสผ่าน/ปิดบัญชีเจ้าหน้าที่ = ยุติทุกการเข้าช่วยเหลือที่เปิดอยู่ของคนนั้น
  async supportStaffEnd(call: CoreCall, staffId: string, reason: 'password_reset' | 'staff_disabled') {
    return this.#send('support.staff-end', 'POST', `/support/staff/${this.#uuid(staffId)}/access-ends`, call, undefined, { reason })
  }

  async supportEnd(call: CoreCall, accessId: string) {
    return this.#send('support.end', 'POST', `/support/accesses/${this.#uuid(accessId)}/end`, call, undefined, {})
  }

  // SVC-REDESIGN คอนโซลผู้ให้บริการ (Core src/internal-api/admin-*.ts) สิทธิ์รายเส้นทางตรวจสดที่ Core อีกชั้น
  async adminOverview(call: CoreCall) {
    return this.#send('admin.overview', 'GET', '/admin/overview', call)
  }

  async adminTenants(call: CoreCall, query: Record<string, string | undefined>) {
    const params = new URLSearchParams()
    for (const key of ['q', 'status', 'module', 'createdFrom', 'createdTo', 'cursor', 'limit']) if (query[key]) params.set(key, query[key]!)
    return this.#send('admin.tenants', 'GET', '/admin/tenants' + (params.size ? `?${params}` : ''), call)
  }

  async adminTenantUsage(call: CoreCall, tenantId: string) {
    return this.#send('admin.tenant-usage', 'GET', `/admin/tenants/${this.#uuid(tenantId)}/usage`, call)
  }

  async adminTenantSuspension(call: CoreCall, tenantId: string, body: Record<string, unknown>) {
    return this.#send('admin.tenant-suspension', 'POST', `/admin/tenants/${this.#uuid(tenantId)}/suspension`, call, undefined, body)
  }

  // FIX-1224-B (B-7) ผลของคำขอระงับ/เปิดบริษัทตามรหัสคำขอของ Service (ตรวจผลเมื่อไม่ได้คำตอบ)
  async adminTenantSuspensionResult(call: CoreCall, serviceRequestId: string) {
    return this.#send('admin.tenant-suspension-result', 'GET', `/admin/tenant-suspension-requests/${this.#uuid(serviceRequestId)}`, call)
  }

  async adminUsers(call: CoreCall, q: string) {
    return this.#send('admin.users', 'GET', `/admin/users?${new URLSearchParams({ q })}`, call)
  }

  async adminUser(call: CoreCall, userId: string) {
    return this.#send('admin.user', 'GET', `/admin/users/${this.#uuid(userId)}`, call)
  }

  async adminUserAction(call: CoreCall, userId: string, action: 'session-revocations' | 'unlock' | 'suspension', body: Record<string, unknown>) {
    const operation = action === 'session-revocations' ? 'admin.user-sessions' : action === 'unlock' ? 'admin.user-unlock' : 'admin.user-suspension'
    return this.#send(operation, 'POST', `/admin/users/${this.#uuid(userId)}/${action}`, call, undefined, body)
  }

  // SVC-OPS-1229 แพ็ก 2 ออกลิงก์ตั้งรหัสผ่านใหม่ (Core ถือ token คืนรหัสครั้งเดียวในคำตอบนี้ ห้ามเก็บ/log)
  // ทางตรง: customer_admin · ทางสองคน (เป้าหมายเป็น Super User): ผู้อนุมัติ customer_approver ส่ง requesterStaffId/serviceRequestId/notAfter
  async adminUserPasswordResetLink(call: CoreCall, userId: string, body: Record<string, unknown>) {
    return this.#send('admin.user-password-reset', 'POST', `/admin/users/${this.#uuid(userId)}/password-reset-links`, call, undefined, body)
  }

  // SVC-OPS-1229 แพ็ก 6 ส่งออกข้อมูลบริษัททั้งชุดตามคำขอสองคน (Core คืนรหัสลิงก์ครั้งเดียวในคำตอบนี้ ห้ามเก็บ/log) · ปิด/เปิดคืนใช้ adminTenantSuspension (close/reopen)
  async adminTenantExport(call: CoreCall, tenantId: string, body: Record<string, unknown>) {
    return this.#send('admin.tenant-export', 'POST', `/admin/tenants/${this.#uuid(tenantId)}/exports`, call, undefined, body)
  }

  // SVC-OPS-APPROVER ทะเบียนผู้อนุมัติของหน้าอนุมัติใน Core (อ่าน) · ปิด/เปิดคืนตามคำขอสองคน (ผู้อนุมัติ customer_approver ส่ง requesterStaffId/serviceRequestId/notAfter)
  //   ไม่มีเส้นทางลงทะเบียนผู้อนุมัติใหม่หรือผูกบัญชี (ทีมปฏิบัติการทำที่ Core เอง)
  async adminApprovers(call: CoreCall) {
    return this.#send('admin.approvers', 'GET', '/admin/approvers', call)
  }

  async adminApproverEnable(call: CoreCall, userId: string, body: Record<string, unknown>) {
    return this.#send('admin.approver-enable', 'POST', `/admin/approvers/${this.#uuid(userId)}/activation`, call, undefined, body)
  }

  async adminApproverDisable(call: CoreCall, userId: string, body: Record<string, unknown>) {
    return this.#send('admin.approver-disable', 'POST', `/admin/approvers/${this.#uuid(userId)}/deactivation`, call, undefined, body)
  }

  // SVC-OPS-1229 แพ็ก 6 บริษัทที่ปิดแล้วครบกำหนดเก็บข้อมูล (อ่าน)
  async adminTenantClosuresDue(call: CoreCall) {
    return this.#send('admin.tenant-closures-due', 'GET', '/admin/tenant-closures/due', { timeoutMs: 5_000, ...call })
  }

  async adminSystem(call: CoreCall) {
    return this.#send('admin.system', 'GET', '/admin/system', { timeoutMs: 5_000, ...call })
  }

  // SVC-OPS-1229 แพ็ก 3 ค้นข้อผิดพลาด 5xx ของ Core (อ่านอย่างเดียว) เจ้าของ/support/customer_admin · Core ตรวจสิทธิ์ซ้ำและบันทึกการค้น
  async adminErrors(call: CoreCall, query: Record<string, string | undefined>) {
    const params = new URLSearchParams()
    for (const key of ['requestId', 'tenant', 'from', 'to', 'cursor', 'limit']) if (query[key]) params.set(key, query[key]!)
    return this.#send('admin.errors', 'GET', '/admin/errors' + (params.size ? `?${params}` : ''), { timeoutMs: 10_000, ...call })
  }

  // SVC-OPS-1229 แพ็ก 4 ความพร้อม/สุขภาพข้อมูลของบริษัท (อ่านอย่างเดียว) เจ้าของ/customer_admin · Core จำกัดงบ 4 วินาที บันทึกทุกการเรียก
  async adminTenantDiagnostics(call: CoreCall, tenantId: string) {
    return this.#send('admin.tenant-diagnostics', 'GET', `/admin/tenants/${this.#uuid(tenantId)}/diagnostics`, { timeoutMs: 10_000, ...call })
  }

  // SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ (Core admin-billing.ts) อ่าน: เจ้าของ/customer_admin/customer_approver เขียน: เจ้าของ/customer_admin · ถัง admin
  async adminTenantSubscription(call: CoreCall, tenantId: string) {
    return this.#send('admin.tenant-subscription', 'GET', `/admin/tenants/${this.#uuid(tenantId)}/subscription`, call)
  }

  async adminSetTenantSubscription(call: CoreCall, tenantId: string, body: Record<string, unknown>) {
    return this.#send('admin.tenant-subscription-set', 'POST', `/admin/tenants/${this.#uuid(tenantId)}/subscription`, call, undefined, body)
  }

  async adminRecordTenantPayment(call: CoreCall, tenantId: string, body: Record<string, unknown>) {
    return this.#send('admin.tenant-payment', 'POST', `/admin/tenants/${this.#uuid(tenantId)}/payments`, call, undefined, body)
  }

  async adminBillingAttention(call: CoreCall) {
    return this.#send('admin.billing-attention', 'GET', '/admin/billing/attention', { timeoutMs: 5_000, ...call })
  }

  // SVC-OPS-1229 แพ็ก 5 ประกาศถึงลูกค้า (Core admin-announcements.ts) อ่าน: เจ้าของ/customer_admin/support เขียน: เจ้าของ/customer_admin · ถัง admin
  async adminAnnouncements(call: CoreCall, state: 'current' | 'all') {
    return this.#send('admin.announcements', 'GET', `/admin/announcements?state=${state}`, call)
  }

  async adminCreateAnnouncement(call: CoreCall, body: Record<string, unknown>) {
    return this.#send('admin.announcement-create', 'POST', '/admin/announcements', call, undefined, body)
  }

  async adminCancelAnnouncement(call: CoreCall, announcementId: string, body: Record<string, unknown>) {
    return this.#send('admin.announcement-cancel', 'POST', `/admin/announcements/${this.#uuid(announcementId)}/cancel`, call, undefined, body)
  }

  // Lead Lock 24 ธ.ค. HELP-CONTACT เรื่องที่ลูกค้าแจ้ง (Core src/internal-api/admin-helpdesk.ts) อ่าน/ตอบ: เจ้าของหรือสิทธิ์ support · ช่องทางติดต่อ: เจ้าของ
  async helpdeskSummary(call: CoreCall) {
    return this.#send('helpdesk.summary', 'GET', '/helpdesk/summary', { timeoutMs: 5_000, ...call })
  }

  async helpdeskTickets(call: CoreCall, query: Record<string, string | undefined>) {
    const params = new URLSearchParams()
    for (const key of ['status', 'tenant', 'category', 'q', 'cursor']) if (query[key]) params.set(key, query[key]!)
    return this.#send('helpdesk.tickets', 'GET', '/helpdesk/tickets' + (params.size ? `?${params}` : ''), call)
  }

  async helpdeskTicket(call: CoreCall, ticketId: string, before?: string) {
    // FIX2-1224-B (HELP-3) before = olderCursor ของ Core (base64url) อ่านหน้าข้อความเก่ากว่า
    if (before !== undefined && !/^[A-Za-z0-9_-]{1,300}$/.test(before)) throw new CoreTransportError('CONFIG', 'cursor ไม่ถูกต้อง')
    return this.#send('helpdesk.ticket', 'GET', `/helpdesk/tickets/${this.#uuid(ticketId)}${before ? `?before=${before}` : ''}`, call)
  }

  async helpdeskReply(call: CoreCall, ticketId: string, body: string, requestKey?: string) {
    // FIX2-1224-B (HELP-6) requestKey คงที่ต่อคำตอบหนึ่งครั้ง Core คืนข้อความเดิมเมื่อส่งซ้ำ
    return this.#send('helpdesk.reply', 'POST', `/helpdesk/tickets/${this.#uuid(ticketId)}/messages`, call, undefined, requestKey ? { body, requestKey: this.#uuid(requestKey) } : { body })
  }

  async helpdeskStatus(call: CoreCall, ticketId: string, status: 'open' | 'closed') {
    return this.#send('helpdesk.status', 'POST', `/helpdesk/tickets/${this.#uuid(ticketId)}/status`, call, undefined, { status })
  }

  async helpdeskContact(call: CoreCall) {
    return this.#send('helpdesk.contact', 'GET', '/helpdesk/contact', call)
  }

  async helpdeskSaveContact(call: CoreCall, body: Record<string, unknown>) {
    return this.#send('helpdesk.contact-update', 'POST', '/helpdesk/contact', call, undefined, body)
  }

  // วันที่หมดอายุของใบรับรอง client ที่ใช้คุยกับ Core (หน้าสถานะระบบ) อ่านเฉพาะวันที่ ไม่คืนเนื้อหาใบ
  certificateExpiry() {
    try {
      return new X509Certificate(readFileSync(this.#options.cert)).validTo
    } catch {
      return null
    }
  }

  #uuid(value: string) {
    if (!uuidPattern.test(value)) throw new CoreTransportError('CONFIG', 'รหัสไม่ถูกต้อง')
    return value.toLowerCase()
  }

  async #send(operation: string, method: 'GET' | 'POST', path: string, call: CoreCall, idempotencyKey?: string, body?: Record<string, unknown>): Promise<CoreResult> {
    const started = Date.now()
    const log = this.#options.log ?? defaultLog
    let result: CoreResult | undefined
    let failure: TransportCode | undefined
    try {
      if (!call.sessionToken) throw new CoreTransportError('CONFIG', 'ไม่มี session')
      if (idempotencyKey !== undefined && !uuidPattern.test(idempotencyKey)) throw new CoreTransportError('CONFIG', 'Idempotency-Key ไม่ถูกต้อง')
      let agent: Agent
      try {
        agent = this.checkMaterial()
      } catch {
        throw new CoreTransportError('CONFIG', 'อ่านใบรับรองของ Core ไม่ได้')
      }
      const payload = body === undefined ? undefined : Buffer.from(JSON.stringify(body))
      const headers: Record<string, string | number> = {
        Accept: 'application/json',
        'User-Agent': 'dooldoo-service',
        'X-Service-Session': call.sessionToken,
      }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = payload.length
      }
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
      const { url, servername } = this.#options
      const limit = call.timeoutMs ?? 20_000
      const options: RequestOptions = {
        agent, method, headers, hostname: url.hostname.replace(/^\[|\]$/g, ''), port: url.port || 443,
        path: basePath + path, timeout: limit, ...(servername ? { servername } : {}),
      }
      result = await new Promise<CoreResult>((settle, fail) => {
        // timeout ของ socket เป็นแบบ idle จึงตั้งเส้นตายรวมแยก (130/20 วินาที) กัน Core ส่งข้อมูลทีละน้อยจนค้างเกินกำหนด
        const deadline = setTimeout(() => {
          req.destroy()
          reject(new CoreTransportError('TIMEOUT', 'Core ตอบช้าเกินกำหนด'))
        }, limit)
        const resolve = (value: CoreResult) => { clearTimeout(deadline); settle(value) }
        const reject = (err: CoreTransportError) => { clearTimeout(deadline); fail(err) }
        const req = request(options, (res) => {
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > maxResponse) {
              req.destroy()
              reject(new CoreTransportError('BAD_RESPONSE', 'คำตอบจาก Core ใหญ่เกินไป'))
              return
            }
            chunks.push(chunk)
          })
          res.on('error', () => reject(new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')))
          res.on('end', () => {
            try {
              const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
              if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error()
              const record = parsed as Record<string, unknown>
              resolve({
                status: res.statusCode ?? 0, body: record, replay: res.headers['idempotent-replay'] === 'true',
                requestId: safeRequestId(record.requestId),
              })
            } catch {
              reject(new CoreTransportError('BAD_RESPONSE', 'คำตอบจาก Core ไม่ถูกต้อง'))
            }
          })
        })
        req.on('timeout', () => {
          req.destroy()
          reject(new CoreTransportError('TIMEOUT', 'Core ตอบช้าเกินกำหนด'))
        })
        req.on('error', (err) => reject(err instanceof CoreTransportError ? err : new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้', transportReasonOf(err)))) // SVC-OPS-1229 แพ็ก 3 reason
        req.end(payload)
      })
      return result
    } catch (err) {
      failure = err instanceof CoreTransportError ? err.code : 'NETWORK'
      throw err instanceof CoreTransportError ? err : new CoreTransportError('NETWORK', 'เชื่อมต่อ Core ไม่ได้')
    } finally {
      const code = failure ?? safeCode(result?.body.code)
      log({ operation, status: result?.status, code, requestId: result?.requestId, ms: Date.now() - started })
    }
  }
}
