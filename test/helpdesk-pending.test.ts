// FIX3-1224-B (HELP-6 รอบ 3) หน้าตอบเรื่องของเจ้าหน้าที่: คำตอบที่ส่งแล้วแต่ยังไม่ทราบผล (คำตอบหาย) ต้องจำร่าง + รหัสการส่งไว้
// ข้ามการออกจากเรื่อง/เปิดใหม่/รีโหลด (localStorage ต่อบัญชี + เรื่อง) จึงส่งซ้ำด้วยรหัสเดิม Core คืนข้อความเดิมไม่เพิ่มซ้ำ (ดู helpdesk.test.ts)
// FIX4-1224-B (R4-05) เก็บแยกตามรหัสคำขอ: ผลของแท็บหนึ่งล้างเฉพาะรหัสของตัวเอง · เรื่องที่ปิดแล้วตรวจผลด้วยรหัสเดิมได้
// FIX5-1224-B (R5-03) หนึ่งคีย์ต่อรหัส: จำลองแท็บที่ถือสำเนา localStorage แยกกันและส่งการเปลี่ยนแปลงข้ามแท็บช้า ไม่มีรหัสหาย
// FIX5-1224-B (R5-06) ปฏิเสธถาวรล้างรายการ · ไม่ใช่ผลถาวรคงไว้
// FIX7-1224-B (R7-01) storage ใช้ไม่ได้ = สำเนาในหน่วยความจำของแท็บ · (R7-05) ข้อความเมื่อส่ง/ตรวจผลไม่สำเร็จ
// ไม่ต่อฐาน: ใช้ ui/src/pending-reply.ts ตัวเดียวกับที่ helpdesk.tsx ใช้ กับ storage ในหน่วยความจำ
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { addPending, clearPending, MAX_PENDING, pendingFor, pendingKeyChanged, pendingMemoryOnly, pendingStoreKey, permanentRejection, readPending, rejectionNotice, sendPending, type PendingReply, type PendingStore } from '../ui/src/pending-reply.ts'

type MemoryStore = PendingStore & { data: Map<string, string> }
function memoryStore(data = new Map<string, string>()): MemoryStore {
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: (key) => { data.delete(key) },
    key: (index) => [...data.keys()][index] ?? null,
    get length() { return data.size },
  }
}

// แท็บของเบราว์เซอร์จริง: แต่ละแท็บอ่าน/เขียนสำเนาของตัวเอง การเปลี่ยนแปลงไปถึงแท็บอื่นหลัง delay มิลลิวินาที (ไม่พร้อมกัน)
function browserTabs(count: number, delay = 5) {
  const copies = Array.from({ length: count }, () => new Map<string, string>())
  const tabs = copies.map((own, index) => {
    const base = memoryStore(own)
    const spread = (apply: (copy: Map<string, string>) => void) => {
      apply(own)
      for (const [other, copy] of copies.entries()) if (other !== index) setTimeout(() => apply(copy), delay)
    }
    return { ...base, data: own, get length() { return own.size },
      setItem: (key: string, value: string) => spread((copy) => copy.set(key, String(value))),
      removeItem: (key: string) => spread((copy) => copy.delete(key)) } as MemoryStore
  })
  return { tabs, settle: () => sleep(delay * 4) }
}

class HttpFail extends Error {
  readonly status: number
  readonly code?: string
  constructor(status: number, code?: string) {
    super(`HTTP ${status}`)
    this.status = status
    this.code = code
  }
}

