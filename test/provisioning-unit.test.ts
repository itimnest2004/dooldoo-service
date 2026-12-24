import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { safeCode, safeRequestId, type CoreResult } from '../src/core-client.ts'
import { classify, rbacRevision, tenantDetailView, tenantSummaryView } from '../src/provisioning.ts'

// เทสต์ที่ไม่ใช้ฐานข้อมูล สำหรับข้อแก้ RBAC-11 ฝั่ง Service

const reply = (status: number, body: Record<string, unknown> = {}): CoreResult => ({ status, body, replay: false })

test('RBAC-11 M-3: ผลที่ไม่ยืนยันหลังเคยส่งต้องคงเป็น unconfirmed ไม่ปิดเป็น failed', () => {
  // ส่งครั้งแรกแล้วได้ 404 (route ไม่เปิด) แปลว่าไม่ได้ทำ ปิดได้
  assert.equal(classify(reply(404, { code: 'NOT_FOUND' }), false).status, 'failed')
  // เคยส่งแล้ว (อาจ commit แต่ผลหาย) แล้ว Core ปิด flag ได้ 404 ห้ามสรุปว่า failed
  const closed = classify(reply(404, { code: 'NOT_FOUND' }), true)
  assert.equal(closed.status, 'unconfirmed')
  assert.equal(closed.resend, true)
  const expired = classify(reply(409, { code: 'REPLAY_WINDOW_EXPIRED' }), true)
  assert.equal(expired.status, 'unconfirmed')
  assert.equal(expired.resend, false)
  assert.equal(classify(reply(418, {}), true).status, 'unconfirmed')
  // รหัสที่ Core ตอบหลังตรวจ ledger ยืนยันว่าไม่ commit ปิดเป็น failed ได้แม้เคยส่ง
  for (const code of ['STALE_RBAC_REVISION', 'LAST_SUPER_USER', 'IDEMPOTENCY_CONFLICT', 'CUTOVER_NOT_READY']) {
    assert.equal(classify(reply(409, { code }), true).status, 'failed', code)
  }
  assert.equal(classify(reply(201, {}), true).status, 'executed')
  assert.equal(classify(reply(503, { code: 'RETRY_LATER' }), false).status, 'unconfirmed')
  assert.equal(classify(reply(403, { code: 'APPROVAL_REQUIRED' }), false).status, 'drafted')
})

test('RBAC-11 M-2: ข้อมูลบริษัทจาก Core ผ่าน allowlist เท่านั้น', () => {
  const tenantId = randomUUID()
  const leaked = {
    tenantId, tenantCode: 'S000001', companyName: 'บริษัท\nทดสอบ', status: 'active', schema: 'tenant_x', taxId: '0105500000000',
    entitlements: { hr: true, payroll: 'yes', transportation: false, extra: true }, owner: { email: 'a@example.invalid' },
  }
  const view = tenantSummaryView(leaked)
  assert.deepEqual(Object.keys(view).sort(), ['companyName', 'entitlements', 'status', 'tenantCode', 'tenantId'])
  // MOD-HR-1224 HR รวมเงินเดือน: hr จริง = ทั้งคู่ (ค่า 'yes' ที่ไม่ใช่ boolean ไม่นับ)
  assert.deepEqual(view.entitlements, { hr: true, payroll: true, transportation: false })
  assert.equal(view.companyName, 'บริษัท ทดสอบ')
  const detail = tenantDetailView({
    tenant: leaked, rbacMode: 'rbac', rbacRevision: 3, activeSuperUserCount: 1, schema: 'tenant_x', requestId: 'r',
    superUsers: [{ userId: randomUUID(), displayName: 'คุณเอ', email: 'a@example.invalid', phone: '0' }, { userId: 'not-uuid' }],
  })
  const text = JSON.stringify(detail)
  for (const secret of ['tenant_x', '0105500000000', 'example.invalid']) assert.ok(!text.includes(secret), secret)
  assert.equal(detail.superUsers?.length, 1)
  assert.equal(tenantDetailView({ rbacMode: 'x', rbacRevision: -1 }).rbacMode, 'unknown')
  assert.equal(tenantDetailView({ rbacRevision: -1 }).rbacRevision, null)
})

test('RBAC-11 L: revision และค่าที่เข้า log ต้องอยู่ในรูปแบบคงที่', () => {
  assert.equal(rbacRevision(0), 0)
  assert.equal(rbacRevision('12'), 12)
  for (const bad of ['', null, true, [], -1, 1.5, '1e3', undefined]) assert.throws(() => rbacRevision(bad), String(bad))
  assert.equal(safeCode('STALE_RBAC_REVISION'), 'STALE_RBAC_REVISION')
  assert.equal(safeCode('X\ninjected=1'), undefined)
  assert.equal(safeRequestId('req-1:abc'), 'req-1:abc')
  assert.equal(safeRequestId('a b\nfake log'), undefined)
})

test('MOD-HR-1224: payload ที่มีรหัส HR หรือเงินเดือนตัวเดียวแสดงเป็นโมดูล HR ทั้งคู่', () => {
  const view = (entitlements: Record<string, unknown>) => tenantSummaryView({ tenantId: randomUUID(), entitlements }).entitlements
  assert.deepEqual(view({ payroll: true }), { hr: true, payroll: true, transportation: false })
  assert.deepEqual(view({ hr: true }), { hr: true, payroll: true, transportation: false })
  assert.deepEqual(view({ payroll: 'yes', transportation: true }), { hr: false, payroll: false, transportation: true })
  assert.deepEqual(view({}), { hr: false, payroll: false, transportation: false })
})
