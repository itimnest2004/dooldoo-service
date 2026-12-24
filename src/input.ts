export class HttpError extends Error {
  readonly status: number
  // FIX6-1224-B (R6-02) รหัสผิดพลาดที่หน้าจอใช้แยกเหตุ (เช่น CSRF_INVALID = เซสชันของแท็บไม่ตรง ไม่ใช่ผลปฏิเสธถาวร) ส่งใน body เป็น code
  readonly code?: string

  constructor(message: string, status = 400, code?: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

export function requiredText(value: unknown, label: string, max: number) {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(`กรุณาระบุ${label}`)
  if (value.length > max || value.includes('\0')) throw new HttpError(`${label}ไม่ถูกต้องหรือยาวเกิน ${max} ตัวอักษร`)
  return value.trim()
}

export function uuid(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new HttpError(`ไม่พบ${label}`, 404)
  }
  return value
}