test('FIX3-1224-B HELP-6 รอบ 3: ร่างและรหัสการส่งที่ยังไม่ทราบผลอยู่รอดการออกจากเรื่อง ส่งซ้ำใช้รหัสเดิม ล้างเมื่อยืนยันแล้ว', async () => {
  const store = memoryStore()
  const staff = randomUUID()
  const ticket = randomUUID()
  const key = pendingStoreKey(staff, ticket)
  // หน้าเปิดครั้งแรก: ไม่มีรายการค้าง → ส่ง: สร้างรหัสใหม่และบันทึกก่อนส่ง แต่คำตอบหาย (เครือข่ายล้ม)
  assert.deepEqual(readPending(key, store), [])
  const first = pendingFor(readPending(key, store), 'ตรวจแล้ว ลองกดบันทึกใหม่', randomUUID)
  await assert.rejects(sendPending(key, first, async () => { throw new HttpFail(504) }, store))
  // ออกจากเรื่อง (หน้าถูกทิ้ง) → เปิดเรื่องเดิมใหม่: ได้ร่างและรหัสเดิมคืน
  const reopened = readPending(key, store)
  assert.deepEqual(reopened, [first])
  // กดส่งซ้ำด้วยข้อความเดิม = รหัสเดิม (Core replay) · แก้ข้อความ = รหัสใหม่
  assert.equal(pendingFor(reopened, first.draft, randomUUID).key, first.key)
  const edited = pendingFor(reopened, `${first.draft} เพิ่มเติม`, randomUUID)
  assert.notEqual(edited.key, first.key)
  // แยกตามบัญชีและเรื่อง: เจ้าหน้าที่อื่น/เรื่องอื่นไม่เห็นรายการค้างนี้
  assert.deepEqual(readPending(pendingStoreKey(randomUUID(), ticket), store), [])
  assert.deepEqual(readPending(pendingStoreKey(staff, randomUUID()), store), [])
  // ตรวจผล (ส่งซ้ำด้วยรหัสเดิม) ได้ผลยืนยันข้อความแล้ว → ล้าง เปิดใหม่ไม่มีรายการค้าง
  const sent: string[] = []
  assert.equal(await sendPending(key, reopened[0], async (e) => { sent.push(e.key); return 'ok' }, store), 'ok')
  assert.deepEqual(sent, [first.key])
  assert.deepEqual(readPending(key, store), [])
  assert.equal(store.data.size, 0)
})

test('FIX4-1224-B R4-05: สองแท็บของบัญชีเดียวในเรื่องเดียว ผลของแท็บ A ไม่ลบรหัสของแท็บ B · รีโหลดแล้วตรวจ B ด้วยรหัสเดิม', async () => {
  const store = memoryStore()
  const key = pendingStoreKey(randomUUID(), randomUUID())
  const posted: PendingReply[] = []
  const hold = () => { let open!: (v: string) => void, fail!: (e: unknown) => void; const wait = new Promise<string>((r, j) => { open = r; fail = j }); return { wait, open, fail } }
  // แท็บ A ส่งคำตอบ A (ผลยังไม่มา)
  const a = pendingFor(readPending(key, store), 'คำตอบจากแท็บ A', randomUUID)
  const answerA = hold()
  const sendingA = sendPending(key, a, (e) => { posted.push(e); return answerA.wait }, store)
  // แท็บ B (อ่านที่เก็บเดียวกัน) ส่งข้อความใหม่ด้วยรหัส B: Core บันทึก B แต่ผล B หาย
  const b = pendingFor(readPending(key, store), 'คำตอบจากแท็บ B', randomUUID)
  assert.notEqual(b.key, a.key)
  const answerB = hold()
  const sendingB = sendPending(key, b, (e) => { posted.push(e); return answerB.wait }, store)
  assert.deepEqual(readPending(key, store), [a, b])
  assert.equal(pendingFor(readPending(key, store), a.draft, randomUUID).key, a.key, 'ข้อความ A เดิม (ไม่ใช่รายการล่าสุด) = รหัส A เดิม')
  // ผล A มาถึง: ล้างเฉพาะ A รายการ B ยังอยู่
  answerA.open('message-a')
  assert.equal(await sendingA, 'message-a')
  assert.deepEqual(readPending(key, store), [b], 'ผลของคำขอ A ต้องไม่ลบรหัสของคำขอ B')
  answerB.fail(new HttpFail(504))
  await assert.rejects(sendingB)
  assert.deepEqual(readPending(key, store), [b])
  // รีโหลด: ส่งข้อความ B เดิมอีกครั้ง = รหัส B เดิม (Core replay ไม่เพิ่มข้อความซ้ำ)
  const again = pendingFor(readPending(key, store), 'คำตอบจากแท็บ B', randomUUID)
  assert.equal(again.key, b.key)
  await sendPending(key, again, async (e) => { posted.push(e); return 'message-b' }, store)
  assert.deepEqual(posted.map((p) => p.key), [a.key, b.key, b.key])
  assert.deepEqual(readPending(key, store), [])
  // ล้างด้วยรหัสอื่นไม่กระทบรายการที่เหลือ · เพิ่มรหัสเดิมซ้ำไม่เกิดรายการซ้ำ
  const c = { draft: 'คำตอบ C', key: randomUUID() }
  addPending(key, c, store)
  addPending(key, c, store)
  clearPending(key, randomUUID(), store)
  assert.deepEqual(readPending(key, store), [c])
})

