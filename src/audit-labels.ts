// ป้ายภาษาไทยของการกระทำใน audit ใช้ร่วมกันระหว่างหน้าจอ (ui/src/admin.tsx) และไฟล์ส่งออก (src/report-export.ts)
// ย้ายมาจาก ui/src/admin.tsx (SVC-P2) เนื้อหาเดิม ไม่มีรหัสงานหรือคำศัพท์ระบบในข้อความ

export const actionLabels: Record<string, string> = {
  setup: 'ตั้งค่าบัญชีเจ้าของ', login: 'เข้าสู่ระบบ', logout: 'ออกจากระบบ',
  grant: 'อนุญาตโมดูล', revoke: 'ถอนสิทธิ์โมดูล', approve: 'อนุมัติคำขอโมดูล', reject: 'ปฏิเสธคำขอโมดูล',
  add_staff: 'เพิ่มเจ้าหน้าที่', disable_staff: 'ระงับเจ้าหน้าที่', enable_staff: 'เปิดบัญชีเจ้าหน้าที่', rename_staff: 'แก้ชื่อเจ้าหน้าที่',
  staff_permissions: 'แก้สิทธิ์เจ้าหน้าที่', reset_password: 'รีเซ็ตรหัสผ่าน', change_password: 'เปลี่ยนรหัสผ่าน',
  draft_created: 'สร้างคำขอ', submit: 'ส่งไป Core', retry: 'ส่งซ้ำไป Core', result: 'ผลจาก Core', executed: 'Core ดำเนินการแล้ว',
  stale_result: 'ผลของรอบเก่า', approval_checked: 'ตรวจสถานะอนุมัติ', cancelled: 'ยกเลิกคำขอ', superseded: 'เปลี่ยนผู้ใช้เป้าหมาย', expired: 'คำขอหมดอายุ',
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
  // SVC-OPS-1229 แพ็ก 6 ปิดบริษัท/เปิดคืน (สองคน) และส่งออกข้อมูลบริษัททั้งชุด (บันทึกไม่มีลิงก์)
  'tenant.close_request': 'ขอปิดบริษัท', 'tenant.reopen_request': 'ขอเปิดบริษัทที่ปิดแล้วคืน',
  'tenant.close': 'ปิดบริษัท (เก็บข้อมูล 5 ปี)', 'tenant.reopen': 'เปิดบริษัทที่ปิดแล้วคืน',
  'tenant.close_failed': 'ปิดบริษัทไม่สำเร็จ', 'tenant.reopen_failed': 'เปิดบริษัทคืนไม่สำเร็จ',
  'tenant.close_unknown': 'ปิดบริษัท ยังไม่ทราบผลจาก Core', 'tenant.reopen_unknown': 'เปิดบริษัทคืน ยังไม่ทราบผลจาก Core',
  'tenant.close_reject': 'ปฏิเสธคำขอปิดบริษัท', 'tenant.reopen_reject': 'ปฏิเสธคำขอเปิดบริษัทคืน',
  'tenant.close_cancel': 'ยกเลิกคำขอปิดบริษัท', 'tenant.reopen_cancel': 'ยกเลิกคำขอเปิดบริษัทคืน',
  'tenant.close_expired': 'คำขอปิดบริษัทหมดอายุ', 'tenant.reopen_expired': 'คำขอเปิดบริษัทคืนหมดอายุ',
  'tenant.export_request': 'ขอส่งออกข้อมูลบริษัททั้งชุด', 'tenant.export_request_denied': 'ขอส่งออกข้อมูลบริษัทถูกปฏิเสธ',
  'tenant.export': 'ออกลิงก์ส่งออกข้อมูลบริษัททั้งชุด', 'tenant.export_failed': 'ออกลิงก์ส่งออกข้อมูลบริษัทไม่สำเร็จ',
  'tenant.export_approve_denied': 'อนุมัติส่งออกข้อมูลบริษัทถูกปฏิเสธ', 'tenant.export_reject': 'ปฏิเสธคำขอส่งออกข้อมูลบริษัท',
  'tenant.export_cancel': 'ยกเลิกคำขอส่งออกข้อมูลบริษัท', 'tenant.export_expired': 'คำขอส่งออกข้อมูลบริษัทหมดอายุ',
  // SVC-OPS-1229 แพ็ก 5 แพ็กเกจ/การชำระ และประกาศถึงลูกค้า
  'billing.subscription_set': 'ตั้ง/แก้แพ็กเกจบริษัท', 'billing.subscription_set_denied': 'ตั้ง/แก้แพ็กเกจบริษัทถูกปฏิเสธ',
  'billing.subscription_set_failed': 'ตั้ง/แก้แพ็กเกจบริษัทไม่สำเร็จ',
  'billing.payment_record': 'บันทึกการชำระค่าบริการ', 'billing.payment_record_denied': 'บันทึกการชำระค่าบริการถูกปฏิเสธ',
  'billing.payment_record_failed': 'บันทึกการชำระค่าบริการไม่สำเร็จ',
  'notice.create': 'สร้างประกาศถึงลูกค้า', 'notice.create_denied': 'สร้างประกาศถึงลูกค้าถูกปฏิเสธ', 'notice.create_failed': 'สร้างประกาศถึงลูกค้าไม่สำเร็จ',
  'notice.cancel': 'ยกเลิกประกาศถึงลูกค้า', 'notice.cancel_denied': 'ยกเลิกประกาศถึงลูกค้าถูกปฏิเสธ', 'notice.cancel_failed': 'ยกเลิกประกาศถึงลูกค้าไม่สำเร็จ',
  // SVC-OPS-APPROVER ปิด/เปิดคืนผู้อนุมัติของหน้าอนุมัติ (สองคน)
  'approver.enable_request': 'ขอเปิดผู้อนุมัติคืน', 'approver.enable_request_denied': 'ขอเปิดผู้อนุมัติคืนถูกปฏิเสธ',
  'approver.enable': 'เปิดผู้อนุมัติคืน', 'approver.enable_failed': 'เปิดผู้อนุมัติคืนไม่สำเร็จ',
  'approver.enable_approve_denied': 'อนุมัติการเปิดผู้อนุมัติคืนถูกปฏิเสธ', 'approver.enable_reject': 'ปฏิเสธคำขอเปิดผู้อนุมัติคืน',
  'approver.enable_cancel': 'ยกเลิกคำขอเปิดผู้อนุมัติคืน', 'approver.enable_expired': 'คำขอเปิดผู้อนุมัติคืนหมดอายุ',
  'approver.disable_request': 'ขอปิดผู้อนุมัติ', 'approver.disable_request_denied': 'ขอปิดผู้อนุมัติถูกปฏิเสธ',
  'approver.disable': 'ปิดผู้อนุมัติ', 'approver.disable_failed': 'ปิดผู้อนุมัติไม่สำเร็จ',
  'approver.disable_approve_denied': 'อนุมัติการปิดผู้อนุมัติถูกปฏิเสธ', 'approver.disable_reject': 'ปฏิเสธคำขอปิดผู้อนุมัติ',
  'approver.disable_cancel': 'ยกเลิกคำขอปิดผู้อนุมัติ', 'approver.disable_expired': 'คำขอปิดผู้อนุมัติหมดอายุ',
}
