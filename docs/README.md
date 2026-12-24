# ดัชนีเอกสาร dooldoo-service

อ่านไฟล์นี้ก่อน แล้วเปิดเฉพาะเอกสารที่เกี่ยวกับงาน

| ไฟล์ | คืออะไร | อ่านเมื่อ |
|---|---|---|
| `../README.md` | วิธีติดตั้ง เปิดบนฐานทดสอบ/เซิร์ฟเวอร์ ตั้งบัญชีเจ้าของ จัดการสิทธิ์ | ติดตั้ง ใช้งาน หรือ deploy |
| `../CLAUDE.md` | กติกา agent ของ repo นี้ | เริ่มงานทุกครั้ง |
| `screens/` | ภาพหน้าจอก่อน/หลังอนุญาตโมดูล (SVC-01) และหน้า Phase 2 `phase2-*` (desktop 1280 / mobile 390) | ตรวจหน้าจอ |
| `../../dooldoo/docs/plan/design/RBAC-10-provisioning-contract.md` | สัญญา Service → Core (ข้อ 3) และมติเจ้าของ (ข้อ 7) | แก้ client หรือหน้า Super User |
| `../../dooldoo/docs/plan/โมดูลเสริม/SVC-01-service.md` | สเปกงาน SVC-01 ฝั่ง core | แก้กติกาสิทธิ์หรือการเชื่อมกับ core |
| `../../dooldoo/docs/plan/โมดูลเสริม/FND-03.md` | ที่มาตารางสิทธิ์โมดูลและคำขอ | แก้ตารางหรือกติกาสิทธิ์ |

## โค้ด

| ไฟล์ | หน้าที่ |
|---|---|
| `src/server.ts` | เส้นทาง HTTP ทั้งหมด |
| `src/auth.ts` | รหัสผ่าน เซสชัน CSRF จำกัดการล็อกอิน audit |
| `src/entitlements.ts` | อนุญาต/ถอน/คำขอ/ประวัติ |
| `src/core-client.ts` | ไคลเอนต์ mTLS ไป Core (RBAC-10) อ่านใบรับรองจาก env |
| `src/provisioning.ts` | ร่างคำขอ สถานะอนุมัติ การส่ง/ลองซ้ำ และ provider audit |
| `src/db-target.ts` | guard ฐาน test/production |
| `src/report-export.ts`, `src/audit-labels.ts` | ส่งออกบันทึกการทำงานเป็น CSV (SVC-P2) / ป้ายไทยของการกระทำใน audit ใช้ร่วมกับหน้าจอ |
| `src/schema.sql`, `src/migrate.ts` | ตาราง `dooldoo_service` |
| `ui/src/main.tsx`, `ui/src/provisioning.tsx`, `ui/src/common.tsx` | หน้าจอหลัก / หน้า Super User / ส่วนร่วม |
| `test/service.test.ts`, `test/provisioning.test.ts`, `test/core-client.test.ts`, `test/svc-p2.test.ts`, `test/helpers/` | เทสต์ (Core จำลองผ่าน TLS ใบรับรองสร้างตอนรันเทสต์) |