test('FIX5-1224-B R5-03: แท็บถือสำเนาที่เก็บแยกกันและเห็นการเปลี่ยนแปลงของอีกแท็บช้า · เพิ่มพร้อมกัน/ล้างระหว่างอีกแท็บเพิ่ม ไม่มีรหัสหาย', async () => {
  const key = pendingStoreKey(randomUUID(), randomUUID())
  const { tabs: [tabA, tabB], settle } = browserTabs(2)
  // add/add: สองแท็บส่งพร้อมกัน (ยังไม่เห็นของกันและกัน)
  const a = { draft: 'คำตอบ A', key: randomUUID() }
  const b = { draft: 'คำตอบ B', key: randomUUID() }
  addPending(key, a, tabA)
  addPending(key, b, tabB)
  await settle()
  for (const tab of [tabA, tabB]) assert.deepEqual(new Set(readPending(key, tab).map((e) => e.key)), new Set([a.key, b.key]), 'ทั้งสองรหัสต้องอยู่ครบทุกแท็บ')
  // add/clear: แท็บ B เพิ่ม C ขณะผลของ A มาถึงแท็บ A (ล้าง A) ก่อนเห็น C
  const c = { draft: 'คำตอบ C', key: randomUUID() }
  addPending(key, c, tabB)
  clearPending(key, a.key, tabA)
  await settle()
  for (const tab of [tabA, tabB]) assert.deepEqual(new Set(readPending(key, tab).map((e) => e.key)), new Set([b.key, c.key]), 'ล้าง A ต้องไม่ลบ B หรือ C')
  // แต่ละรหัสอยู่ในคีย์ของตัวเอง (ไม่มีรายการร่วม)
  assert.deepEqual([...tabA.data.keys()].sort(), [`${key}:${b.key}`, `${key}:${c.key}`].sort())
})

test('FIX5-1224-B R5-06: ปฏิเสธถาวร (400/403/404) ล้างรายการแม้เรื่องยังเปิด · 401/409/429/5xx/เครือข่ายล้ม คงไว้ตรวจซ้ำ', async () => {
  const key = pendingStoreKey(randomUUID(), randomUUID())
  for (const status of [400, 403, 404, 413, 422]) {
    const store = memoryStore()
    const entry = { draft: `ถูกปฏิเสธ ${status}`, key: randomUUID() }
    await assert.rejects(sendPending(key, entry, async () => { throw new HttpFail(status) }, store), (err: unknown) => (err as HttpFail).status === status)
    assert.deepEqual(readPending(key, store), [], `${status} = ไม่ถูกบันทึกถาวร ต้องไม่ค้าง`)
    assert.equal(permanentRejection(status), true)
  }
  for (const status of [0, 401, 409, 429, 500, 502, 503, 504]) {
    const store = memoryStore()
    const entry = { draft: `ยังไม่ทราบผล ${status}`, key: randomUUID() }
    await assert.rejects(sendPending(key, entry, async () => { throw status ? new HttpFail(status) : new Error('network') }, store))
    assert.deepEqual(readPending(key, store), [entry], `${status} = ยังตรวจผลซ้ำได้`)
    assert.equal(permanentRejection(status), false)
  }
})

