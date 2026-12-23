import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import test from 'node:test'
import { approverHandoff, classify, membersView, publicDraft, type DraftRow } from '../src/provisioning.ts'

// RBAC-204 เทสต์ที่ไม่ใช้ฐานข้อมูล: allowlist รายชื่อผู้ใช้ในบริษัท และข้อมูลส่งผู้อนุมัติ (ข้อค้างจาก E2E RBAC-203d)

// อัลกอริทึม digest ของ Core (src/internal-api/contract.ts requestDigest) ค่าคาดหวังคำนวณจากโค้ด Core จริงด้วย fixture เดียวกัน
const digestOf = (operation: string, path: string, body: Record<string, unknown>) =>
  createHash('sha256').update(JSON.stringify([operation, path, Object.values(body)])).digest('hex')
const ids = {
  requester: '22222222-2222-4222-8222-222222222222', key: '33333333-3333-4333-8333-333333333333', recipient: '44444444-4444-4444-8444-444444444444',
  confirmation: '55555555-5555-4555-8555-555555555555', approval: '66666666-6666-4666-8666-666666666666', user: '77777777-7777-4777-8777-777777777777',
  tenant: '88888888-8888-4888-8888-888888888888',
}

function draft(over: Partial<DraftRow>): DraftRow {
  return {
    id: randomUUID(), operation: 'create_tenant', tenant_id: null, tenant_label: 'x', approval_id: ids.approval, idempotency_key: ids.key,
    confirmation_ref: ids.confirmation, reason: 'r', payload: {}, status: 'drafted', maybe_sent: false, requested_by: ids.requester,
    requested_by_name: 'เจ้าของ', attempt_count: 0, last_attempt_at: null, last_error_code: null, last_error_message: null, core_request_id: null,
    result: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), expires_at: new Date().toISOString(), ...over,
  }
}

test('RBAC-204 ข้อ 5: รายละเอียดสำหรับผู้อนุมัติมี key และ body ครบ ลำดับตรงสัญญา digest ตรงกับ Core', () => {
  const createPayload = {
    companyName: 'บริษัท ตัวอย่าง จำกัด', taxId: '0105500000001', vatRate: '7.00', initialSuperUserId: ids.recipient,
    confirmationRef: ids.confirmation, reason: 'เปิดบริษัทตามสัญญา', approvalId: ids.approval,
  }
  // Service เก็บ payload ตามลำดับที่สร้าง (สลับลำดับเพื่อพิสูจน์ว่า handoff เรียงใหม่ตามสัญญา)
  const shuffled = Object.fromEntries(Object.entries(createPayload).reverse())
  const handoff = approverHandoff(draft({ payload: shuffled }))
  assert.equal(handoff.idempotencyKey, ids.key)
  assert.equal(handoff.requesterStaffId, ids.requester)
  assert.equal(handoff.tenantId, null)
  assert.deepEqual(Object.keys(handoff.body), ['companyName', 'taxId', 'vatRate', 'initialSuperUserId', 'confirmationRef', 'reason', 'approvalId'])
  assert.equal(handoff.body.taxId, '0105500000001', 'มีเลขภาษีเมื่อระบุ')
  assert.equal(digestOf('tenant.create', '/tenant-provisions', handoff.body), '5269a2530b25ebb82383f1bce744ecee7c6bb1b6e6fd4482ea1280d35e789b7a')

  // ไม่ระบุเลขภาษี: ร่างไม่มีฟิลด์ taxId → handoff ใส่ null (Core normalize แบบเดียวกัน digest เท่ากับไม่ส่ง)
  const { taxId: _omit, ...noTax } = createPayload
  const plain = approverHandoff(draft({ payload: noTax }))
  assert.equal(plain.body.taxId, null)
  assert.equal(digestOf('tenant.create', '/tenant-provisions', plain.body), '9c6dc3e3131c60421d9d7e5ffdc4bb41fa735cafc993b522c96c002517bb5ce7')

  const su = approverHandoff(draft({
    operation: 'assign_super_user', tenant_id: ids.tenant,
    payload: { approvalId: ids.approval, reason: 'แต่งตั้งผู้ดูแล', confirmationRef: ids.confirmation, expectedRbacRevision: 3, userId: ids.user, action: 'assign' },
  }))
  assert.equal(su.tenantId, ids.tenant)
  assert.deepEqual(Object.keys(su.body), ['action', 'userId', 'expectedRbacRevision', 'confirmationRef', 'reason', 'approvalId'])
  assert.equal(digestOf('tenant.super_user.assign', `/tenants/${ids.tenant}/super-users`, su.body), '45c47c5a58dc8be17294debfab6a9d2f2db6ddff76aea64e68e0fb280050dcdc')

  // รายการร่าง/ผลสร้างร่างไม่มี body (เลขภาษี) handoff มีเฉพาะ GET รายละเอียดร่าง (เทสต์ route ใน provisioning.test.ts)
  assert.ok(!JSON.stringify(publicDraft(draft({ payload: shuffled }))).includes('0105500000001'))
})

