export class HttpError extends Error {
  readonly status: number

  constructor(message: string, status = 400) {
    super(message)
    this.status = status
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