test('FIX6-1224-B R6-02: ส่งแล้วไม่ทราบผล → ตรวจผลได้ 403 (CSRF เก่า/สิทธิ์) ไม่ล้างรหัส · ส่งข้อความเดิมได้รหัสเดิม Core ไม่บันทึกซ้ำ', async () => {
  // Core จำลองที่ replay ตามรหัส: นับข้อความที่บันทึกจริง
  const stored = new Map<string, string>()
  const coreRecords = (e: PendingReply) => { if (!stored.has(e.key)) stored.set(e.key, e.draft); return { replay: true } }
  for (const [why, reject] of [
    ['CSRF เก่า (เข้าสู่ระบบใหม่ในแท็บอื่น)', new HttpFail(403, 'CSRF_INVALID')],
    ['ถูกถอนสิทธิ์ชั่วคราว', new HttpFail(403, 'FORBIDDEN')],
    ['Core ปฏิเสธ session ต้นทาง', new HttpFail(403, 'CORE_SESSION')],
    ['ไม่พบเรื่อง (ชั่วคราว)', new HttpFail(404, 'NOT_FOUND')],
  ] as const) {
    const store = memoryStore()
    const key = pendingStoreKey(randomUUID(), randomUUID())
    const entry = pendingFor(readPending(key, store), `คำตอบ R (${why})`, randomUUID)
    // 1) ส่งครั้งแรก: Core บันทึกแล้วแต่คำตอบหาย
    await assert.rejects(sendPending(key, entry, async (e) => { coreRecords(e); throw new HttpFail(504) }, store))
    // 2) ตรวจผลได้ 403/404 = ยืนยันเพียงว่าครั้งนี้ไม่ถูกบันทึก ครั้งก่อนอาจบันทึกแล้ว: ห้ามล้าง
    await assert.rejects(sendPending(key, readPending(key, store)[0], async () => { throw reject }, store))
    assert.deepEqual(readPending(key, store), [entry], `${why}: รายการต้องยังอยู่`)
    // 3) ผู้ใช้ส่งข้อความเดิมอีกครั้ง = รหัสเดิม Core replay ไม่เพิ่มข้อความ
    const again = pendingFor(readPending(key, store), entry.draft, randomUUID)
    assert.equal(again.key, entry.key, why)
    await sendPending(key, again, async (e) => coreRecords(e), store)
    assert.deepEqual(readPending(key, store), [])
  }
  assert.equal([...stored.values()].length, 4, 'แต่ละข้อความบันทึกครั้งเดียว')
  // CSRF/เซสชันในการส่งครั้งแรกก็ไม่ใช่ผลถาวร (รีเฟรชแล้วตรวจผลได้)
  for (const code of ['CSRF_INVALID', 'CORE_SESSION']) {
    const store = memoryStore()
    const key = pendingStoreKey(randomUUID(), randomUUID())
    const entry = { draft: `ครั้งแรก ${code}`, key: randomUUID() }
    await assert.rejects(sendPending(key, entry, async () => { throw new HttpFail(403, code) }, store))
    assert.deepEqual(readPending(key, store), [entry], code)
    assert.equal(permanentRejection(403, code), false)
  }
  // รายการรูปแบบเดิม (รอบ 3–5 ไม่มีจำนวนครั้ง) ถือว่าเคยส่งแล้ว: 403 ไม่ล้าง
  const store = memoryStore()
  const key = pendingStoreKey(randomUUID(), randomUUID())
  const legacy = { draft: 'รูปแบบรอบ 5', key: randomUUID() }
  store.data.set(`${key}:${legacy.key}`, JSON.stringify({ ...legacy, at: 1 }))
  await assert.rejects(sendPending(key, legacy, async () => { throw new HttpFail(403, 'FORBIDDEN') }, store))
  assert.deepEqual(readPending(key, store), [legacy])
})

test('FIX6-1224-B R6-04: storage event ของคีย์ต่อรหัสคำขอทำให้แท็บอื่นอ่านรายการใหม่ · หน้าตอบเรื่องใช้ตัวเทียบนี้', () => {
  const key = pendingStoreKey(randomUUID(), randomUUID())
  assert.equal(pendingKeyChanged(key, `${key}:${randomUUID()}`), true)
  assert.equal(pendingKeyChanged(key, key), true, 'รูปแบบเดิม')
  assert.equal(pendingKeyChanged(key, null), true, 'ล้างที่เก็บทั้งหมด')
  assert.equal(pendingKeyChanged(key, `${key}x:${randomUUID()}`), false)
  assert.equal(pendingKeyChanged(key, pendingStoreKey(randomUUID(), randomUUID())), false)
  const page = readFileSync(new URL('../ui/src/helpdesk.tsx', import.meta.url), 'utf8')
  const listener = /addEventListener\('storage', (\w+)\)/.exec(page)
  assert.ok(listener, 'ต้องฟัง storage event')
  assert.match(page, new RegExp(`const ${listener[1]} = \\(event: StorageEvent\\) => \\{ if \\(pendingKeyChanged\\(storeKey, event\\.key\\)\\) setUnsent\\(readPending\\(storeKey\\)\\) \\}`))
})

