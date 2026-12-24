import assert from 'node:assert/strict'
import { chmodSync, readFileSync } from 'node:fs'
import test from 'node:test'
import { coreEnvNames, coreFromEnv } from '../src/core-client.ts'
import {
  checkMaterialFile, KeyFileError, keyPermissionEnv, permissionMode, realHost, resetPermissionWarning,
  type FileFacts, type PermissionHost,
} from '../src/key-file.ts'
import { approverHandoff, effectiveDraft, publicDraft, type DraftRow } from '../src/provisioning.ts'
import { testPki } from './helpers/certs.ts'

// RBAC-902 (RBAC-11 L-6, L-8) เทสต์ที่ไม่ใช้ฐานข้อมูล
// L-8: ผลบน Windows เป็นการตรวจ logic ด้วย stat ที่ฉีดเข้าไป (inject) ไม่ใช่ผลบน Linux จริง
//      เทสต์ไฟล์จริงแบบ POSIX ท้ายไฟล์รันเฉพาะบน Linux/macOS และถูกข้ามบน Windows

const KEY = coreEnvNames.key
const path = '/etc/dooldoo/secret-dir/client.key'

function host(files: Record<string, FileFacts | undefined>, over: Partial<PermissionHost> = {}) {
  const warnings: string[] = []
  const h: PermissionHost = {
    platform: 'linux', uid: 1000, mode: 'auto',
    stat: (p) => {
      const f = files[p]
      if (!f) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' })
      return f
    },
    warn: (m) => warnings.push(m),
    ...over,
  }
  return { h, warnings }
}
const file = (mode: number, uid = 1000): FileFacts => ({ isFile: true, mode: 0o100000 | mode, uid })
const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (err) {
    assert.ok(err instanceof KeyFileError, String(err))
    assert.ok(!err.message.includes(path), 'ข้อความไม่มี path')
    assert.ok(!/PRIVATE KEY/.test(err.message))
    return err.code
  }
  return 'OK'
}

test('RBAC-902 L-8: กุญแจ 0600/0400 ของ uid เดียวกันผ่าน (inject, POSIX)', () => {
  for (const mode of [0o600, 0o400]) {
    const { h } = host({ [path]: file(mode) })
    assert.equal(checkMaterialFile(path, KEY, 'key', h), true, mode.toString(8))
  }
})

test('RBAC-902 L-8: กุญแจที่ group/other มีสิทธิ์ใด ๆ ถูกปฏิเสธ (inject, POSIX)', () => {
  for (const mode of [0o640, 0o604, 0o644, 0o660, 0o666, 0o610, 0o601, 0o700 | 0o007]) {
    const { h } = host({ [path]: file(mode) })
    assert.equal(code(() => checkMaterialFile(path, KEY, 'key', h)), 'MODE', mode.toString(8))
  }
  const { h } = host({ [path]: file(0o644) })
  assert.throws(() => checkMaterialFile(path, KEY, 'key', h), (err: Error) => err.message.includes('0644') && err.message.includes(KEY))
})

test('RBAC-902 L-8: เจ้าของไม่ใช่ uid ของ process ถูกปฏิเสธ (รวม root)', () => {
  for (const uid of [0, 1001]) {
    const { h } = host({ [path]: file(0o600, uid) })
    assert.equal(code(() => checkMaterialFile(path, KEY, 'key', h)), 'OWNER', String(uid))
  }
})

test('RBAC-902 L-8: ไฟล์หาย/ไม่ใช่ไฟล์ปกติ ถูกปฏิเสธชัดเจนทุกแพลตฟอร์ม', () => {
  for (const platform of ['linux', 'win32'] as const) {
    const { h } = host({}, { platform })
    assert.equal(code(() => checkMaterialFile(path, KEY, 'key', h)), 'MISSING', platform)
    const dir = host({ [path]: { isFile: false, mode: 0o040700, uid: 1000 } }, { platform })
    assert.equal(code(() => checkMaterialFile(path, KEY, 'key', dir.h)), 'NOT_FILE', platform)
  }
})

test('RBAC-902 L-8: ใบรับรอง/CA (ไม่ลับ) อ่านได้ทั่วไป เจ้าของใครก็ได้ แต่ group/other เขียนไม่ได้', () => {
  for (const [mode, uid, expected] of [[0o644, 0, 'OK'], [0o444, 1001, 'OK'], [0o664, 0, 'MODE'], [0o646, 1000, 'MODE']] as const) {
    const { h } = host({ [path]: file(mode, uid) })
    assert.equal(code(() => checkMaterialFile(path, coreEnvNames.ca, 'public', h)), expected, mode.toString(8))
  }
})

