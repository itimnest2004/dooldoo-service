// FIX4-1224-B (R4-03) ขั้นระบายงานรุ่นเดิม: คำขอที่ส่งไป Core โดย Service รุ่นก่อน (ไม่มีเส้นตาย notAfter/startBy)
// อาจไปถึงและถูกดำเนินการที่ Core ภายหลังได้ ผล "ไม่พบ" จาก Core จึงยังไม่ใช่ผลสุดท้ายของคำขอรุ่นเก่า
// ผู้ดูแลตั้ง DOOLDOO_SERVICE_LEGACY_DRAINED_AT = เวลา (ISO UTC) ที่หยุด Service รุ่นเดิมทุกตัวแล้ว (ไม่มีผู้ส่งคำขอแบบไม่มีเส้นตายเหลือ)
// ผล "ไม่พบ" ที่ Core ตรวจหลังเวลานั้น + ระยะเผื่อ (คำขอที่ค้างอยู่ระหว่างทาง/กำลังทำงานที่ Core จบแล้ว) = ผลสุดท้าย
// ไม่ตั้ง/รูปแบบผิด = ยังไม่ระบาย: คำขอรุ่นเก่าคงสถานะรอตรวจ ไม่ปิดเป็นไม่สำเร็จ
export const LEGACY_DRAIN_ENV = 'DOOLDOO_SERVICE_LEGACY_DRAINED_AT'
export const LEGACY_DRAIN_MARGIN_MINUTES = 15

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/

export function legacyDrainedAt(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env[LEGACY_DRAIN_ENV]?.trim()
  if (!raw || !ISO_TIME.test(raw) || Number.isNaN(Date.parse(raw))) return null
  return raw
}

// SQL: เวลาที่ตรวจ ($at) อยู่หลังขั้นระบาย + ระยะเผื่อ ($drained NULL = ยังไม่ระบาย = false)
export const afterLegacyDrain = (at: string, drained: string) =>
  `(${drained}::timestamptz IS NOT NULL AND ${at}::timestamptz IS NOT NULL
    AND ${at}::timestamptz > ${drained}::timestamptz + make_interval(mins => ${LEGACY_DRAIN_MARGIN_MINUTES}))`