test('FIX4-1224-B R4-05: เรื่องที่ปิดแล้ว ตรวจผลด้วยรหัสเดิมได้ · เรื่องปิดและยังไม่ถูกบันทึก (409) คงรายการไว้ ไม่ล้างเอง', async () => {
  const store = memoryStore()
  const key = pendingStoreKey(randomUUID(), randomUUID())
  const recorded = { draft: 'คำตอบที่ Core บันทึกแล้ว', key: randomUUID() }
  const notRecorded = { draft: 'คำตอบที่ไม่ถึง Core', key: randomUUID() }
  addPending(key, recorded, store)
  addPending(key, notRecorded, store)
  // Core replay ข้อความเดิมของรหัสที่บันทึกแล้ว (แม้เรื่องปิด) · รหัสที่ไม่ได้บันทึก = 409 เรื่องปิด
  const core = async (e: PendingReply) => { if (e.key === recorded.key) return { replay: true }; throw new HttpFail(409) }
  assert.deepEqual(await sendPending(key, recorded, core, store), { replay: true })
  await assert.rejects(sendPending(key, notRecorded, core, store))
  assert.deepEqual(readPending(key, store), [notRecorded])
  // ผู้ใช้เลือกเลิกติดตาม = ล้างเฉพาะรายการนั้น
  clearPending(key, notRecorded.key, store)
  assert.deepEqual(readPending(key, store), [])
})

test('FIX3-1224-B HELP-6 รอบ 3: ข้อมูลใน storage เสีย/ปลอม = ไม่มีรายการค้าง · รูปแบบเดิมย้ายเป็นคีย์ต่อรหัส · storage ใช้ไม่ได้ไม่ทำให้หน้าพัง', () => {
  const store = memoryStore()
  const key = pendingStoreKey(randomUUID(), randomUUID())
  // ค่าเสียทั้งที่คีย์เดิม (รูปแบบรอบ 3–4) และคีย์ต่อรหัส
  for (const raw of ['{', 'null', '[]', '{}', JSON.stringify({ draft: 'x', key: 'ไม่ใช่รหัส' }), JSON.stringify({ draft: 1, key: randomUUID() }), JSON.stringify([null, 3, 'x'])]) {
    store.data.set(key, raw)
    assert.deepEqual(readPending(key, store), [], raw)
    store.data.set(`${key}:${randomUUID()}`, raw)
    assert.deepEqual(readPending(key, store), [], `ต่อรหัส ${raw}`)
    store.data.clear()
  }
  // คีย์ต่อรหัสที่ค่าไม่ตรงรหัสในชื่อคีย์ = ข้าม (ไม่รับค่าปลอม)
  store.data.set(`${key}:${randomUUID()}`, JSON.stringify({ draft: 'สลับคีย์', key: randomUUID(), at: 1 }))
  assert.deepEqual(readPending(key, store), [])
  store.data.clear()
  // รูปแบบเดิม (รายการเดียว/รายการ) อ่านได้ ย้ายเป็นคีย์ต่อรหัสแล้วลบคีย์เดิม · รายการเสียถูกข้าม · รหัสซ้ำนับครั้งเดียว
  const old = { draft: 'รูปแบบรอบ 3', key: randomUUID() }
  store.data.set(key, JSON.stringify(old))
  assert.deepEqual(readPending(key, store), [old])
  assert.deepEqual([...store.data.keys()], [`${key}:${old.key}`])
  store.data.clear()
  const older = { draft: 'รูปแบบรอบ 4', key: randomUUID() }
  store.data.set(key, JSON.stringify([old, { draft: 'x', key: 'เสีย' }, old, older]))
  assert.deepEqual(readPending(key, store), [old, older])
  store.data.clear()
  store.data.set(`${key}:x`, 'ไม่ใช่ของเรา')
  addPending(key, { draft: 'ก'.repeat(5000), key: randomUUID() }, store)
  assert.equal(readPending(key, store)[0].draft.length, 4000, 'ตัดร่างตามเพดานช่องตอบ')
  store.data.clear()
  // เพดานจำนวนรายการ: เก็บรายการใหม่สุด และลบคีย์ของรายการที่เกินออกจากที่เก็บ
  const many = Array.from({ length: MAX_PENDING + 3 }, (_, i) => ({ draft: `คำตอบ ${i}`, key: randomUUID() }))
  for (const entry of many) addPending(key, entry, store)
  assert.deepEqual(readPending(key, store), many.slice(-MAX_PENDING))
  assert.equal(store.data.size, MAX_PENDING)
  const broken: PendingStore = {
    getItem: () => { throw new Error('ถูกปิด') }, setItem: () => { throw new Error('เต็ม') }, removeItem: () => { throw new Error('ถูกปิด') },
    key: () => { throw new Error('ถูกปิด') }, get length(): number { throw new Error('ถูกปิด') },
  }
  assert.deepEqual(readPending(key, broken), [])
  assert.doesNotThrow(() => addPending(key, { draft: 'x', key: randomUUID() }, broken))
  assert.doesNotThrow(() => clearPending(key, randomUUID(), broken))
  assert.deepEqual(readPending(key, undefined), [], 'ไม่มี storage (เช่น node) = ไม่มีรายการค้าง')
})