test('RBAC-902 L-8: แพลตฟอร์มที่ตรวจแบบ POSIX ไม่ได้ = ข้ามพร้อมเตือนครั้งเดียว หรือปฏิเสธเมื่อตั้ง require', () => {
  resetPermissionWarning()
  const { h, warnings } = host({ [path]: file(0o666, 1) }, { platform: 'win32', uid: undefined })
  assert.equal(checkMaterialFile(path, KEY, 'key', h), false)
  assert.equal(checkMaterialFile(path, KEY, 'key', h), false)
  assert.equal(warnings.length, 1, 'เตือนครั้งเดียวต่อ process')
  assert.match(warnings[0], new RegExp(keyPermissionEnv))
  const strict = host({ [path]: file(0o600) }, { platform: 'win32', uid: undefined, mode: 'require' })
  assert.equal(code(() => checkMaterialFile(path, KEY, 'key', strict.h)), 'UNSUPPORTED_PLATFORM')
  // POSIX ที่ไม่มี getuid ถือว่าตรวจไม่ได้เช่นกัน
  const noUid = host({ [path]: file(0o600) }, { uid: undefined, mode: 'require' })
  assert.equal(code(() => checkMaterialFile(path, KEY, 'key', noUid.h)), 'UNSUPPORTED_PLATFORM')
  resetPermissionWarning()
})

test('RBAC-902 L-8: ค่า DOOLDOO_KEY_PERMISSION_CHECK รับเฉพาะว่าง/require', () => {
  assert.equal(permissionMode({}), 'auto')
  assert.equal(permissionMode({ [keyPermissionEnv]: ' ' }), 'auto')
  assert.equal(permissionMode({ [keyPermissionEnv]: 'require' }), 'require')
  for (const value of ['off', 'skip', 'REQUIRE', '0']) assert.equal(code(() => permissionMode({ [keyPermissionEnv]: value })), 'BAD_SETTING', value)
})

test('RBAC-902 L-8: coreFromEnv ปฏิเสธกุญแจสิทธิ์กว้างก่อนโหลด reason ไม่มีเนื้อหา/path และหลัง chmod ก็หยุดใช้', (t) => {
  const pki = testPki()
  t.after(() => pki.cleanup())
  const env = { [coreEnvNames.url]: 'https://127.0.0.1:9', [coreEnvNames.cert]: pki.paths.cert, [coreEnvNames.key]: pki.paths.key, [coreEnvNames.ca]: pki.paths.ca }
  const keyText = readFileSync(pki.paths.key, 'utf8')
  const facts: Record<string, FileFacts> = { [pki.paths.cert]: file(0o644, 0), [pki.paths.key]: file(0o644), [pki.paths.ca]: file(0o644, 0) }
  const { h } = host(facts)
  const rejected = coreFromEnv(env, () => {}, h)
  assert.equal(rejected.client, undefined)
  assert.ok('reason' in rejected && rejected.reason.includes(KEY) && rejected.reason.includes('0644'))
  const text = JSON.stringify(rejected)
  assert.ok(!text.includes(pki.paths.key) && !text.includes(keyText.slice(30, 80)) && !text.includes('PRIVATE KEY'))

  facts[pki.paths.key] = file(0o600)
  const ok = coreFromEnv(env, () => {}, h)
  assert.ok(ok.client, 'สิทธิ์ถูกต้องโหลดได้')
  facts[pki.paths.key] = file(0o640) // chmod ไม่เปลี่ยน mtime ต้องตรวจทุกครั้งก่อนใช้
  assert.throws(() => ok.client!.checkMaterial(), (err: unknown) => err instanceof KeyFileError && err.code === 'MODE')

  // ไฟล์หายจริง (stat จริงในตัวฉีด) = ปฏิเสธชัดเจน
  const missing = coreFromEnv({ ...env, [coreEnvNames.key]: pki.paths.key + '.missing' }, () => {}, realHostFor(h))
  assert.equal(missing.client, undefined)
  assert.ok('reason' in missing && /ไม่พบ/.test(missing.reason) && missing.reason.includes(KEY))
})

// stat จริงแต่บังคับมุมมอง POSIX ด้วย mode/uid ที่ผ่าน เพื่อทดสอบไฟล์หายจริงบนทุกแพลตฟอร์ม
function realHostFor(base: PermissionHost): PermissionHost {
  const real = realHost({})
  return { ...base, stat: (p) => ({ ...real.stat(p), mode: 0o100600, uid: base.uid! }) }
}

