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

  // RBAC-19 ไม่มีโหมด legacy แล้ว: ค่าโหมดอื่นจาก 'rbac' = unknown ไม่ส่งบทบาท/Super User/ธง legacyAdmin ต่อ
  const legacy = membersView({ rbacMode: 'legacy', items: [{ userId, displayName: 'ข', status: 'active', isSuperUser: true, roles: [{ roleId, name: 'x', system: false }], legacyAdmin: true }] })
  assert.equal(legacy.rbacMode, 'unknown')
  assert.deepEqual(legacy.items[0], { userId, displayName: 'ข', status: 'active', isSuperUser: false, roles: [] }, 'โหมดไม่รู้จักไม่มีบทบาท/Super User')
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
    // FIX-1224-B (B-11) ข้อความบอกสิ่งที่ต้องทำ (ขออนุมัติใหม่) ไม่พูดถึงด่านย้ายระบบสิทธิ์/รหัสภายใน
    assert.match(outcome.message ?? '', /ขออนุมัติใหม่/)
    assert.doesNotMatch(outcome.message ?? '', /rbac|cutover|legacy|ผลตรวจคำตัดสิน|สิทธิ์เก่า|สิทธิ์ใหม่|[A-Z]+-\d+/i)
    assert.equal(outcome.resend, undefined, 'ห้ามชวนส่งซ้ำ: approval ถูกปิดแล้ว ต้องขออนุมัติใหม่พร้อมผลตรวจ')
  }
})

test('FIX2-1224-B B-11: รายละเอียดบันทึกที่หน้าจอได้ผ่าน allowlist รหัสผลแปลงเป็นไทย มีเลขอ้างอิง ไม่มีรหัสดิบ/คำศัพท์ภายใน', async () => {
  const { auditView, auditCodeText } = await import('../src/audit-view.ts')
  const forbidden = /rbac|cutover|legacy|revision|STALE|[A-Z]{3,}_[A-Z_]+/i
  for (const code of ['STALE_RBAC_REVISION', 'CUTOVER_NOT_READY', 'CUTOVER_GATE_MISSING', 'SOMETHING_NEW_FROM_CORE']) {
    const view = auditView({
      source: 'provision', action: 'result',
      detail: { code, replay: true, rbacRevision: 7, cutoverGate: 'missing', draftId: ids.key, operation: 'assign_super_user', tenantLabel: 'บริษัท ก' },
    })
    // facts แสดงตรงบนจอ: ห้ามมีรหัสดิบ/คำศัพท์ภายในทั้งหมด · detail.operation เป็นรหัสที่หน้าจอแปลงเป็นชื่อไทย (operationLabels ใน ui/src/admin.tsx)
    assert.doesNotMatch(JSON.stringify(view.facts), forbidden, code)
    assert.doesNotMatch(JSON.stringify(view.detail), /rbac|cutover|legacy|revision|STALE/i, code)
    assert.ok(['create_tenant', 'assign_super_user', 'revoke_super_user'].includes(view.detail.operation as string))
    assert.equal(view.facts[0].label, 'ผล')
    assert.equal(view.facts[0].value, auditCodeText(code))
    assert.ok(view.facts.some((f) => f.label === 'เลขคำขอสร้างบริษัท/Super User' && f.value === ids.key), 'แสดงเลขอ้างอิงแทนรหัสดิบ')
    assert.deepEqual(Object.keys(view.detail), ['operation'], 'ส่งเฉพาะคีย์ที่หน้าจอใช้สรุป')
  }
  assert.match(auditCodeText('STALE_RBAC_REVISION'), /สร้างคำขอใหม่/)
  assert.equal(auditCodeText('SOMETHING_NEW_FROM_CORE'), 'ไม่สำเร็จ')
  // คีย์ที่หน้าจอสรุปใช้ยังอยู่ ค่าที่ไม่ใช่รูปแบบที่รู้จักไม่แสดง
  const console = auditView({ detail: { username: 'staff-a', after: ['support'], requestId: 'req-1', scope: 'edit', minutes: 30, token: 'x'.repeat(64) } })
  assert.deepEqual(console.detail, { username: 'staff-a', after: ['support'] })
  assert.deepEqual(console.facts.map((f) => f.label), ['ขอบเขต', 'ระยะเวลา', 'เลขอ้างอิงคำขอที่ Core'])
})

test('FIX3-1224-B B-11 รอบ 3: ค่าของแต่ละคีย์ตรวจตามชุดที่อนุญาต รหัสที่ไม่มีคำแปล = null · เหตุผล/หมายเหตุปิดรหัสงานและคำศัพท์ภายใน', async () => {
  const { auditView } = await import('../src/audit-view.ts')
  const view = auditView({ detail: {
    module: 'legacy_ledger', includes: ['hr', 'rbac_shadow'], username: 'staff-a', after: ['support', 'rbac_admin'],
    operation: 'cutover_switch', kind: 'fax', note: 'ตาม FIX2-1224-B และ RBAC-204 ระบบสิทธิ์ใหม่', reason: 'ลูกค้าขอ (CON-SUPPORT) ชำระแล้ว cutover',
  } })
  assert.deepEqual(view.detail, {
    module: null, includes: ['hr'], username: 'staff-a', after: ['support', null],
    operation: null, kind: null, note: 'ตาม … และ … …', reason: 'ลูกค้าขอ (…) ชำระแล้ว …',
  })
  // ค่าที่รู้จักผ่านตามเดิม
  const known = auditView({ detail: { module: 'transportation', operation: 'create_tenant', kind: 'call', reason: 'ลูกค้าค้างชำระ 3 เดือน เลขเรื่อง HD-000123' } })
  assert.deepEqual(known.detail, { module: 'transportation', operation: 'create_tenant', kind: 'call', reason: 'ลูกค้าค้างชำระ 3 เดือน เลขเรื่อง HD-000123' })
  // payload ทั้งก้อนไม่มีรหัสงาน/คำศัพท์ภายใน/รหัสที่ไม่มีคำแปล
  assert.doesNotMatch(JSON.stringify(view.detail), /legacy|rbac|cutover|fax|FIX2|CON-SUPPORT|ระบบสิทธิ์ใหม่/i)
  // ชนิดผิด = null (ไม่ส่งค่าดิบ)
  assert.deepEqual(auditView({ detail: { module: 7, after: 'support', note: { x: 1 }, username: 'a b' } }).detail, { module: null, after: null, note: null, username: null })
})