test('FIX7-1224-B R7-01: storage ใช้ไม่ได้ (ถูกปิด/เต็ม/ไม่มี) → ส่งแล้วไม่ทราบผล → ส่งข้อความเดิมได้รหัสเดิม Core บันทึกครั้งเดียว', async () => {
  const denied = () => { const err = new Error('The operation is insecure.'); err.name = 'SecurityError'; throw err }
  let quotaFailures = 0
  const stores: [string, () => PendingStore | undefined][] = [
    ['ถูกปิด (ทุกคำสั่งโยน SecurityError)', () => ({ getItem: denied, setItem: denied, removeItem: denied, key: denied, get length(): number { return denied() } })],
    ['เต็ม (อ่านได้ เขียนโยน QuotaExceeded)', () => { const base = memoryStore(); return { ...base, get length() { return base.data.size }, setItem: () => { quotaFailures++; const err = new Error('quota'); err.name = 'QuotaExceededError'; throw err } } }],
    ['ไม่มี localStorage', () => undefined],
  ]
  for (const [why, make] of stores) {
    const store = make()
    const coreRows = new Map<string, string>()
    const core = async (e: PendingReply) => { if (!coreRows.has(e.key)) coreRows.set(e.key, e.draft); return { replay: coreRows.size } }
    const key = pendingStoreKey(randomUUID(), randomUUID())
    const draft = `คำตอบ R (${why})`
    // 1) ส่ง: Core บันทึกแล้วแต่คำตอบหาย (504) · รายการยังถูกติดตามในแท็บนี้ และหน้าจอรู้ว่าจำข้ามการรีโหลดไม่ได้
    const entry = pendingFor(readPending(key, store), draft, randomUUID)
    await assert.rejects(sendPending(key, entry, async (e) => { await core(e); throw new HttpFail(504) }, store))
    assert.deepEqual(readPending(key, store), [entry], `${why}: รายการต้องยังอยู่ในแท็บนี้`)
    assert.equal(pendingMemoryOnly(key, store), true, why)
    // 2) ตรวจผลได้ 403 (เคยส่งแล้ว tries = 2) = คงรายการไว้ (จำนวนครั้งอยู่ในหน่วยความจำด้วย)
    await assert.rejects(sendPending(key, entry, async () => { throw new HttpFail(403, 'FORBIDDEN') }, store))
    assert.deepEqual(readPending(key, store), [entry], `${why}: เคยส่งแล้วต้องไม่ล้าง`)
    // 3) ผู้ใช้กดส่งข้อความเดิมอีกครั้ง = รหัสเดิม Core replay ไม่เพิ่มข้อความ
    const again = pendingFor(readPending(key, store), draft, randomUUID)
    assert.equal(again.key, entry.key, `${why}: ต้องได้รหัสเดิม`)
    await sendPending(key, again, core, store)
    assert.equal(coreRows.size, 1, `${why}: Core เก็บข้อความเดียว`)
    assert.deepEqual(readPending(key, store), [])
    assert.equal(pendingMemoryOnly(key, store), false, `${why}: ล้างแล้วไม่ค้างในหน่วยความจำ`)
  }
  assert.ok(quotaFailures > 0)
  // storage กลับมาเขียนได้ = ย้ายไปอยู่ใน storage ไม่ค้างซ้ำในหน่วยความจำ
  const base = memoryStore()
  let full = true
  const flaky: PendingStore = { ...base, get length() { return base.data.size }, setItem: (k, v) => { if (full) throw new Error('quota'); base.setItem(k, v) } }
  const key = pendingStoreKey(randomUUID(), randomUUID())
  const entry = { draft: 'เต็มชั่วคราว', key: randomUUID() }
  addPending(key, entry, flaky)
  assert.equal(pendingMemoryOnly(key, flaky), true)
  full = false
  addPending(key, entry, flaky)
  assert.equal(pendingMemoryOnly(key, flaky), false)
  assert.deepEqual(readPending(key, flaky), [entry])
  assert.equal(base.data.size, 1)
  // storage ปกติ: ไม่มีสำเนาในหน่วยความจำ (แท็บอื่นล้างแล้ว แท็บนี้ไม่คืนรายการเอง)
  const normal = memoryStore()
  addPending(key, entry, normal)
  assert.equal(pendingMemoryOnly(key, normal), false)
  normal.data.clear()
  assert.deepEqual(readPending(key, normal), [])
})

