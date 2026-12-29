import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import type { Database } from '../src/db.ts'
import { clientIp } from '../src/request-ip.ts'
import { createService } from '../src/server.ts'

const from = (peer: string | undefined, realIp?: string | string[]) =>
  ({ socket: { remoteAddress: peer }, headers: { 'x-real-ip': realIp } }) as Parameters<typeof clientIp>[0]

test('SVC-PROXY-IP: เชื่อ X-Real-IP เฉพาะ proxy บน loopback ที่เปิดตั้งค่าไว้', () => {
  assert.equal(clientIp(from('127.0.0.1', '203.0.113.7'), true), '203.0.113.7')
  assert.equal(clientIp(from('::1', '2001:db8::7'), true), '2001:db8::7')
  assert.equal(clientIp(from('127.0.0.1', '203.0.113.7'), false), '127.0.0.1', 'ปิดตั้งค่า = ไม่อ่าน header')
  assert.equal(clientIp(from('198.51.100.9', '203.0.113.7'), true), '198.51.100.9', 'peer ภายนอกปลอม header ไม่ได้')
  for (const bad of ['', 'abc', '203.0.113.7, 198.51.100.1', 'fe80::1%eth0', undefined, ['203.0.113.7']]) {
    assert.equal(clientIp(from('127.0.0.1', bad), true), '127.0.0.1')
  }
  assert.equal(clientIp(from(undefined), true), 'unknown')
})

// ข้อมูลเข้าผิดรูปถูกปฏิเสธก่อนถึงฐาน แต่ยังนับครั้ง จึงทดสอบตัวจำกัดได้โดยไม่ใช้ฐาน
const noDb = { query() { throw new Error('ไม่ควรถึงฐาน') }, transaction() { throw new Error('ไม่ควรถึงฐาน') } } as unknown as Database

for (const trustLocalProxy of [true, false]) {
  test(`SVC-PROXY-IP: ตัวจำกัดการเข้าสู่ระบบ${trustLocalProxy ? 'แยกตามผู้ใช้หลัง proxy' : 'ไม่เชื่อ header เมื่อปิดตั้งค่า'}`, async (t) => {
    const origin = 'https://console.example'
    const app = createService(noDb, { origin, trustLocalProxy }).listen(0, '127.0.0.1')
    t.after(() => new Promise<void>((resolve) => { app.close(() => resolve()); app.closeAllConnections() }))
    await once(app, 'listening')
    const { port } = app.address() as AddressInfo
    const login = async (ip: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin, 'X-Service-Request': '1', 'X-Real-IP': ip },
        body: '{}',
      })
      await res.arrayBuffer()
      return res.status
    }
    for (let attempt = 0; attempt < 20; attempt++) assert.equal(await login('203.0.113.7'), 400)
    assert.equal(await login('203.0.113.7'), 429)
    assert.equal(await login('203.0.113.8'), trustLocalProxy ? 400 : 429)
  })
}
