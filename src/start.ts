import { database } from './db.ts'
import { openDatabase, type Target } from './db-target.ts'
import { coreFromEnv } from './core-client.ts'
import { createService } from './server.ts'
import { sweepExpiredDrafts } from './provisioning.ts'

const target = process.argv[2] as Target

try {
  const port = Number(process.env.PORT || 3100)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('พอร์ตไม่ถูกต้อง')
  const origin = process.env.SERVICE_ORIGIN || (target === 'test' ? `http://127.0.0.1:${port}` : '')
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    throw new Error('กรุณาตั้ง SERVICE_ORIGIN เป็น origin ของคอนโซล')
  }
  if (parsed.origin !== origin || !['http:', 'https:'].includes(parsed.protocol) || (target === 'production' && parsed.protocol !== 'https:')) {
    throw new Error('SERVICE_ORIGIN ต้องเป็น origin ของคอนโซล ใช้ HTTPS บนเซิร์ฟเวอร์จริง')
  }
  const setupToken = process.env.SERVICE_SETUP_TOKEN || undefined
  if (setupToken && setupToken.length < 32) throw new Error('SERVICE_SETUP_TOKEN ต้องมีอย่างน้อย 32 ตัวอักษร')
  const pool = await openDatabase(target)
  const core = coreFromEnv()
  if (!core.client) console.warn(`ยังไม่ได้เชื่อมต่อ Core: ปิดส่วนจัดการบริษัทและ Super User (${core.reason ?? 'ตั้งค่าไม่ครบ'})`)
  const db = database(pool)
  const server = createService(db, { origin, setupToken, core, trustLocalProxy: process.env.DOOLDOO_TRUST_LOCAL_PROXY === '1' })
  // RBAC-902 L-6 งานกวาดร่างหมดอายุของระบบ (GET ไม่เขียนแล้ว) ทุก 5 นาที ไม่ log รายละเอียดร่าง
  const sweep = () => sweepExpiredDrafts(db).catch(() => console.error('กวาดร่างหมดอายุไม่สำเร็จ จะลองใหม่รอบถัดไป'))
  const sweeper = setInterval(sweep, 5 * 60_000)
  sweeper.unref()
  void sweep()
  server.on('error', () => {
    console.error('เปิดคอนโซลไม่ได้ ตรวจสอบพอร์ตของบริการ')
    clearInterval(sweeper)
    process.exitCode = 1
    void pool.end()
  })
  server.listen(port, '127.0.0.1', () => console.log(`เปิดคอนโซลแล้ว (พอร์ต ${port})`))
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      clearInterval(sweeper)
      server.close(() => void pool.end())
    })
  }
} catch (err) {
  console.error('เปิดคอนโซลไม่สำเร็จ', err instanceof Error && !('code' in err) ? err.message : '')
  process.exitCode = 1
}
