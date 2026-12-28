// ป้ายภาษาไทยของการกระทำใน audit ใช้ร่วมกันระหว่างหน้าจอ (ui/src/admin.tsx) และไฟล์ส่งออก (src/report-export.ts)
// ย้ายมาจาก ui/src/admin.tsx (SVC-P2) เนื้อหาเดิม ไม่มีรหัสงานหรือคำศัพท์ระบบในข้อความ

export const actionLabels: Record<string, string> = {
  setup: 'ตั้งค่าบัญชีเจ้าของ', login: 'เข้าสู่ระบบ', logout: 'ออกจากระบบ',
  grant: 'อนุญาตโมดูล', revoke: 'ถอนสิทธิ์โมดูล', approve: 'อนุมัติคำขอโมดูล', reject: 'ปฏิเสธคำขอโมดูล',
  add_staff: 'เพิ่มเจ้าหน้าที่', disable_staff: 'ระงับเจ้าหน้าที่', enable_staff: 'เปิดบัญชีเจ้าหน้าที่', rename_staff: 'แก้ชื่อเจ้าหน้าที่',
  staff_permissions: 'แก้สิทธิ์เจ้าหน้าที่', reset_password: 'รีเซ็ตรหัสผ่าน', change_password: 'เปลี่ยนรหัสผ่าน',
  draft_created: 'สร้างร่าง', submit: 'ส่งไป Core', retry: 'ส่งซ้ำไป Core', result: 'ผลจาก Core', executed: 'Core ดำเนินการแล้ว',
  stale_result: 'ผลของรอบเก่า', approval_checked: 'ตรวจสถานะอนุมัติ', cancelled: 'ยกเลิกร่าง', superseded: 'เปลี่ยนผู้ใช้เป้าหมาย', expired: 'ร่างหมดอายุ',
  approval_requested: 'ส่งให้ผู้อนุมัติในหน้าอนุมัติของ Core', // SVC-OPS-1229 แพ็ก 1
  // CON-SUPPORT / SVC-REDESIGN
  'support.request': 'ขอเข้าช่วยเหลือ', 'support.approve': 'อนุมัติเข้าช่วยเหลือฉุกเฉิน', 'support.reject': 'ปฏิเสธเข้าช่วยเหลือ',
  'support.cancel': 'ยกเลิกคำขอเข้าช่วยเหลือ', 'support.enter': 'เข้าช่วยเหลือบริษัท', 'support.exit': 'ยุติการเข้าช่วยเหลือ', 'support.launch_failed': 'เข้าช่วยเหลือไม่สำเร็จ',
  'tenant.suspend_request': 'ขอระงับบริษัท', 'tenant.resume_request': 'ขอเปิดบริษัทอีกครั้ง',
  'tenant.suspend': 'ระงับบริษัท', 'tenant.resume': 'เปิดบริษัทอีกครั้ง', 'tenant.suspend_failed': 'ระงับบริษัทไม่สำเร็จ', 'tenant.resume_failed': 'เปิดบริษัทไม่สำเร็จ',
  'tenant.suspend_reject': 'ปฏิเสธคำขอระงับบริษัท', 'tenant.resume_reject': 'ปฏิเสธคำขอเปิดบริษัท',
  'tenant.suspend_cancel': 'ยกเลิกคำขอระงับบริษัท', 'tenant.resume_cancel': 'ยกเลิกคำขอเปิดบริษัท',
  'company.note': 'เพิ่มบันทึกการติดต่อ', 'user.sessions_revoke': 'บังคับผู้ใช้ออกจากระบบ', 'user.unlock': 'ปลดล็อกผู้ใช้',
  'user.suspend': 'ระงับผู้ใช้ทั้งระบบ', 'user.resume': 'คืนสิทธิ์ผู้ใช้',
  // UIFIX2 S-M4 action ใหม่ของ SVC-FIX (ไม่มีสิทธิ์/Core ปฏิเสธ = ถูกปฏิเสธ · เชื่อมต่อไม่ได้ = ไม่สำเร็จ · Core ไม่ตอบผล = ยังไม่ทราบผล)
  'tenant.suspend_unknown': 'ระงับบริษัท ยังไม่ทราบผลจาก Core', 'tenant.resume_unknown': 'เปิดบริษัท ยังไม่ทราบผลจาก Core',
  'tenant.suspend_expired': 'คำขอระงับบริษัทหมดอายุ', 'tenant.resume_expired': 'คำขอเปิดบริษัทหมดอายุ',
  'tenant.request_denied': 'ขอระงับ/เปิดบริษัทถูกปฏิเสธ', 'tenant.approve_denied': 'อนุมัติระงับ/เปิดบริษัทถูกปฏิเสธ',
  'tenant.reject_denied': 'ไม่อนุมัติระงับ/เปิดบริษัทถูกปฏิเสธ', 'tenant.cancel_denied': 'ยกเลิกคำขอระงับ/เปิดบริษัทถูกปฏิเสธ',
  'user.sessions_revoke_denied': 'บังคับผู้ใช้ออกจากระบบถูกปฏิเสธ', 'user.unlock_denied': 'ปลดล็อกผู้ใช้ถูกปฏิเสธ',
  'user.suspend_denied': 'ระงับผู้ใช้ถูกปฏิเสธ', 'user.resume_denied': 'คืนสิทธิ์ผู้ใช้ถูกปฏิเสธ',
  'user.sessions_revoke_failed': 'บังคับผู้ใช้ออกจากระบบไม่สำเร็จ', 'user.unlock_failed': 'ปลดล็อกผู้ใช้ไม่สำเร็จ',
  'user.suspend_failed': 'ระงับผู้ใช้ไม่สำเร็จ', 'user.resume_failed': 'คืนสิทธิ์ผู้ใช้ไม่สำเร็จ',
  // HELP-CONTACT เรื่องที่ลูกค้าแจ้ง / ช่องทางติดต่อ
  'helpdesk.reply': 'ตอบเรื่องที่ลูกค้าแจ้ง', 'helpdesk.close': 'ปิดเรื่องที่ลูกค้าแจ้ง', 'helpdesk.reopen': 'เปิดเรื่องที่ลูกค้าแจ้งอีกครั้ง',
  'helpdesk.contact': 'แก้ช่องทางติดต่อที่ลูกค้าเห็น',
  // SVC-P2
  'report.export': 'ส่งออกรายงาน',
  // SVC-OPS-1229 แพ็ก 3
  'ops.error_search': 'ค้นข้อผิดพลาดของระบบ',
  // SVC-OPS-1229 แพ็ก 4
  'health.check': 'ตรวจความพร้อมและข้อมูลบริษัท', 'health.check_denied': 'ตรวจความพร้อมและข้อมูลบริษัทถูกปฏิเสธ',
  'health.check_failed': 'ตรวจความพร้อมและข้อมูลบริษัทไม่สำเร็จ',
  // SVC-OPS-1229 แพ็ก 2 ลิงก์ตั้งรหัสผ่านใหม่ของผู้ใช้ลูกค้า (บันทึกไม่มีลิงก์)
  'user.password_reset_link': 'ออกลิงก์ตั้งรหัสผ่านใหม่', 'user.password_reset_link_denied': 'ออกลิงก์ตั้งรหัสผ่านใหม่ถูกปฏิเสธ',
  'user.password_reset_link_failed': 'ออกลิงก์ตั้งรหัสผ่านใหม่ไม่สำเร็จ',
  'user.password_reset_request': 'ขออนุมัติลิงก์ตั้งรหัสผ่านใหม่', 'user.password_reset_request_denied': 'ขออนุมัติลิงก์ตั้งรหัสผ่านใหม่ถูกปฏิเสธ',
  'user.password_reset_approve_denied': 'อนุมัติลิงก์ตั้งรหัสผ่านใหม่ถูกปฏิเสธ', 'user.password_reset_failed': 'ออกลิงก์ตั้งรหัสผ่านใหม่ (อนุมัติแล้ว) ไม่สำเร็จ',
  'user.password_reset_reject': 'ปฏิเสธคำขอลิงก์ตั้งรหัสผ่านใหม่', 'user.password_reset_cancel': 'ยกเลิกคำขอลิงก์ตั้งรหัสผ่านใหม่',
  'user.password_reset_expired': 'คำขอลิงก์ตั้งรหัสผ่านใหม่หมดอายุ',
}
