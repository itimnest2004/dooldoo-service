import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import {
  addStaff, audit, createSession, credentials, equalSecret, getSession, hashPassword,
  loginLimiter, rawSessionToken, readSessionToken, sessionCookie, verifyPassword, type Staff,
} from './auth.ts'
import type { Database } from './db.ts'
import { changeEntitlement, dashboard, decideRequest, history } from './entitlements.ts'
import { HttpError, uuid } from './input.ts'
import { clientIp } from './request-ip.ts'
import { coreEnvNames } from './core-client.ts'
import { provisionGet, provisionPost, type CoreLink } from './provisioning.ts'
import { adminGet, adminPost, requireActiveStaff, staffList } from './admin.ts'
import { endStaffSupport, supportGet, supportPost } from './support.ts'
import { consoleGet, consolePost } from './console.ts'
import { helpdeskBodyLimit, helpdeskGet, helpdeskPost } from './helpdesk.ts' // Lead Lock 24 ธ.ค. HELP-CONTACT
import { opsGet } from './ops.ts' // SVC-OPS-1229 แพ็ก 3 สถานะระบบ/ค้นข้อผิดพลาด (อ่านอย่างเดียว ไม่มีเส้นทาง POST)
import { healthGet } from './health.ts' // SVC-OPS-1229 แพ็ก 4 ความพร้อม/สุขภาพข้อมูลรายบริษัท (อ่านอย่างเดียว ไม่มีเส้นทาง POST)
import { billingGet, billingPost } from './billing.ts' // SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ
import { noticeGet, noticePost } from './notice.ts' // SVC-OPS-1229 แพ็ก 5 ประกาศถึงลูกค้า
import { exitGet, exitPost } from './exit.ts' // SVC-OPS-1229 แพ็ก 6 ส่งออกข้อมูลทั้งชุด/บริษัทครบกำหนดเก็บ
import { bangkokTime, exportAuditCsv } from './report-export.ts'

type Options = { origin: string, setupToken?: string, core?: CoreLink, trustLocalProxy?: boolean }
const dist = new URL('../ui/dist/', import.meta.url)

function send(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage, limit = 8192): Promise<Record<string, unknown>> { // Lead Lock 24 ธ.ค. HELP-CONTACT limit (ค่าเดิม 8 KiB)
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError('กรุณาส่งข้อมูลแบบ JSON', 415)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) {
      req.resume()
      throw new HttpError('ข้อมูลคำขอใหญ่เกินไป', 413)
    }
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString())
    if (value && typeof value === 'object' && !Array.isArray(value)) return value
  } catch {
    // ส่งข้อความภาษาไทยสำหรับ JSON ที่ไม่ถูกต้อง
  }
  throw new HttpError('ข้อมูลคำขอไม่ถูกต้อง')
}

function publicStaff(staff: Staff): Staff {
  const { id, username, display_name, role } = staff
  return { id, username, display_name, role, permissions: staff.permissions ?? [], password_must_change: staff.password_must_change === true }
}

function requireOwner(staff: Staff) {
  if (staff.role !== 'owner') throw new HttpError('เฉพาะเจ้าของจัดการบัญชีเจ้าหน้าที่ได้', 403)
}

async function staticFile(req: IncomingMessage, res: ServerResponse, path: string) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError('ไม่รองรับวิธีส่งคำขอนี้', 405)
  const file = path === '/' ? 'index.html' : /^\/assets\/[\w.-]+\.(?:js|css|png|woff2)$/.test(path) ? path.slice(1) : ''
  if (!file) throw new HttpError('ไม่พบหน้านี้', 404)
  const data = await readFile(new URL(file, dist)).catch(() => {
    throw new HttpError('ไม่พบไฟล์หน้าจอ กรุณาสร้างด้วย npm run build', 404)
  })
  const contentType = file.endsWith('.js') ? 'text/javascript; charset=utf-8' : file.endsWith('.css') ? 'text/css; charset=utf-8' : file.endsWith('.png') ? 'image/png' : file.endsWith('.woff2') ? 'font/woff2' : 'text/html; charset=utf-8'
  res.writeHead(200, { 'Content-Type': contentType })
  res.end(req.method === 'HEAD' ? undefined : data)
}

