import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import type { Queryable } from './db.ts'
import { HttpError, requiredText } from './input.ts'

const derive = promisify<string, string, number, Buffer>(scrypt)
const sessionHours = 8
export const cookieName = 'dooldoo_service_session'

export type Staff = {
  id: string
  username: string
  display_name: string
  role: 'owner' | 'staff'
  // CON-ADMIN สิทธิ์เพิ่มแยกจาก role (CON-SUPPORT ใช้ 'support' / 'support_approver')
  permissions?: StaffPermission[]
  password_must_change?: boolean
}

// SVC-REDESIGN customer_admin (จัดการบัญชีลูกค้า) · customer_approver (อนุมัติระงับ/เปิดบริษัท คนละคนกับผู้ขอ)
export const staffPermissions = ['support', 'support_approver', 'customer_admin', 'customer_approver'] as const
export type StaffPermission = (typeof staffPermissions)[number]

export function hasPermission(staff: Pick<Staff, 'permissions'>, permission: StaffPermission) {
  return staff.permissions?.includes(permission) === true
}

export function equalSecret(left: string, right: string) {
  return timingSafeEqual(createHash('sha256').update(left).digest(), createHash('sha256').update(right).digest())
}

function tokenHash(token: string) {
  return createHash('sha256').update(token).digest('hex')
}

export function credentials(body: Record<string, unknown>) {
  const username = requiredText(body.username, 'ชื่อผู้ใช้', 80).toLowerCase()
  if (!/^[a-z0-9_.@-]+$/.test(username)) throw new HttpError('ชื่อผู้ใช้ต้องใช้ตัวอักษรอังกฤษ ตัวเลข หรือ . _ @ -')
  const password = body.password
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) {
    throw new HttpError('กรุณาระบุรหัสผ่านที่ถูกต้อง')
  }
  return { username, password }
}

export async function hashPassword(password: string) {
  if (password.length < 12) throw new HttpError('รหัสผ่านต้องมีอย่างน้อย 12 ตัวอักษร')
  const salt = randomBytes(16).toString('hex')
  return `${salt}:${(await derive(password, salt, 64)).toString('hex')}`
}

export async function verifyPassword(password: string, stored: string | undefined) {
  // ใช้ scrypt แม้ไม่มีชื่อผู้ใช้ เพื่อให้เวลาตอบใกล้กัน
  const [salt, hash] = (stored ?? `${'0'.repeat(32)}:${'0'.repeat(128)}`).split(':')
  const matches = timingSafeEqual(await derive(password, salt, 64), Buffer.from(hash, 'hex'))
  return !!stored && matches
}

export function sessionCookie(token: string, secure: boolean, clear = false) {
  return `${cookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear ? 0 : sessionHours * 3600}${secure ? '; Secure' : ''}`
}

function cookieToken(header = '') {
  const token = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${cookieName}=`))?.slice(cookieName.length + 1)
  return token && /^[a-f0-9]{64}$/.test(token) ? token : ''
}

export function readSessionToken(header = '') {
  const token = cookieToken(header)
  return token ? tokenHash(token) : ''
}

// ค่า cookie ดิบ ใช้ส่งให้ Core ใน X-Service-Session เท่านั้น (Core hash แล้วตรวจกับทะเบียน session) ห้ามเก็บหรือ log
export const rawSessionToken = cookieToken

export async function audit(db: Queryable, staff: Staff, action: string, detail: Record<string, unknown> = {}) {
  await db.query(
    'INSERT INTO dooldoo_service.audit (staff_id, staff_name, action, detail) VALUES ($1, $2, $3, $4)',
    [staff.id, staff.display_name, action, JSON.stringify(detail)],
  )
}

export async function createSession(db: Queryable, staff: Staff) {
  const token = randomBytes(32).toString('hex')
  const csrf = randomBytes(32).toString('hex')
  await db.query('DELETE FROM dooldoo_service.session WHERE expires_at <= now()')
  await db.query(
    'INSERT INTO dooldoo_service.session (token_hash, staff_id, csrf_token, expires_at) VALUES ($1, $2, $3, now() + make_interval(hours => $4))',
    [tokenHash(token), staff.id, csrf, sessionHours],
  )
  return { token, csrf }
}

export async function getSession(db: Queryable, token: string, locking = false) {
  if (!token) return undefined
  const select = `SELECT a.id, a.username, a.display_name, a.role, a.permissions, a.password_must_change, s.csrf_token
    FROM dooldoo_service.session s JOIN dooldoo_service.staff a ON a.id = s.staff_id
    WHERE s.token_hash = $1 AND s.expires_at > now() AND a.disabled_at IS NULL`
  const { rows } = await db.query<Staff & { csrf_token: string }>(locking ? select + ' FOR SHARE OF a' : select, [token])
  return rows[0]
}

export async function addStaff(db: Queryable, body: Record<string, unknown>, role: Staff['role'], passwordHash: string) {
  const { username } = credentials(body)
  const name = requiredText(body.displayName, 'ชื่อเจ้าหน้าที่', 120)
  const { rows } = await db.query<Staff>(
    `INSERT INTO dooldoo_service.staff (username, display_name, password_hash, role)
     VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING RETURNING id, username, display_name, role, permissions`,
    [username, name, passwordHash, role],
  )
  if (!rows[0]) throw new HttpError('มีบัญชีนี้แล้ว', 409)
  return rows[0]
}

export function loginLimiter() {
  const attempts = new Map<string, number>()
  let resetsAt = Date.now() + 15 * 60_000
  let active = 0
  return async <T>(address: string, work: () => Promise<T>) => {
    if (Date.now() >= resetsAt) {
      attempts.clear()
      resetsAt = Date.now() + 15 * 60_000
    }
    const count = attempts.get(address) ?? 0
    if (count >= 20 || active >= 4 || (!count && attempts.size >= 10_000)) {
      throw new HttpError('ลองเข้าสู่ระบบบ่อยเกินไป กรุณาลองใหม่ภายหลัง', 429)
    }
    attempts.set(address, count + 1)
    active++
    try {
      return await work()
    } finally {
      active--
    }
  }
}