test('FIX7-1224-B R7-05: ข้อความเมื่อส่ง/ตรวจผลไม่สำเร็จ · "ไม่ถูกบันทึก" เฉพาะเมื่อเลิกติดตามแล้ว · ยังติดตาม = "อาจถูกบันทึกแล้ว"', () => {
  const detail = 'ไม่มีสิทธิ์'
  const session = rejectionNotice(new HttpFail(403, 'CSRF_INVALID'), true, detail)
  assert.equal(session.kind, 'session')
  assert.equal(session.restoreDraft, false)
  assert.match(session.message, /รีเฟรชหน้า/)
  assert.equal(rejectionNotice(new HttpFail(403, 'CORE_SESSION'), false, detail).kind, 'session', 'เซสชันไม่ใช่ผลถาวรแม้ล้างแล้ว')
  const notSaved = rejectionNotice(new HttpFail(403, 'FORBIDDEN'), false, detail)
  assert.deepEqual([notSaved.kind, notSaved.restoreDraft], ['not-saved', true])
  assert.match(notSaved.message, /คำตอบนี้ไม่ถูกบันทึก ระบบเลิกติดตามแล้ว/)
  assert.ok(notSaved.message.startsWith(detail))
  const maybe = rejectionNotice(new HttpFail(404, 'NOT_FOUND'), true, detail)
  assert.deepEqual([maybe.kind, maybe.restoreDraft], ['maybe-saved', false])
  assert.match(maybe.message, /อาจถูกบันทึกแล้ว/)
  assert.doesNotMatch(maybe.message, /ไม่ถูกบันทึก/)
  for (const err of [new HttpFail(504), new HttpFail(409, 'TICKET_CLOSED'), new HttpFail(429), undefined]) {
    for (const tracked of [true, false]) {
      const other = rejectionNotice(err, tracked, detail)
      assert.deepEqual(other, { kind: 'other', restoreDraft: false, message: detail }, `${err?.status} ${tracked}`)
    }
  }
  // หน้าตอบเรื่องใช้ rejectionNotice กับสถานะ "ยังติดตาม" หลังผล และคืนร่างตาม restoreDraft
  const page = readFileSync(new URL('../ui/src/helpdesk.tsx', import.meta.url), 'utf8')
  assert.match(page, /const tracked = readPending\(storeKey\)\.some\(\(e\) => e\.key === entry\.key\)/)
  assert.match(page, /const notice = rejectionNotice\(err instanceof ApiError \? err : undefined, tracked, errorText\(err\)\)\s+setActionError\(notice\.message\)\s+if \(notice\.restoreDraft\) setDraft/)
  // ข้อความ/เงื่อนไขอยู่ที่ rejectionNotice ที่เดียว (หน้าไม่ตั้งข้อความ "ไม่ถูกบันทึก"/"อาจถูกบันทึกแล้ว" เอง)
  assert.ok(!/permanentRejection\(/.test(page), 'หน้าต้องไม่ตัดสินผลถาวรเอง')
  assert.ok(!/setActionError\([^\n]*(ไม่ถูกบันทึก|อาจถูกบันทึกแล้ว)/.test(page), 'หน้าต้องไม่ตั้งข้อความผลการบันทึกเอง')
  assert.match(page, /pendingMemoryOnly\(storeKey\) &&/)
})