test('RBAC-204: รายชื่อผู้ใช้จาก Core ผ่าน allowlist เท่านั้น', () => {
  const userId = randomUUID()
  const roleId = randomUUID()
  const view = membersView({
    rbacMode: 'rbac', requestId: 'r', schema: 'tenant000001', nextCursor: 'abc_DEF-1',
    items: [
      {
        userId, displayName: 'คุณ\nเอ', status: 'active', isSuperUser: true, username: 'login-a', email: 'a@example.invalid', phone: '0800000000',
        nationalId: '1100000000000', overrides: [{ scope: 'group:sales', effect: 'allow' }],
        roles: [{ roleId, name: 'Super User', system: true, permissions: ['x'] }, { roleId: 'bad', name: 'x' }],
      },
      { userId: 'not-a-uuid', displayName: 'ทิ้ง' },
    ],
  })
  assert.deepEqual(Object.keys(view).sort(), ['items', 'nextCursor', 'rbacMode'])
  assert.equal(view.items.length, 1)
  assert.deepEqual(view.items[0], { userId, displayName: 'คุณ เอ', status: 'active', isSuperUser: true, roles: [{ roleId, name: 'Super User', system: true }] })
  const text = JSON.stringify(view)
  for (const secret of ['login-a', 'example.invalid', '0800000000', '1100000000000', 'group:sales', 'tenant000001']) assert.ok(!text.includes(secret), secret)
  assert.equal(view.nextCursor, 'abc_DEF-1')
  assert.equal(membersView({ nextCursor: 'a b\n' }).nextCursor, null)

  const legacy = membersView({ rbacMode: 'legacy', items: [{ userId, displayName: 'ข', status: 'active', isSuperUser: true, roles: [{ roleId, name: 'x', system: false }], legacyAdmin: true }] })
  assert.deepEqual(legacy.items[0], { userId, displayName: 'ข', status: 'active', isSuperUser: false, roles: [], legacyAdmin: true }, 'legacy ไม่มีบทบาท/Super User')
  assert.equal(membersView({ rbacMode: 'x', items: [{ userId, status: 'weird' }] }).items[0].status, 'unknown')
})

test('RBAC-204: Core ปิด approval (voided) แล้วคำตอบซ้ำของรหัส final ยังปิดร่างเป็น failed', () => {
  for (const code of ['LAST_SUPER_USER', 'STATE_CONFLICT', 'TARGET_NOT_ELIGIBLE', 'STALE_RBAC_REVISION', 'CUTOVER_NOT_READY', 'IDEMPOTENCY_CONFLICT']) {
    const status = code === 'TARGET_NOT_ELIGIBLE' || code === 'CUTOVER_NOT_READY' ? 422 : 409
    assert.equal(classify({ status, body: { code }, replay: true }, true).status, 'failed', code)
    assert.equal(classify({ status, body: { code }, replay: false }, false).status, 'failed', code)
  }
  for (const [status, code] of [[429, 'RATE_LIMITED'], [503, 'RETRY_LATER'], [409, 'REQUEST_IN_PROGRESS']] as const) {
    assert.equal(classify({ status, body: { code }, replay: false }, true).status, 'unconfirmed', code)
  }
})

test('RBAC-901c: Core ปฏิเสธ 422 CUTOVER_GATE_MISSING (ไม่มีผลตรวจคำตัดสินเจ้าของคู่กับ approval) ปิดร่างเป็น failed ทั้งครั้งแรกและคำตอบซ้ำ', () => {
  const body = { code: 'CUTOVER_GATE_MISSING', error: 'ไม่มีผลตรวจ' }
  const first = classify({ status: 422, body, replay: false }, false)
  const again = classify({ status: 422, body, replay: true }, true)
  for (const outcome of [first, again]) {
    assert.equal(outcome.status, 'failed')
    assert.equal(outcome.code, 'CUTOVER_GATE_MISSING')
    assert.match(outcome.message ?? '', /ผลตรวจคำตัดสิน/)
    assert.equal(outcome.resend, undefined, 'ห้ามชวนส่งซ้ำ: approval ถูกปิดแล้ว ต้องขออนุมัติใหม่พร้อมผลตรวจ')
  }
})