export function createService(db: Database, { origin, setupToken, core = { missing: Object.values(coreEnvNames) }, trustLocalProxy = false }: Options) {
  const secure = origin.startsWith('https://')
  const limitLogin = loginLimiter()

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('X-Frame-Options', 'DENY')
    res.setHeader('Referrer-Policy', 'no-referrer')
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000')

    try {
      const url = new URL(req.url ?? '/', origin)
      const path = url.pathname
      if (!path.startsWith('/api/')) return await staticFile(req, res, path)
      const token = readSessionToken(req.headers.cookie)
      if (req.method === 'GET') {
        if (path === '/api/session') {
          const staff = await getSession(db, token)
          if (staff) return send(res, { staff: publicStaff(staff), csrf: staff.csrf_token })
          const existing = setupToken && await db.query('SELECT 1 FROM dooldoo_service.staff LIMIT 1')
          return send(res, { staff: null, setup: !!existing && !existing.rowCount })
        }
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        requireActiveStaff(staff, 'GET', path)
        if (path === '/api/dashboard') return send(res, await dashboard(db))
        const admin = await adminGet(db, staff, path, url.searchParams)
        if (admin !== undefined) return send(res, admin)
        // CON-SUPPORT เข้าช่วยเหลือบริษัท (ตรวจสิทธิ์ support/support_approver ใน src/support.ts)
        if (path.startsWith('/api/support/')) {
          const found = await supportGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // SVC-REDESIGN คอนโซลใหม่ (src/console.ts) สิทธิ์รายเส้นทางตรวจในไฟล์นั้น และ Core ตรวจซ้ำ
        if (path.startsWith('/api/console/')) {
          const found = await consoleGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // Lead Lock 24 ธ.ค. HELP-CONTACT เรื่องที่ลูกค้าแจ้ง/ช่องทางติดต่อ (src/helpdesk.ts ตรวจสิทธิ์ และ Core ตรวจซ้ำ)
        if (path.startsWith('/api/helpdesk/')) {
          const found = await helpdeskGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // SVC-OPS-1229 แพ็ก 3 สถานะระบบและข้อผิดพลาดของระบบ (src/ops.ts ตรวจสิทธิ์ และ Core ตรวจซ้ำ)
        if (path.startsWith('/api/ops/')) {
          const found = await opsGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // SVC-OPS-1229 แพ็ก 4 ความพร้อม/สุขภาพข้อมูลรายบริษัท (src/health.ts ตรวจสิทธิ์ และ Core ตรวจซ้ำ)
        if (path.startsWith('/api/health/')) {
          const found = await healthGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ และประกาศถึงลูกค้า (src/billing.ts, src/notice.ts ตรวจสิทธิ์ และ Core ตรวจซ้ำ)
        if (path.startsWith('/api/billing/') || path.startsWith('/api/notice/')) {
          const pack5 = { db, core, staff, token: rawSessionToken(req.headers.cookie) }
          const found = path.startsWith('/api/billing/') ? await billingGet(pack5, path, url.searchParams) : await noticeGet(pack5, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        // SVC-OPS-1229 แพ็ก 6 บริษัทที่ปิดแล้วครบกำหนดเก็บ (src/exit.ts ตรวจสิทธิ์ และ Core ตรวจซ้ำ)
        if (path.startsWith('/api/exit/')) {
          const found = await exitGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        if (path.startsWith('/api/provision/')) {
          const found = await provisionGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        const company = /^\/api\/companies\/([^/]+)\/history$/.exec(path)
        if (company) return send(res, await history(db, company[1]))
        if (path === '/api/staff') {
          requireOwner(staff)
          return send(res, await staffList(db))
        }
        throw new HttpError('ไม่พบเส้นทางนี้', 404)
      }
      if (req.method !== 'POST') throw new HttpError('ไม่รองรับวิธีส่งคำขอนี้', 405)
      if (req.headers.origin !== origin || req.headers['x-service-request'] !== '1') {
        throw new HttpError('แหล่งที่มาของคำขอไม่ถูกต้อง', 403)
      }
      const body = await readJson(req, path.startsWith('/api/helpdesk/') ? helpdeskBodyLimit : undefined) // Lead Lock 24 ธ.ค. HELP-CONTACT
      if (path === '/api/login' || path === '/api/setup') {
        const address = clientIp(req, trustLocalProxy)
        const result = await limitLogin(address, async () => {
          const { username, password } = credentials(body)
          if (path === '/api/setup') {
            if (!setupToken || typeof body.token !== 'string' || !equalSecret(setupToken, body.token)) {
              throw new HttpError('โทเคนตั้งค่าไม่ถูกต้อง', 403)
            }
            const hash = await hashPassword(password)
            return db.transaction(async (client) => {
              await client.query('LOCK TABLE dooldoo_service.staff IN SHARE ROW EXCLUSIVE MODE')
              const existing = await client.query('SELECT 1 FROM dooldoo_service.staff LIMIT 1')
              if (existing.rowCount) throw new HttpError('ตั้งค่าบัญชีเจ้าของแล้ว', 409)
              const staff = await addStaff(client, body, 'owner', hash)
              await audit(client, staff, 'setup')
              return { staff, ...await createSession(client, staff) }
            })
          }
          const { rows } = await db.query<Staff & { password_hash: string }>(
            'SELECT * FROM dooldoo_service.staff WHERE username = $1 AND disabled_at IS NULL', [username],
          )
          const staff = rows[0]
          if (!(await verifyPassword(password, staff?.password_hash))) throw new HttpError('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', 401)
          // Lead Lock 24 ธ.ค. FIX-1224-B (B-5): ตรวจรหัสผ่านนอก transaction (scrypt ช้า) แล้วยืนยันใต้ล็อกแถวว่า hash ที่ตรวจยังเป็นค่าปัจจุบัน
          // เจ้าของรีเซ็ตรหัสผ่าน/ปิดบัญชีระหว่างนั้น (FOR UPDATE ใน admin.ts/ด้านล่าง) = 401 ไม่สร้าง session จากรหัสเดิม
          // ถ้า login ถือล็อกก่อน การรีเซ็ตจะรอจน commit แล้วลบ session นี้ตามปกติ · ใช้ข้อมูลแถวที่ล็อก (ชื่อ/สิทธิ์ล่าสุด)
          return db.transaction(async (client) => {
            const current = await client.query<Staff & { password_hash: string }>(
              'SELECT * FROM dooldoo_service.staff WHERE id = $1 AND disabled_at IS NULL FOR SHARE', [staff.id],
            )
            const locked = current.rows[0]
            if (!locked || locked.password_hash !== staff.password_hash) throw new HttpError('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', 401)
            if (token) await client.query('DELETE FROM dooldoo_service.session WHERE token_hash = $1', [token])
            await audit(client, locked, 'login')
            return { staff: locked, ...await createSession(client, locked) }
          })
        })
        res.setHeader('Set-Cookie', sessionCookie(result.token, secure))
        return send(res, { staff: publicStaff(result.staff), csrf: result.csrf })
      }

      if (path.startsWith('/api/support/')) {
        // CON-SUPPORT เหมือน provision: ไม่ถือ transaction ระหว่างรอ Core ตรวจ session สด CSRF และบัญชีที่ต้องเปลี่ยนรหัสก่อน
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const found = await supportPost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path.startsWith('/api/console/')) {
        // SVC-REDESIGN เหมือน support/provision: ไม่ถือ transaction ระหว่างรอ Core ตรวจ session สด CSRF และบัญชีที่ต้องเปลี่ยนรหัสก่อน
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const found = await consolePost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path.startsWith('/api/helpdesk/')) {
        // Lead Lock 24 ธ.ค. HELP-CONTACT เหมือน console: ไม่ถือ transaction ระหว่างรอ Core ตรวจ session สด CSRF และบัญชีที่ต้องเปลี่ยนรหัสก่อน
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const found = await helpdeskPost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path.startsWith('/api/billing/') || path.startsWith('/api/notice/')) {
        // SVC-OPS-1229 แพ็ก 5 เหมือน console: ไม่ถือ transaction ระหว่างรอ Core ตรวจ session สด CSRF และบัญชีที่ต้องเปลี่ยนรหัสก่อน
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const pack5 = { db, core, staff, token: rawSessionToken(req.headers.cookie) }
        const found = path.startsWith('/api/billing/') ? await billingPost(pack5, path, body) : await noticePost(pack5, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path.startsWith('/api/exit/')) {
        // SVC-OPS-1229 แพ็ก 6 เหมือน console: ไม่ถือ transaction ระหว่างรอ Core ตรวจ session สด CSRF และบัญชีที่ต้องเปลี่ยนรหัสก่อน
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const found = await exitPost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path.startsWith('/api/provision/')) {
        // ไม่ถือ transaction ระหว่างรอ Core: ตรวจ session สดและ CSRF ก่อน แล้วให้ provisioning จัดการ transaction เอง
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        requireActiveStaff(staff, 'POST', path)
        const found = await provisionPost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      if (path === '/api/audit/export') {
        // SVC-P2 ส่งออกบันทึกการทำงานเป็น CSV: ตรวจ session/CSRF แบบเดียวกับคำขอเขียนอื่น อ่านและบันทึก audit ในธุรกรรมเดียว (บันทึกไม่ได้ = ไม่ส่งไฟล์)
        const exported = await db.transaction(async (client) => {
          const staff = await getSession(client, token, true)
          if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
          const csrf = req.headers['x-csrf-token']
          if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
          requireActiveStaff(staff, 'POST', path)
          return exportAuditCsv(client, staff, body)
        })
        const stamp = bangkokTime(new Date()).replace(/[-: ]/g, '').slice(0, 12)
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="audit-${stamp}.csv"`,
          'X-Export-Rows': String(exported.rows),
        })
        return res.end(exported.csv)
      }

      const result = await db.transaction(async (client) => {
        const staff = await getSession(client, token, true)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) {
          throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403, 'CSRF_INVALID')
        }
        requireActiveStaff(staff, 'POST', path)
        const admin = await adminPost(client, staff, token, path, body)
        if (admin !== undefined) return admin
        if (path === '/api/logout') {
          await client.query('DELETE FROM dooldoo_service.session WHERE token_hash = $1', [token])
          await audit(client, staff, 'logout')
        } else if (path === '/api/entitlements') {
          await changeEntitlement(client, staff, body)
        } else if (path === '/api/staff') {
          requireOwner(staff)
          const created = await addStaff(client, body, 'staff', await hashPassword(credentials(body).password))
          await audit(client, staff, 'add_staff', { staff: created.id, username: created.username })
          return created
        } else {
          const request = /^\/api\/requests\/([^/]+)$/.exec(path)
          const employee = /^\/api\/staff\/([^/]+)\/disable$/.exec(path)
          if (request) {
            await decideRequest(client, staff, request[1], body)
          } else if (employee) {
            requireOwner(staff)
            const id = uuid(employee[1], 'บัญชีเจ้าหน้าที่')
            const disabled = await client.query(
              `UPDATE dooldoo_service.staff SET disabled_at = now()
               WHERE id = $1 AND role = 'staff' AND disabled_at IS NULL RETURNING username`, [id],
            )
            if (!disabled.rowCount) throw new HttpError('ไม่พบบัญชีเจ้าหน้าที่ที่ปิดได้', 404)
            await client.query('DELETE FROM dooldoo_service.session WHERE staff_id = $1', [id])
            await audit(client, staff, 'disable_staff', { staff: id, username: disabled.rows[0].username })
          } else {
            throw new HttpError('ไม่พบเส้นทางนี้', 404)
          }
        }
        return { ok: true }
      })
      if (path === '/api/logout') res.setHeader('Set-Cookie', sessionCookie('', secure, true))
      // Lead Lock 24 ธ.ค. FIX-1224-B (B-8): หลัง commit รีเซ็ตรหัสผ่าน/ปิดบัญชี ให้ Core ยุติการเข้าช่วยเหลือที่เปิดอยู่ของคนนั้นทันที (best-effort)
      // ถ้า Core ไม่ตอบ การเข้าช่วยเหลือยังจบเองที่คำขอถัดไป เพราะ session ต้นทางถูกลบแล้ว (Core ผูก origin_session)
      const ended = /^\/api\/staff\/([^/]+)\/(reset-password|disable)$/.exec(path)
      if (ended) {
        const owner = await getSession(db, token)
        if (owner) {
          await endStaffSupport({ db, core, staff: owner, token: rawSessionToken(req.headers.cookie) }, ended[1].toLowerCase(),
            ended[2] === 'disable' ? 'staff_disabled' : 'password_reset')
        }
      }
      send(res, result)
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 429) res.setHeader('Retry-After', '900')
        send(res, { error: err.message, ...(err.code ? { code: err.code } : {}) }, err.status)
      } else {
        console.error('คำขอคอนโซลไม่สำเร็จ', typeof err === 'object' && err && 'code' in err ? err.code : '')
        send(res, { error: 'ระบบขัดข้อง กรุณาลองใหม่' }, 500)
      }
    }
  })
}
