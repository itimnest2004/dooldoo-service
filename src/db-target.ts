import pg from 'pg'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'

export type Target = 'production' | 'test'

function identity(raw: string | undefined) {
  if (!raw) return null
  try {
    const url = new URL(raw)
    const host = url.hostname.toLowerCase().replace(/\.+$/, '')
    const database = decodeURIComponent(url.pathname.slice(1)).toLowerCase()
    const user = decodeURIComponent(url.username).toLowerCase()
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !host || !database) return null
    const project = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(host)?.[1]
      ?? (host.endsWith('.supabase.com') ? /\.([a-z0-9]+)$/.exec(user)?.[1] : undefined)
    return { host, database, project }
  } catch {
    return null
  }
}

export function resolveDatabaseUrl(target: Target, env = process.env): string {
  if (target !== 'test' && target !== 'production') throw new Error('ต้องระบุสภาพแวดล้อมฐานข้อมูล')
  if (target === 'production' && (env.NODE_ENV === 'test' || env.NODE_ENV === 'development' || env.NODE_TEST_CONTEXT || env.DOOLDOO_DB_TARGET === 'test')) {
    throw new Error('สภาพแวดล้อมทดสอบใช้ฐานจริงไม่ได้')
  }
  const key = target === 'test' ? 'DATABASE_URL_TEST' : 'DATABASE_URL'
  const url = env[key]
  const selected = identity(url)
  if (!url || !selected) throw new Error(`กรุณาตั้ง ${key} เป็น URL ของ PostgreSQL`)
  const production = identity(env.DATABASE_URL)
  if (target === 'test' && production) {
    const same = selected.project && production.project
      ? selected.project === production.project
      : selected.host === production.host && selected.database === production.database
    if (same) throw new Error('ฐานทดสอบต้องแยกจากฐานจริง')
  }
  return url
}

export async function openDatabase(target: Target) {
  const url = new URL(resolveDatabaseUrl(target))
  const variable = target === 'test' ? 'DATABASE_CA_CERT_TEST' : 'DATABASE_CA_CERT'
  const setting = process.env[variable]?.trim()
  let ca: string | undefined
  if (setting) {
    try {
      ca = setting.startsWith('-----BEGIN CERTIFICATE-----')
        ? setting.replace(/\\r\\n|\\n/g, '\n')
        : readFileSync(setting, 'utf8')
      const certificates = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
      if (!certificates || certificates.some((pem) => !new X509Certificate(pem).ca)) throw new Error()
    } catch {
      throw new Error(`กรุณาตั้ง ${variable} เป็นไฟล์หรือข้อความ CA แบบ PEM ที่ถูกต้อง`)
    }
  }
  const pool = new pg.Pool({
    host: url.hostname,
    port: Number(url.port || 5432),
    database: decodeURIComponent(url.pathname.slice(1)),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: { rejectUnauthorized: true, ca },
    connectionTimeoutMillis: 5000,
    query_timeout: 20_000,
    application_name: 'dooldoo-service',
  })
  try {
    // ตรวจ marker ของ core ก่อนเปิดเซิร์ฟเวอร์หรือเขียนข้อมูล
    const { rows } = await pool.query('SELECT env FROM dooldoo.environment')
    if (rows.length !== 1 || rows[0].env !== target) {
      throw new Error('เครื่องหมายสภาพแวดล้อมของฐานข้อมูลไม่ตรงกับคำสั่ง')
    }
    return pool
  } catch (err) {
    await pool.end()
    if (err instanceof Error && 'code' in err && typeof err.code === 'string' && /^[A-Z0-9_]+$/.test(err.code)) {
      throw new Error(`เชื่อมต่อหรืออ่านเครื่องหมายฐานข้อมูลไม่ได้ (${err.code})`)
    }
    throw err
  }
}
