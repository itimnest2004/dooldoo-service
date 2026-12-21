export const modules = { hr: 'บุคคล (HR)', payroll: 'เงินเดือน', transportation: 'ขนส่ง' } as const
export type ModuleCode = keyof typeof modules
export const moduleCodes = Object.keys(modules) as ModuleCode[]
