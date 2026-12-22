import assert from 'node:assert/strict'
import test from 'node:test'
import { HttpError } from '../src/input.ts'
import { assertRetargetable, draftLinks, memberStatus, membersView, targetProblem, type DraftRow } from '../src/provisioning.ts'

// RBAC-404 เทสต์ที่ไม่ใช้ฐานข้อมูล: เกณฑ์เลือก Super User จากสมาชิก, สถานะจาก RBAC-402 และการเปลี่ยนเป้าหมาย (AC-10)

const ids = {
  a: '11111111-1111-4111-8111-111111111111', b: '22222222-2222-4222-8222-222222222222', c: '33333333-3333-4333-8333-333333333333',
  draft: '44444444-4444-4444-8444-444444444444', tenant: '55555555-5555-4555-8555-555555555555',
}

test('RBAC-404 ข้อ 2: สถานะสมาชิกผ่าน allowlist (รวม suspended/removed ของ RBAC-402) ค่าอื่นเป็น unknown', () => {
  for (const status of ['active', 'disabled', 'suspended', 'removed']) assert.equal(memberStatus(status), status)
  for (const status of ['ACTIVE', 'locked', '', null, undefined, 1, { status: 'active' }]) assert.equal(memberStatus(status), 'unknown')
  const view = membersView({
    rbacMode: 'rbac',
    items: [
      { userId: ids.a, displayName: 'ก', status: 'suspended', isSuperUser: true, roles: [] },
      { userId: ids.b, displayName: 'ข', status: 'removed', isSuperUser: false, roles: [] },
      { userId: ids.c, displayName: 'ค', status: 'pending<script>', isSuperUser: false, roles: [] },
    ],
  })
  assert.deepEqual(view.items.map((item) => item.status), ['suspended', 'removed', 'unknown'])
})

test('RBAC-404 ข้อ 1–2: เกณฑ์เป้าหมาย แต่งตั้ง = active และยังไม่เป็น Super User / ถอน = เป็น Super User ในโหมด rbac', () => {
  const m = (status: ReturnType<typeof memberStatus>, isSuperUser = false) => ({ status, isSuperUser })
  assert.equal(targetProblem(undefined, 'assign_super_user', 'rbac'), 'ไม่พบผู้ใช้นี้ในรายชื่อสมาชิกของบริษัท')
  assert.equal(targetProblem(undefined, 'revoke_super_user', 'rbac'), 'ไม่พบผู้ใช้นี้ในรายชื่อสมาชิกของบริษัท')
  assert.equal(targetProblem(m('active'), 'assign_super_user', 'rbac'), undefined)
  assert.equal(targetProblem(m('active'), 'assign_super_user', 'legacy'), undefined, 'cutover บริษัท legacy เลือกสมาชิก active ได้')
  for (const status of ['suspended', 'removed', 'disabled', 'unknown'] as const) {
    assert.match(targetProblem(m(status), 'assign_super_user', 'rbac')!, /ไม่ได้อยู่ในสถานะใช้งาน/)
    assert.match(targetProblem(m(status), 'assign_super_user', 'legacy')!, /ไม่ได้อยู่ในสถานะใช้งาน/)
  }
  assert.match(targetProblem(m('active', true), 'assign_super_user', 'rbac')!, /เป็น Super User อยู่แล้ว/)
  assert.equal(targetProblem(m('active', true), 'revoke_super_user', 'rbac'), undefined)
  // ถอน Super User ที่ถูกระงับได้ (เก็บกวาดสิทธิ์) Core ยังกันคนสุดท้าย
  assert.equal(targetProblem(m('suspended', true), 'revoke_super_user', 'rbac'), undefined)
  assert.match(targetProblem(m('active'), 'revoke_super_user', 'rbac')!, /ไม่ได้เป็น Super User/)
  assert.match(targetProblem(m('active', true), 'revoke_super_user', 'legacy')!, /legacy/)
})

function row(over: Partial<DraftRow> = {}) {
  return {
    operation: 'assign_super_user', status: 'drafted', maybe_sent: false, tenant_id: ids.tenant,
    payload: { action: 'assign', userId: ids.a }, ...over,
  } as Pick<DraftRow, 'operation' | 'status' | 'maybe_sent' | 'tenant_id' | 'payload'>
}
const rejects = (work: () => void, pattern: RegExp) => assert.throws(work, (err: unknown) => err instanceof HttpError && err.status === 409 && pattern.test(err.message))

test('RBAC-404 ข้อ 4 / AC-10: เปลี่ยนเป้าหมายได้เฉพาะร่างแต่งตั้ง/ถอนที่ยังไม่เคยส่ง และต้องเป็นคนใหม่', () => {
  assert.doesNotThrow(() => assertRetargetable(row(), ids.b))
  assert.doesNotThrow(() => assertRetargetable(row({ status: 'approved' }), ids.b), 'อนุมัติแล้วก็เปลี่ยนได้ แต่ได้ร่างใหม่ที่ต้องอนุมัติใหม่')
  assert.doesNotThrow(() => assertRetargetable(row({ operation: 'revoke_super_user', payload: { action: 'revoke', userId: ids.a } }), ids.b))
  rejects(() => assertRetargetable(row({ operation: 'create_tenant', tenant_id: null, payload: { initialSuperUserId: ids.a } }), ids.b), /เฉพาะร่างแต่งตั้งหรือถอน/)
  for (const status of ['submitting', 'unconfirmed', 'executed', 'rejected', 'expired', 'failed', 'cancelled'] as const) {
    rejects(() => assertRetargetable(row({ status }), ids.b), /ยังไม่เคยส่ง/)
  }
  rejects(() => assertRetargetable(row({ maybe_sent: true }), ids.b), /ยังไม่เคยส่ง/)
  rejects(() => assertRetargetable(row(), ids.a), /เป้าหมายเดิม/)
})

test('RBAC-404 ข้อ 5: ชื่อเป้าหมายและลิงก์ร่างมาจาก audit ของร่างนี้ และต้องตรง userId ที่จะส่งจริง', () => {
  const payload = { action: 'assign', userId: ids.b }
  const timeline = [
    { action: 'draft_created', detail: { operation: 'assign_super_user', target: { userId: ids.b, displayName: 'คุณสมศรี\u0007' }, supersedes: ids.draft } },
    { action: 'superseded', detail: { newDraftId: ids.c } },
  ]
  assert.deepEqual(draftLinks({ payload }, timeline), { target: { userId: ids.b, displayName: 'คุณสมศรี' }, supersedes: ids.draft, supersededBy: ids.c })
  // ชื่อใน audit เป็นของคนอื่น (ไม่ตรง payload) → ไม่แสดงชื่อ แสดงเฉพาะ userId ที่ส่งจริง
  const mismatch = [{ action: 'draft_created', detail: { target: { userId: ids.a, displayName: 'คนอื่น' } } }]
  assert.deepEqual(draftLinks({ payload }, mismatch), { target: { userId: ids.b, displayName: null }, supersedes: null, supersededBy: null })
  // ร่างสร้างบริษัท: เป้าหมาย = initialSuperUserId ไม่มีชื่อ (บริษัทใหม่ยังไม่มีสมาชิก)
  assert.deepEqual(draftLinks({ payload: { initialSuperUserId: ids.a } }, []), { target: { userId: ids.a, displayName: null }, supersedes: null, supersededBy: null })
  assert.deepEqual(draftLinks({ payload: { userId: 'not-uuid' } }, [{ action: 'draft_created', detail: { supersedes: 'x' } }]), { target: null, supersedes: null, supersededBy: null })
})
