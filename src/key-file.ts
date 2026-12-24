import { statSync } from 'node:fs'

// RBAC-902 (RBAC-11 L-8) ตรวจเจ้าของและสิทธิ์ไฟล์ใบรับรอง/กุญแจ mTLS ก่อนโหลด (ตอนอ่าน config และทุกครั้งที่ไฟล์เปลี่ยน)
// นโยบาย POSIX (Linux บนเซิร์ฟเวอร์จริง):
//   - กุญแจ (DOOLDOO_CORE_CLIENT_KEY): เป็นไฟล์ปกติ เจ้าของ = uid ของ process และ group/other ไม่มีสิทธิ์ใด ๆ (0600 หรือแคบกว่า)
//   - ใบรับรองและ CA (ไม่ลับ): เป็นไฟล์ปกติ และ group/other เขียนไม่ได้ (กันสลับ CA/ใบรับรอง) เจ้าของเป็นใครก็ได้ เช่น root
// แพลตฟอร์มที่ตรวจแบบ POSIX ไม่ได้ (Windows): ค่าเริ่มต้นข้ามการตรวจและเตือนครั้งเดียวต่อ process
//   ถ้าตั้ง DOOLDOO_KEY_PERMISSION_CHECK=require จะปฏิเสธแทน (ใช้บนเครื่องที่ต้องการบังคับ) ค่าอื่นนอกจาก require/ว่าง = ปฏิเสธ config
// ข้อความ error/log มีเพียงชื่อ env และ mode แบบเลขฐานแปด ไม่มีเนื้อหาไฟล์และไม่มี path

export const keyPermissionEnv = 'DOOLDOO_KEY_PERMISSION_CHECK'

export type FileFacts = { isFile: boolean, mode: number, uid: number }
export type FileKind = 'key' | 'public'
export type KeyFileCode = 'MISSING' | 'NOT_FILE' | 'MODE' | 'OWNER' | 'UNSUPPORTED_PLATFORM' | 'BAD_SETTING'

export class KeyFileError extends Error {
  readonly code: KeyFileCode

  constructor(code: KeyFileCode, message: string) {
    super(message)
    this.code = code
  }
}

export type PermissionHost = {
  platform: NodeJS.Platform
  uid: number | undefined
  stat: (path: string) => FileFacts
  mode: 'auto' | 'require'
  warn: (message: string) => void
}

const posix = (platform: NodeJS.Platform) => platform !== 'win32'

export function permissionMode(env: NodeJS.ProcessEnv): 'auto' | 'require' {
  const value = env[keyPermissionEnv]?.trim() ?? ''
  if (value === '') return 'auto'
  if (value === 'require') return 'require'
  throw new KeyFileError('BAD_SETTING', `${keyPermissionEnv} ต้องว่างหรือเป็น require`)
}

let warnedUnsupported = false
export function resetPermissionWarning() {
  warnedUnsupported = false
}

export function realHost(env: NodeJS.ProcessEnv = process.env): PermissionHost {
  return {
    platform: process.platform,
    uid: typeof process.getuid === 'function' ? process.getuid() : undefined,
    stat: (path) => {
      const s = statSync(path)
      return { isFile: s.isFile(), mode: s.mode, uid: s.uid }
    },
    mode: permissionMode(env),
    warn: (message) => console.warn(message),
  }
}

const octal = (mode: number) => '0' + (mode & 0o777).toString(8).padStart(3, '0')

// ตรวจไฟล์เดียว คืน true เมื่อตรวจจริง false เมื่อข้าม (แพลตฟอร์มไม่ใช่ POSIX ในโหมด auto) และ throw KeyFileError เมื่อไม่ผ่าน
export function checkMaterialFile(path: string, envName: string, kind: FileKind, host: PermissionHost): boolean {
  let facts: FileFacts
  try {
    facts = host.stat(path)
  } catch {
    throw new KeyFileError('MISSING', `ไม่พบหรืออ่านข้อมูลไฟล์ของ ${envName} ไม่ได้`)
  }
  if (!facts.isFile) throw new KeyFileError('NOT_FILE', `${envName} ต้องชี้ไฟล์ปกติ`)
  if (!posix(host.platform) || host.uid === undefined) {
    if (host.mode === 'require') {
      throw new KeyFileError('UNSUPPORTED_PLATFORM', `ตรวจสิทธิ์ไฟล์แบบ POSIX บนแพลตฟอร์มนี้ไม่ได้ และตั้ง ${keyPermissionEnv}=require ไว้`)
    }
    if (!warnedUnsupported) {
      warnedUnsupported = true
      host.warn(`ข้ามการตรวจสิทธิ์ไฟล์ใบรับรอง/กุญแจของ Core: แพลตฟอร์มนี้ตรวจแบบ POSIX ไม่ได้ (ตั้ง ${keyPermissionEnv}=require เพื่อปฏิเสธแทน)`)
    }
    return false
  }
  if (kind === 'key') {
    if (facts.mode & 0o077) throw new KeyFileError('MODE', `ไฟล์กุญแจของ ${envName} มีสิทธิ์ ${octal(facts.mode)} กว้างเกิน ต้อง 0600 หรือแคบกว่า`)
    if (facts.uid !== host.uid) throw new KeyFileError('OWNER', `ไฟล์กุญแจของ ${envName} ต้องเป็นของผู้ใช้ที่รันบริการ`)
  } else if (facts.mode & 0o022) {
    throw new KeyFileError('MODE', `ไฟล์ของ ${envName} มีสิทธิ์ ${octal(facts.mode)} group/other เขียนได้ ต้องไม่ให้เขียน`)
  }
  return true
}
