// รหัสภายในของสิทธิ์โมดูล (ตรงกับ core src/modules.ts) ใช้ในฐานข้อมูล ประวัติ และ API
export const modules = { hr: 'บุคคล (HR)', payroll: 'เงินเดือน', transportation: 'ขนส่ง' } as const
export type ModuleCode = keyof typeof modules
export const moduleCodes = Object.keys(modules) as ModuleCode[]

// MOD-HR-1224 (owner 24 ธ.ค. 2569): โมดูลเสริมที่ขายและอนุญาตให้บริษัท HR กับเงินเดือนเป็นโมดูลเดียว
// อนุญาต/ถอน HR = เขียนทั้ง hr และ payroll · รับ 'payroll' จาก API เดิมได้ ถือเป็นโมดูล HR
export const addons = { hr: 'บุคคลและเงินเดือน (HR)', transportation: 'ขนส่ง' } as const
export type AddonCode = keyof typeof addons
export const addonCodes = Object.keys(addons) as AddonCode[]
export const addonIncludes: Record<AddonCode, readonly ModuleCode[]> = { hr: ['hr', 'payroll'], transportation: ['transportation'] }
export const addonShort: Record<AddonCode, string> = { hr: 'HR', transportation: 'ขนส่ง' }
export const addonOf = (code: ModuleCode): AddonCode => code === 'payroll' ? 'hr' : code
// ข้อความผลกระทบเมื่อถอน: บอกเมนูที่ปิดจริงของแต่ละโมดูล
export const addonRevokeImpact: Record<AddonCode, string> = {
  hr: 'หลังถอนสิทธิ์ เมนูพนักงานและเมนูเงินเดือนของบริษัทนี้จะใช้งานไม่ได้ทันที (ข้อมูลที่บันทึกไว้เดิมยังอยู่ อนุญาตคืนได้ภายหลัง)',
  transportation: 'หลังถอนสิทธิ์ เมนูขนส่งของบริษัทนี้จะใช้งานไม่ได้ทันที (ข้อมูลที่บันทึกไว้เดิมยังอยู่ อนุญาตคืนได้ภายหลัง)',
}
export const addonGrantImpact: Record<AddonCode, string> = {
  hr: 'หลังอนุญาต บริษัทนี้จะใช้เมนูพนักงานและเมนูเงินเดือนได้ทันที',
  transportation: 'หลังอนุญาต บริษัทนี้จะใช้เมนูขนส่งได้ทันที',
}
// SQL: แปลงรหัสภายในเป็นโมดูลเสริม (payroll → hr)
export const addonSql = (column: string) => `CASE WHEN ${column} = 'payroll' THEN 'hr' ELSE ${column} END`
