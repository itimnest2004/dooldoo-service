import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import {
  addStaff, audit, createSession, credentials, equalSecret, getSession, hashPassword,
  loginLimiter, rawSessionToken, readSessionToken, sessionCookie, verifyPassword, type Staff,
} from './auth.ts'
import type { Database } from './db.ts'
import { changeEntitlement, dashboard, decideRequest, history } from './entitlements.ts'
import { HttpError, uuid } from './input.ts'
import { coreEnvNames } from './core-client.ts'
import { provisionGet, provisionPost, type CoreLink } from './provisioning.ts'

type Options = { origin: string, setupToken?: string, core?: CoreLink }
const dist = new URL('../ui/dist/', import.meta.url)

function send(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new HttpError('กรุณาส่งข้อมูลแบบ JSON', 415)
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > 8192) {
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
  return { id, username, display_name, role }
}

function requireOwner(staff: Staff) {
  if (staff.role !== 'owner') throw new HttpError('เฉพาะเจ้าของจัดการบัญชีเจ้าหน้าที่ได้', 403)
}

async function staticFile(req: IncomingMessage, res: ServerResponse, path: string) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError('ไม่รองรับวิธีส่งคำขอนี้', 405)
  const file = path === '/' ? 'index.html' : /^\/assets\/[\w.-]+\.(?:js|css)$/.test(path) ? path.slice(1) : ''
  if (!file) throw new HttpError('ไม่พบหน้านี้', 404)
  const data = await readFile(new URL(file, dist)).catch(() => {
    throw new HttpError('ไม่พบไฟล์หน้าจอ กรุณาสร้างด้วย npm run build', 404)
  })
  const contentType = file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html'
  res.writeHead(200, { 'Content-Type': `${contentType}; charset=utf-8` })
  res.end(req.method === 'HEAD' ? undefined : data)
}

export function createService(db: Database, { origin, setupToken, core = { missing: Object.values(coreEnvNames) } }: Options) {
  const secure = origin.startsWith('https://')
  const limitLogin = loginLimiter()

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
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
        if (path === '/api/dashboard') return send(res, await dashboard(db))
        if (path.startsWith('/api/provision/')) {
          const found = await provisionGet({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, url.searchParams)
          if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
          return send(res, found)
        }
        const company = /^\/api\/companies\/([^/]+)\/history$/.exec(path)
        if (company) return send(res, await history(db, company[1]))
        if (path === '/api/staff') {
          requireOwner(staff)
          const { rows } = await db.query('SELECT id, username, display_name, role, disabled_at FROM dooldoo_service.staff ORDER BY username')
          return send(res, rows)
        }
        throw new HttpError('ไม่พบเส้นทางนี้', 404)
      }
      if (req.method !== 'POST') throw new HttpError('ไม่รองรับวิธีส่งคำขอนี้', 405)
      if (req.headers.origin !== origin || req.headers['x-service-request'] !== '1') {
        throw new HttpError('แหล่งที่มาของคำขอไม่ถูกต้อง', 403)
      }
      const body = await readJson(req)
      if (path === '/api/login' || path === '/api/setup') {
        const address = req.socket.remoteAddress ?? 'unknown'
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
          return db.transaction(async (client) => {
            const current = await client.query(
              'SELECT 1 FROM dooldoo_service.staff WHERE id = $1 AND disabled_at IS NULL FOR SHARE', [staff.id],
            )
            if (!current.rowCount) throw new HttpError('ชื่อผู้ใช้หรือรหัสผ่านไม่ถูกต้อง', 401)
            if (token) await client.query('DELETE FROM dooldoo_service.session WHERE token_hash = $1', [token])
            await audit(client, staff, 'login')
            return { staff, ...await createSession(client, staff) }
          })
        })
        res.setHeader('Set-Cookie', sessionCookie(result.token, secure))
        return send(res, { staff: publicStaff(result.staff), csrf: result.csrf })
      }

      if (path.startsWith('/api/provision/')) {
        // ไม่ถือ transaction ระหว่างรอ Core: ตรวจ session สดและ CSRF ก่อน แล้วให้ provisioning จัดการ transaction เอง
        const staff = await getSession(db, token)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403)
        const found = await provisionPost({ db, core, staff, token: rawSessionToken(req.headers.cookie) }, path, body)
        if (found === undefined) throw new HttpError('ไม่พบเส้นทางนี้', 404)
        return send(res, found)
      }

      const result = await db.transaction(async (client) => {
        const staff = await getSession(client, token, true)
        if (!staff) throw new HttpError('กรุณาเข้าสู่ระบบ', 401)
        const csrf = req.headers['x-csrf-token']
        if (typeof csrf !== 'string' || !equalSecret(csrf, staff.csrf_token)) {
          throw new HttpError('โทเคนคำขอไม่ถูกต้อง', 403)
        }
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
      send(res, result)
    } catch (err) {
      if (err instanceof HttpError) {
        if (err.status === 429) res.setHeader('Retry-After', '900')
        send(res, { error: err.message }, err.status)
      } else {
        console.error('คำขอคอนโซลไม่สำเร็จ', typeof err === 'object' && err && 'code' in err ? err.code : '')
        send(res, { error: 'ระบบขัดข้อง กรุณาลองใหม่' }, 500)
      }
    }
  })
}
