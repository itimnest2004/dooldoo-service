// FIX3-1224-B (HELP-6 รอบ 3) คำตอบที่ส่งแล้วแต่ยังไม่ทราบผล เก็บร่าง + รหัสไว้ใน localStorage ต่อบัญชีเจ้าหน้าที่ + เรื่อง
// ออกจากเรื่อง/เปิดใหม่/รีโหลดแล้วยังส่งด้วยรหัสเดิมได้ (Core คืนข้อความเดิม ไม่เพิ่มซ้ำ) ล้างเมื่อได้ผลยืนยันข้อความแล้ว
// FIX4-1224-B (R4-05) แยกตามรหัสคำขอ ผลของคำขอใดล้างเฉพาะรหัสของคำขอนั้น · เรื่องที่ปิดแล้วยังตรวจผลด้วยรหัสเดิมได้
// FIX5-1224-B (R5-03) หนึ่งคีย์ต่อหนึ่งรหัสคำขอ (`<storeKey>:<requestKey>`) เพิ่ม/ล้าง = setItem/removeItem ของคีย์ตัวเอง
//   ไม่มีการอ่าน-แก้-เขียนรายการร่วม (เบราว์เซอร์ส่งการเปลี่ยนแปลงข้ามแท็บแบบ async การเขียนทับทั้งก้อนทำให้รหัสของอีกแท็บหาย)
//   รูปแบบเดิม (ค่าที่ <storeKey> เป็นรายการ/รายการเดียว) ย้ายเป็นคีย์ต่อรหัสเมื่ออ่านครั้งแรก
// FIX5-1224-B (R5-06) Core/Service ปฏิเสธถาวร (คำขอนี้ไม่ถูกบันทึกและจะไม่ถูกบันทึก) = ล้างรายการนั้น ไม่ค้างตลอดไป
// FIX6-1224-B (R6-02) ผลปฏิเสธบอกได้เพียงว่า "คำขอครั้งนี้" ไม่ถูกบันทึก: ล้างอัตโนมัติเฉพาะเมื่อเป็นการส่งครั้งแรกของรหัสนั้น (tries = 1)
//   เคยส่งแล้วไม่ทราบผล (tries > 1) = คงไว้ (ครั้งก่อนอาจบันทึกแล้ว) ให้ผู้ใช้ตรวจผลอีกครั้งหรือเลือกเลิกติดตามเอง
//   และไม่นับเป็นผลถาวรเมื่อเหตุอยู่ที่เซสชัน (CSRF_INVALID เช่นเข้าสู่ระบบใหม่ในแท็บอื่น · CORE_SESSION · AUTH)
// FIX6-1224-B (R6-04) แท็บอื่นเปลี่ยนรายการ = storage event ที่คีย์ <storeKey>:<requestKey> (pendingKeyChanged)
// FIX7-1224-B (R7-01) storage ใช้ไม่ได้ (ถูกปิด/เต็ม/ไม่มี localStorage) = เก็บสำเนาในหน่วยความจำของแท็บแทน (เฉพาะรายการที่เขียนลง storage ไม่ได้)
//   ส่งข้อความเดิมซ้ำในแท็บนี้ยังได้รหัสเดิม + tries เดิม · แต่จำข้ามการรีโหลด/แท็บอื่นไม่ได้ หน้าจอแจ้งด้วย pendingMemoryOnly
// FIX7-1224-B (R7-05) การเลือกข้อความเมื่อส่ง/ตรวจผลไม่สำเร็จอยู่ที่ rejectionNotice (เทสต์เรียกตรงได้)
// แยกจาก helpdesk.tsx (ไม่มี JSX) ให้เทสต์ของ Service เรียกตรงได้ (test/helpdesk-pending.test.ts)

export type PendingReply = { draft: string, key: string }
export type PendingStore = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'key' | 'length'>

const UUID_TEXT = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const MAX_DRAFT = 4000
// เพดานรายการค้างต่อบัญชี + เรื่อง (กันที่เก็บโตไม่จำกัด) เกินแล้วตัดรายการเก่าสุด
export const MAX_PENDING = 20

export const pendingStoreKey = (staffId: string, ticketId: string) => `dooldoo-service:helpdesk-reply:${staffId}:${ticketId}`
const entryKey = (storeKey: string, requestKey: string) => `${storeKey}:${requestKey.toLowerCase()}`

