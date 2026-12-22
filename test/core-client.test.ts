import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { coreEnvNames, coreFromEnv, CoreTransportError, type CoreLog } from '../src/core-client.ts'
import { startCoreStub } from './helpers/core-stub.ts'
import { testPki } from './helpers/certs.ts'

const session = 'sess-' + randomUUID()
// ค่าสังเคราะห์ที่ต้องไม่ปรากฏใน log
const sentinel = 'prodpass-' + randomUUID()

test('ไคลเอนต์ Core: mTLS, header ตามสัญญา, ลองซ้ำด้วยคีย์เดิม และไม่ log ความลับ', async (t) => {
  const pki = testPki()
  const stub = await startCoreStub({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca }, (token) => token === session)
  const logs: string[] = []
  const log: CoreLog = (entry) => logs.push(JSON.stringify(entry))
  const consoleLines: string[] = []
  const originals = { info: console.info, error: console.error, warn: console.warn, log: console.log }
  for (const name of ['info', 'error', 'warn', 'log'] as const) console[name] = (...args: unknown[]) => { consoleLines.push(args.join(' ')) }
  t.after(async () => {
    Object.assign(console, originals)
    await stub.close()
    pki.cleanup()
  })
  const env = {
    [coreEnvNames.url]: stub.url, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca,
  }
  const setup = coreFromEnv(env, log)
  assert.ok(setup.client, 'ตั้งค่าครบต้องเชื่อมต่อได้')
  const core = setup.client
  const call = { sessionToken: session }

  await t.test('ส่ง client certificate และ header ที่สัญญากำหนด ไม่ส่ง cookie/Authorization', async () => {
    const list = await core.listTenants(call, { q: 'abc', limit: 10 })
    assert.equal(list.status, 200)
    const seen = stub.seen.at(-1)!
    assert.equal(seen.peer, 'dooldoo-service')
    assert.equal(seen.method, 'GET')
    assert.equal(seen.path, '/internal/v1/tenants?q=abc&limit=10')
    assert.equal(seen.headers['x-service-session'], session)
    assert.equal(seen.headers.accept, 'application/json')
    assert.equal(seen.headers.cookie, undefined)
    assert.equal(seen.headers.authorization, undefined)
    assert.equal(seen.headers['idempotency-key'], undefined, 'GET ไม่ต้องมี Idempotency-Key')
  })

  await t.test('RBAC-204 รายชื่อผู้ใช้ในบริษัท: GET อย่างเดียว path คงที่ ไม่มี Idempotency-Key และรหัสบริษัทต้องเป็น UUID', async () => {
    const tenant = stub.addTenant('บริษัทรายชื่อผู้ใช้', 'rbac', 1)
    stub.members.set(tenant.tenantId, { rbacMode: 'rbac', items: [] })
    const result = await core.listMembers(call, tenant.tenantId.toUpperCase(), { cursor: 'abc', limit: 50 })
    assert.equal(result.status, 200)
    const seen = stub.seen.at(-1)!
    assert.equal(seen.method, 'GET')
    assert.equal(seen.path, `/internal/v1/tenants/${tenant.tenantId}/members?cursor=abc&limit=50`)
    assert.equal(seen.headers['x-service-session'], session)
    assert.equal(seen.headers['idempotency-key'], undefined)
    assert.equal(seen.headers['content-type'], undefined)
    await assert.rejects(core.listMembers(call, '../tenants'), (err: unknown) => err instanceof CoreTransportError && err.code === 'CONFIG')
    assert.ok(logs.some((line) => line.includes('"operation":"tenants.members"')))
  })

  await t.test('POST ใช้ JSON, Idempotency-Key UUID v4 และ body ตาม allowlist', async () => {
    const approvalId = randomUUID()
    stub.approve(approvalId, 'approver-1', 'owner-1')
    const key = randomUUID()
    const body = { companyName: 'บริษัททดสอบ A', vatRate: '7.00', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ทดสอบสัญญา', approvalId }
    const created = await core.createTenant(call, key, body)
    assert.equal(created.status, 201)
    assert.ok(created.requestId)
    const seen = stub.seen.at(-1)!
    assert.equal(seen.method, 'POST')
    assert.equal(seen.path, '/internal/v1/tenant-provisions')
    assert.equal(seen.headers['content-type'], 'application/json')
    assert.equal(seen.headers['idempotency-key'], key)
    assert.match(String(seen.headers['idempotency-key']), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    assert.deepEqual(seen.body, body)
  })

  await t.test('ลองซ้ำด้วยคีย์เดิมได้ผลเดิม (replay) และไม่สร้างบริษัทซ้ำ ข้อมูลต่างกันได้ 409', async () => {
    const approvalId = randomUUID()
    stub.approve(approvalId, 'approver-1', 'owner-1')
    const key = randomUUID()
    const body = { companyName: 'บริษัททดสอบ B', vatRate: '7.00', initialSuperUserId: randomUUID(), confirmationRef: randomUUID(), reason: 'ทดสอบ retry', approvalId }
    const before = stub.tenants.size
    stub.control.dropNextResponse = true // Core commit แล้วแต่ผลตอบหาย
    await assert.rejects(core.createTenant(call, key, body), (err: unknown) => err instanceof CoreTransportError && err.code === 'NETWORK')
    assert.equal(stub.tenants.size, before + 1)
    const retry = await core.createTenant(call, key, body)
    assert.equal(retry.status, 201)
    assert.equal(retry.replay, true)
    assert.equal(stub.tenants.size, before + 1, 'ห้ามสร้างซ้ำ')
    const keys = stub.seen.filter((r) => r.method === 'POST').slice(-2).map((r) => r.headers['idempotency-key'])
    assert.equal(keys[0], keys[1])
    const changed = await core.createTenant(call, key, { ...body, reason: 'เปลี่ยนเหตุผล' })
    assert.equal(changed.status, 409)
    assert.equal(changed.body.code, 'IDEMPOTENCY_CONFLICT')
  })

  await t.test('ไม่มีอนุมัติ → 403 APPROVAL_REQUIRED และ session ไม่ถูกต้อง → 401', async () => {
    const body = { action: 'assign', userId: randomUUID(), expectedRbacRevision: 0, confirmationRef: randomUUID(), reason: 'ทดสอบ', approvalId: randomUUID() }
    const tenant = stub.addTenant('บริษัท legacy')
    const denied = await core.changeSuperUser(call, tenant.tenantId, randomUUID(), body)
    assert.equal(denied.status, 403)
    assert.equal(denied.body.code, 'APPROVAL_REQUIRED')
    const invalid = await core.getTenant({ sessionToken: 'wrong-session' }, tenant.tenantId)
    assert.equal(invalid.status, 401)
  })

  await t.test('ใบรับรองจาก CA อื่นต่อ Core ไม่ได้ และคำขอที่ไม่มี session/UUID เสียหายถูกปฏิเสธก่อนส่ง', async () => {
    const stranger = coreFromEnv({ ...env, [coreEnvNames.cert]: pki.strangerPaths.cert, [coreEnvNames.key]: pki.strangerPaths.key }, log)
    await assert.rejects(stranger.client!.listTenants(call), CoreTransportError)
    const requests = stub.seen.length
    await assert.rejects(core.listTenants({ sessionToken: '' }), (e: unknown) => e instanceof CoreTransportError && e.code === 'CONFIG')
    await assert.rejects(core.getTenant(call, '../etc/passwd'), CoreTransportError)
    await assert.rejects(core.createTenant(call, 'not-a-uuid', {}), CoreTransportError)
    assert.equal(stub.seen.length, requests)
  })

  await t.test('log และ console ไม่มี token, private key, รหัสผ่านหรือ cookie', async () => {
    await core.listTenants({ sessionToken: session })
    await core.getTenant({ sessionToken: sentinel }, randomUUID()) // 401 ด้วยค่าสังเคราะห์
    const everything = [...logs, ...consoleLines].join('\n')
    assert.ok(logs.length > 3)
    for (const secret of [session, sentinel, 'PRIVATE KEY', pki.client.key.split('\n')[1], 'BEGIN CERTIFICATE', 'x-service-session']) {
      assert.ok(!everything.toLowerCase().includes(secret.toLowerCase()), `log ต้องไม่มี ${secret.slice(0, 12)}`)
    }
    for (const entry of logs) assert.deepEqual(Object.keys(JSON.parse(entry)).sort().filter((k) => !['operation', 'status', 'code', 'requestId', 'ms'].includes(k)), [])
  })

  await t.test('หมุนใบรับรองระหว่างทางโดยไม่ต้องรีสตาร์ต (โหลดใหม่เมื่อไฟล์เปลี่ยน)', async () => {
    const before = await core.listTenants(call)
    assert.equal(before.status, 200)
    const { writeFileSync } = await import('node:fs')
    writeFileSync(pki.paths.cert, pki.stranger.cert) // ใบเดิมถูกเปลี่ยนเป็นใบจาก CA อื่น
    writeFileSync(pki.paths.key, pki.stranger.key)
    await assert.rejects(core.listTenants(call), CoreTransportError)
    writeFileSync(pki.paths.cert, pki.client.cert)
    writeFileSync(pki.paths.key, pki.client.key)
    assert.equal((await core.listTenants(call)).status, 200)
  })
})

test('ไม่ตั้ง env หรือ URL ไม่ปลอดภัย → ปิดฟีเจอร์ "ยังไม่ได้เชื่อมต่อ Core"', () => {
  const none = coreFromEnv({})
  assert.equal(none.client, undefined)
  assert.deepEqual(none.missing, Object.values(coreEnvNames))
  const pki = testPki()
  try {
    const base = { [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca }
    for (const url of ['http://127.0.0.1:8443', 'https://core.example.com', 'https://127.0.0.1:8443/path', 'https://user:pw@127.0.0.1:8443', 'ftp://127.0.0.1']) {
      assert.equal(coreFromEnv({ ...base, [coreEnvNames.url]: url }).client, undefined, url)
    }
    assert.equal(coreFromEnv({ ...base, [coreEnvNames.url]: 'https://127.0.0.1:8443' }).client !== undefined, true)
    assert.equal(coreFromEnv({ ...base, [coreEnvNames.url]: 'https://[::1]:8443' }).client !== undefined, true)
    assert.equal(coreFromEnv({ ...base, [coreEnvNames.url]: 'https://localhost:8443', [coreEnvNames.key]: pki.paths.key + '.missing' }).client, undefined)
  } finally {
    pki.cleanup()
  }
})

test('RBAC-11 M-1: เส้นตายรวมตัดคำขอแม้ Core ส่งข้อมูลทีละน้อย (timeout ของ socket เป็นแบบ idle)', async () => {
  const { createServer } = await import('node:https')
  const { once } = await import('node:events')
  const pki = testPki()
  const timers: NodeJS.Timeout[] = []
  const server = createServer({ key: pki.server.key, cert: pki.server.cert, ca: pki.ca, requestCert: true, rejectUnauthorized: true }, (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.write('{"items":[')
    timers.push(setInterval(() => res.write(' '), 100)) // ทุก 100ms ไม่เคยเงียบเกิน idle timeout
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as import('node:net').AddressInfo
  try {
    const setup = coreFromEnv({
      [coreEnvNames.url]: `https://127.0.0.1:${port}`, [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca,
    }, () => {})
    const started = Date.now()
    await assert.rejects(setup.client!.listTenants({ sessionToken: session, timeoutMs: 600 }), (e: unknown) => e instanceof CoreTransportError && e.code === 'TIMEOUT')
    assert.ok(Date.now() - started < 3000)
  } finally {
    for (const timer of timers) clearInterval(timer)
    server.closeAllConnections()
    server.close()
    pki.cleanup()
  }
})