test('RBAC-902 L-8: ไฟล์จริงบน POSIX (Linux/macOS เท่านั้น)', { skip: process.platform === 'win32' ? 'Windows: ตรวจแบบ POSIX ไม่ได้ ผล L-8 บนเครื่องนี้เป็น inject เท่านั้น' : false }, (t) => {
  const pki = testPki()
  t.after(() => pki.cleanup())
  const h = realHost({})
  chmodSync(pki.paths.key, 0o600)
  assert.equal(checkMaterialFile(pki.paths.key, KEY, 'key', h), true)
  chmodSync(pki.paths.key, 0o644)
  assert.throws(() => checkMaterialFile(pki.paths.key, KEY, 'key', h), (err: unknown) => err instanceof KeyFileError && err.code === 'MODE')
})

// ---------- L-6 ----------
const row = (over: Partial<DraftRow> = {}): DraftRow => ({
  id: '00000000-0000-4000-8000-0000000000a1', operation: 'create_tenant', tenant_id: null, tenant_label: 'x',
  approval_id: '00000000-0000-4000-8000-0000000000a2', idempotency_key: '00000000-0000-4000-8000-0000000000a3',
  confirmation_ref: '00000000-0000-4000-8000-0000000000a4', reason: 'ทดสอบ',
  payload: { companyName: 'บริษัท', taxId: '0105500000001', vatRate: '7.00' }, status: 'approved', maybe_sent: false,
  requested_by: '00000000-0000-4000-8000-0000000000a5', requested_by_name: 'ผู้ขอ', attempt_count: 0, last_attempt_at: null,
  last_error_code: null, last_error_message: null, core_request_id: null, result: null,
  created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z', expires_at: '2026-12-02T00:00:00Z', ...over,
})

test('RBAC-902 L-6: มุมมองตอนอ่านแสดงร่างที่พ้นเวลาเป็น expired ไม่มี taxId และไม่มีข้อมูลส่งผู้อนุมัติ', () => {
  const stale = effectiveDraft(row({ stale: true }))
  assert.equal(stale.status, 'expired')
  assert.equal('taxId' in stale.payload, false)
  assert.equal(publicDraft(stale).summary.taxIdProvided, true)
  assert.equal('stale' in publicDraft(stale), false, 'ไม่ส่งธงภายในให้ browser')
  const fresh = row({ stale: false })
  assert.equal(effectiveDraft(fresh), fresh)
  assert.equal(approverHandoff(effectiveDraft(fresh)).body.taxId, '0105500000001')
  // submitting/unconfirmed ไม่เข้าเงื่อนไข stale ใน SQL จึงคง taxId ไว้
  for (const status of ['submitting', 'unconfirmed'] as const) {
    const r = row({ status, maybe_sent: status === 'unconfirmed' })
    assert.deepEqual(effectiveDraft(r).payload, r.payload)
  }
})

test('RBAC-902 L-6: GET ไม่เรียกการเขียน การหมดอายุอยู่ที่จุดเขียนและงานกวาด', () => {
  // checkout บน Windows อาจเป็น CRLF (core.autocrlf) ตัวหาท้ายฟังก์ชันด้านล่างใช้ '\n}\n' จึง normalize ก่อน (FIX2-1224-B)
  const source = readFileSync(new URL('../src/provisioning.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
  assert.equal(/expireStale/.test(source), false, 'ไม่มี expireStale เดิมแล้ว')
  const body = (name: string) => {
    const start = source.indexOf(`export async function ${name}(`)
    assert.ok(start >= 0, name)
    // ถึงบรรทัดที่ปิดฟังก์ชันระดับบนสุด ('}' ต้นบรรทัด)
    const end = source.indexOf('\n}\n', start)
    return source.slice(start, end)
  }
  for (const name of ['listDrafts', 'draftDetail', 'tenantDetail', 'auditTimeline', 'listTenants', 'tenantMembers']) {
    const text = body(name)
    assert.equal(/expireDrafts|rejectIfStale|record\(|UPDATE|INSERT|transaction/.test(text), false, `${name} ต้องอ่านอย่างเดียว`)
  }
  for (const name of ['submitDraft', 'cancelDraft', 'retargetDraft', 'checkApproval']) {
    assert.ok(/expireDrafts|rejectIfStale/.test(body(name)), `${name} ต้องตรวจหมดอายุก่อนใช้ร่าง`)
  }
  // เงื่อนไข stale เดียวกันทั้งตอนอ่านและตอนเปลี่ยนสถานะ และไม่ครอบ submitting/unconfirmed/maybe_sent
  assert.match(source, /const staleSql = `status IN \('drafted', 'approved'\) AND NOT maybe_sent AND expires_at <= now\(\)`/)
  const start = readFileSync(new URL('../src/start.ts', import.meta.url), 'utf8')
  assert.match(start, /sweepExpiredDrafts\(db\)/)
})