function browserStore(): PendingStore | undefined {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

function entryOf(value: unknown): PendingReply | undefined {
  if (value && typeof value === 'object' && typeof (value as PendingReply).draft === 'string' && UUID_TEXT.test(String((value as PendingReply).key))) {
    return { draft: (value as PendingReply).draft.slice(0, MAX_DRAFT), key: (value as PendingReply).key.toLowerCase() }
  }
  return undefined
}

// tries = จำนวนครั้งที่ส่งด้วยรหัสนี้ (บันทึกก่อนส่งทุกครั้ง) · ค่ารูปแบบเดิมที่ไม่มี tries = เคยส่งแล้ว 1 ครั้ง
type Stored = PendingReply & { at: number, tries: number }
function storedOf(raw: string | null): Stored | undefined {
  try {
    const value = JSON.parse(raw ?? 'null') as unknown
    const entry = entryOf(value)
    if (!entry) return undefined
    const { at, tries } = value as { at?: unknown, tries?: unknown }
    return { ...entry, at: typeof at === 'number' && Number.isFinite(at) ? at : 0,
      tries: typeof tries === 'number' && Number.isInteger(tries) && tries >= 1 ? tries : 1 }
  } catch {
    return undefined
  }
}

// FIX7-1224-B (R7-01) สำเนาในหน่วยความจำของแท็บ ต่อที่เก็บ (ที่เก็บของเบราว์เซอร์มีตัวเดียว · เทสต์ที่จำลองหลายแท็บได้คนละชุด)
//   มีเฉพาะรายการที่เขียนลง storage ไม่สำเร็จ · เขียนสำเร็จภายหลัง/ล้าง = ลบออกจากหน่วยความจำ
const memory = new Map<PendingStore | undefined, Map<string, Stored>>()
const memoryOf = (store: PendingStore | undefined) => {
  let map = memory.get(store ?? undefined)
  if (!map) memory.set(store ?? undefined, map = new Map())
  return map
}

function write(store: PendingStore | undefined, storeKey: string, entry: PendingReply, at: number, tries: number) {
  const name = entryKey(storeKey, entry.key)
  const value: Stored = { draft: entry.draft.slice(0, MAX_DRAFT), key: entry.key.toLowerCase(), at, tries }
  try {
    if (!store) throw new Error('no storage')
    store.setItem(name, JSON.stringify(value))
    memoryOf(store).delete(name)
  } catch {
    // storage เต็ม/ถูกปิด/ไม่มี: เก็บไว้ในหน่วยความจำของแท็บนี้ ส่งซ้ำในแท็บนี้ยังได้รหัสเดิม (จำข้ามการรีโหลดไม่ได้)
    memoryOf(store).set(name, value)
  }
}

const storedEntry = (store: PendingStore | undefined, storeKey: string, key: string) => {
  const name = entryKey(storeKey, key)
  try {
    const stored = storedOf(store?.getItem(name) ?? null)
    if (stored) return stored
  } catch { /* อ่านไม่ได้: ใช้สำเนาในหน่วยความจำ */ }
  return memoryOf(store).get(name)
}

function remove(store: PendingStore | undefined, key: string) {
  memoryOf(store).delete(key)
  try {
    store?.removeItem(key)
  } catch { /* ถูกปิด */ }
}

// FIX7-1224-B (R7-01) มีรายการของบัญชี + เรื่องนี้ที่อยู่ในหน่วยความจำของแท็บเท่านั้น (storage ใช้ไม่ได้) = หน้าจอเตือนว่าจำข้ามการรีโหลดไม่ได้
export function pendingMemoryOnly(storeKey: string, store: PendingStore | undefined = browserStore()) {
  const prefix = `${storeKey}:`
  return [...memoryOf(store).keys()].some((name) => name.startsWith(prefix))
}

// รูปแบบรอบ 3–4: ค่าที่ <storeKey> (รายการหรือรายการเดียว) ย้ายเป็นคีย์ต่อรหัส แล้วลบคีย์เดิม
function migrateLegacy(storeKey: string, store: PendingStore | undefined) {
  let raw: string | null = null
  try {
    raw = store?.getItem(storeKey) ?? null
  } catch {
    return
  }
  if (raw === null) return
  try {
    const value = JSON.parse(raw) as unknown
    const list = Array.isArray(value) ? value : [value]
    list.forEach((item, index) => {
      const entry = entryOf(item)
      if (entry && store?.getItem(entryKey(storeKey, entry.key)) == null) write(store, storeKey, entry, index + 1, 1)
    })
  } catch { /* ค่าเสีย = ไม่มีรายการค้าง */ }
  remove(store, storeKey)
}

// อ่านรายการค้าง (เก่าไปใหม่) จากทุกคีย์ที่ขึ้นต้นด้วย <storeKey>: · ค่าเสีย/รหัสไม่ใช่ UUID/คีย์ไม่ตรงรหัส = ข้าม
export function readPending(storeKey: string, store: PendingStore | undefined = browserStore()): PendingReply[] {
  migrateLegacy(storeKey, store)
  const found: Stored[] = []
  try {
    const prefix = `${storeKey}:`
    const names: string[] = []
    for (let i = 0; i < (store?.length ?? 0); i++) {
      const name = store?.key(i)
      if (name && name.startsWith(prefix)) names.push(name)
    }
    for (const name of names) {
      const entry = storedOf(store?.getItem(name) ?? null)
      if (entry && name === entryKey(storeKey, entry.key)) found.push(entry)
    }
  } catch { /* อ่านไม่ได้ = ใช้เฉพาะสำเนาในหน่วยความจำ */ }
  // FIX7-1224-B (R7-01) รวมสำเนาในหน่วยความจำของแท็บ (รายการที่เขียนลง storage ไม่ได้) รหัสเดียวกันใช้ค่าใน storage
  const prefix = `${storeKey}:`
  for (const [name, entry] of memoryOf(store)) {
    if (name.startsWith(prefix) && !found.some((e) => e.key === entry.key)) found.push(entry)
  }
  found.sort((a, b) => a.at - b.at)
  return found.slice(-MAX_PENDING).map(({ draft, key }) => ({ draft, key }))
}

// ลำดับเวลาที่เพิ่มขึ้นเสมอในแท็บนี้ (เพิ่มหลายรายการในมิลลิวินาทีเดียวกันยังเรียงถูก)
let lastAt = 0
const nextAt = () => (lastAt = Math.max(Date.now(), lastAt + 0.001))

// บันทึกการส่งหนึ่งครั้งของรหัสนี้ก่อนส่ง (เขียนเฉพาะคีย์ของรหัสนี้ รายการของแท็บอื่นไม่ถูกแตะ) คืนจำนวนครั้งที่ส่งรวมครั้งนี้
// รายการเดิมคงลำดับเดิม · เกินเพดาน = ลบรายการเก่าสุด
export function addPending(storeKey: string, entry: PendingReply, store: PendingStore | undefined = browserStore()): number {
  const existing = readPending(storeKey, store)
  const before = storedEntry(store, storeKey, entry.key)
  const tries = (before?.tries ?? 0) + 1
  write(store, storeKey, entry, before?.at ?? nextAt(), tries)
  const others = existing.filter((e) => e.key !== entry.key.toLowerCase())
  for (const old of others.slice(0, Math.max(0, others.length + 1 - MAX_PENDING))) remove(store, entryKey(storeKey, old.key))
  return tries
}

// FIX6-1224-B (R6-04) storage event จากแท็บอื่นที่เกี่ยวกับรายการของบัญชี + เรื่องนี้ (null = ล้างที่เก็บทั้งหมด)
export const pendingKeyChanged = (storeKey: string, key: string | null) => key === null || key === storeKey || key.startsWith(`${storeKey}:`)

// ล้างเฉพาะรายการของรหัสที่ผลยืนยันแล้ว (removeItem คีย์ของรหัสนี้)
export function clearPending(storeKey: string, key: string, store: PendingStore | undefined = browserStore()) {
  migrateLegacy(storeKey, store)
  remove(store, entryKey(storeKey, key))
}

// ข้อความเดิม = รหัสเดิม (ส่งซ้ำหลังล้มเหลว/ไม่ทราบผล ไม่เพิ่มคำตอบซ้ำ) · แก้ข้อความ = คำตอบใหม่ รหัสใหม่
export function pendingFor(entries: PendingReply[], draft: string, newKey: () => string): PendingReply {
  return entries.find((e) => e.draft === draft) ?? { draft, key: newKey() }
}

// FIX5-1224-B (R5-06) ผลปฏิเสธถาวร: ข้อมูลไม่ถูกต้อง (400/413/422) ไม่มีสิทธิ์ (403) ไม่พบเรื่อง (404) = คำขอนี้ไม่ถูกบันทึกและส่งซ้ำก็ไม่ผ่าน
//   ไม่ใช่ผลถาวร: 401 (เข้าสู่ระบบใหม่แล้วตรวจผลได้) 409 (เช่น เรื่องปิด ตรวจผลได้เมื่อเปิดอีกครั้ง) 429 5xx 504 และเครือข่ายล้ม
// FIX6-1224-B (R6-02) เหตุที่เซสชัน (ไม่ใช่ตัวคำขอ): ไม่เป็นผลถาวรแม้สถานะ 4xx · รีเฟรช/เข้าสู่ระบบใหม่แล้วตรวจผลได้
export const SESSION_CODES: ReadonlySet<string> = new Set(['CSRF_INVALID', 'CORE_SESSION', 'AUTH_REQUIRED', 'UNAUTHORIZED'])
export const permanentRejection = (status: number, code?: string) =>
  (status === 400 || status === 403 || status === 404 || status === 413 || status === 422) && !(code && SESSION_CODES.has(code))
const statusOf = (err: unknown) => {
  const status = (err as { status?: unknown } | null)?.status
  return typeof status === 'number' ? status : 0
}
const codeOf = (err: unknown) => {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

// ส่งหรือตรวจผลหนึ่งรายการ: บันทึกก่อนส่ง (ผลหายระหว่างทางแล้วออกจากหน้า กลับมายังส่งด้วยรหัสเดิมได้)
// ได้ผล = ล้างเฉพาะรหัสของรายการนี้ · ปฏิเสธถาวรในการส่งครั้งแรกของรหัสนี้ = ล้างแล้วโยนต่อ
// ปฏิเสธเมื่อเคยส่งแล้ว (ครั้งก่อนอาจบันทึกแล้ว) / เหตุที่เซสชัน / อย่างอื่น = คงรายการไว้ให้ตรวจซ้ำ แล้วโยนต่อ
export async function sendPending<T>(storeKey: string, entry: PendingReply, post: (entry: PendingReply) => Promise<T>,
  store: PendingStore | undefined = browserStore()): Promise<T> {
  const tries = addPending(storeKey, entry, store)
  let result: T
  try {
    result = await post(entry)
  } catch (err) {
    if (tries === 1 && permanentRejection(statusOf(err), codeOf(err))) clearPending(storeKey, entry.key, store)
    throw err
  }
  clearPending(storeKey, entry.key, store)
  return result
}

// FIX7-1224-B (R7-05) ข้อความเมื่อส่ง/ตรวจผลไม่สำเร็จ (401 = หมดเซสชัน หน้าจอจัดการก่อนเรียก)
//   tracked = รายการยังถูกติดตามหลังผล (sendPending ไม่ได้ล้าง) · ล้างแล้วเท่านั้นที่บอกว่า "ไม่ถูกบันทึก" และคืนข้อความไว้ในช่องตอบ
export type RejectionNotice = { kind: 'session' | 'not-saved' | 'maybe-saved' | 'other', message: string, restoreDraft: boolean }
export function rejectionNotice(err: unknown, tracked: boolean, detail: string): RejectionNotice {
  const status = statusOf(err)
  const code = codeOf(err)
  if (code && SESSION_CODES.has(code)) {
    return { kind: 'session', restoreDraft: false,
      message: 'ตรวจผลไม่ได้เพราะเซสชันของแท็บนี้เปลี่ยนไปแล้ว (เช่น เข้าสู่ระบบใหม่ในแท็บอื่น) รีเฟรชหน้าแล้วกด “ตรวจผล” อีกครั้ง ระบบยังติดตามคำตอบนี้อยู่' }
  }
  if (permanentRejection(status, code) && !tracked) {
    return { kind: 'not-saved', restoreDraft: true, message: `${detail} · คำตอบนี้ไม่ถูกบันทึก ระบบเลิกติดตามแล้ว ข้อความอยู่ในช่องตอบ แก้แล้วส่งใหม่ได้` }
  }
  if (permanentRejection(status, code)) {
    return { kind: 'maybe-saved', restoreDraft: false,
      message: `ตรวจผลไม่ได้: ${detail} · คำตอบนี้อาจถูกบันทึกแล้วจากการส่งครั้งก่อน ระบบยังติดตามไว้ ตรวจผลอีกครั้งภายหลัง หรือกด “เลิกติดตาม” ถ้าไม่ต้องการแล้ว` }
  }
  return { kind: 'other', restoreDraft: false, message: detail }
}
