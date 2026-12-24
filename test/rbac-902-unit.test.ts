import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { approverHandoff, CLOSED_DRAFT_STATUSES, publicDraft, scrubbedPayload, scrubTaxIdSql, type DraftStatus } from '../src/provisioning.ts'

// RBAC-902 (RBAC-11 L-5) เลขภาษีถูกล้างเมื่อร่างปิดเท่านั้น เทสต์ที่ไม่ใช้ฐานข้อมูล

const OPEN: DraftStatus[] = ['drafted', 'approved', 'submitting', 'unconfirmed']
const CLOSED: DraftStatus[] = ['executed', 'cancelled', 'rejected', 'failed', 'expired']
const payload = () => ({
  companyName: 'บริษัท ตัวอย่าง จำกัด', taxId: '0105500000001', vatRate: '7.00', initialSuperUserId: '00000000-0000-4000-8000-000000000001',
  confirmationRef: '00000000-0000-4000-8000-000000000002', reason: 'ทดสอบ', approvalId: '00000000-0000-4000-8000-000000000003',
})

test('RBAC-902 L-5: ร่างที่ปิดแล้วไม่เก็บ taxId แต่ยังรู้ว่าเคยระบุ', () => {
  assert.deepEqual([...CLOSED_DRAFT_STATUSES].sort(), [...CLOSED].sort())
  for (const status of CLOSED) {
    const scrubbed = scrubbedPayload(status, payload())
    assert.equal('taxId' in scrubbed, false, status)
    assert.equal(scrubbed.taxIdProvided, true, status)
    assert.equal(JSON.stringify(scrubbed).includes('0105500000001'), false, status)
    assert.equal(scrubbed.companyName, payload().companyName, status)
  }
  // ร่างที่ไม่ระบุเลขภาษีไม่ถูกเติมธง
  const { taxId: _none, ...withoutTax } = payload()
  assert.deepEqual(scrubbedPayload('executed', withoutTax), withoutTax)
})

test('RBAC-902 L-5: ร่างที่ยังเปิดคง taxId ไว้ เพื่อให้ digest ที่ผู้อนุมัติบันทึกตรงตอนส่งซ้ำ', () => {
  for (const status of OPEN) {
    assert.deepEqual(scrubbedPayload(status, payload()), payload(), status)
  }
  const row = {
    id: '00000000-0000-4000-8000-000000000004', operation: 'create_tenant', tenant_id: null, tenant_label: 'x', approval_id: payload().approvalId,
    idempotency_key: '00000000-0000-4000-8000-000000000005', confirmation_ref: payload().confirmationRef, reason: 'ทดสอบ',
    payload: scrubbedPayload('unconfirmed', payload()), status: 'unconfirmed', maybe_sent: true, requested_by: '00000000-0000-4000-8000-000000000006',
    requested_by_name: 'ผู้ขอ', attempt_count: 1, last_attempt_at: null, created_at: new Date(), expires_at: new Date(),
  } as any
  assert.equal(approverHandoff(row).body.taxId, '0105500000001')
})

test('RBAC-902 L-5: SQL ล้างด้วย payload - taxId เฉพาะสถานะปิด', () => {
  const always = scrubTaxIdSql()
  assert.match(always, /payload - 'taxId'/)
  assert.match(always, /payload \? 'taxId'/)
  const conditional = scrubTaxIdSql('$2::text')
  assert.match(conditional, /payload - 'taxId'/)
  for (const status of CLOSED) assert.ok(conditional.includes(`'${status}'`), status)
  for (const status of OPEN) assert.equal(conditional.includes(`'${status}'`), false, status)
})

test('RBAC-902 L-5: ทุก UPDATE ที่ปิดร่างล้าง taxId ในคำสั่งเดียวกัน และ UPDATE ที่ไม่ปิดร่างไม่ล้าง', () => {
  const source = readFileSync(new URL('../src/provisioning.ts', import.meta.url), 'utf8')
  const updates = [...source.matchAll(/`\s*UPDATE dooldoo_service\.provision_draft\s+SET status = ([^,\n]+),([\s\S]*?)`/g)]
  // RBAC-902 L-6 รวม UPDATE หมดอายุสองจุดเดิม (กวาดตอน GET / ตอนส่ง) เป็นคำสั่งเดียวใน expireDrafts จึงเหลือ 6 คำสั่ง ปิดร่าง 5
  assert.ok(updates.length >= 6, `พบ UPDATE ${updates.length} คำสั่ง`)
  let closing = 0
  for (const [statement, target, rest] of updates) {
    const literal = /^'(\w+)'$/.exec(target.trim())?.[1]
    if (literal && !CLOSED.includes(literal as DraftStatus)) {
      assert.equal(statement.includes('scrubTaxIdSql'), false, `สถานะ ${literal} ต้องไม่ล้าง taxId`)
      continue
    }
    closing += 1
    // สถานะคงที่ที่ปิด = ล้างเสมอ, สถานะจากพารามิเตอร์/นิพจน์ = ล้างแบบมีเงื่อนไขด้วยนิพจน์เดียวกับที่ตั้ง status
    const expected = literal ? '${scrubTaxIdSql()}' : `\${scrubTaxIdSql(${target.trim() === '$2' ? "'$2::text'" : target.trim().replace(/^\$\{(.*)\}$/, '$1')})}`
    assert.ok(rest.includes(expected), `UPDATE status = ${target.trim()} ต้องมี ${expected}`)
  }
  assert.equal(closing, 5)
})
