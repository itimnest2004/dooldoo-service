# Dooldoo Service — กติกาสำหรับ Claude และ agent ทุกตัว

คอนโซลของผู้ให้บริการ (เจ้าของแพลตฟอร์ม Dooldoo) ใช้ดูแลบริษัทลูกค้า: อนุญาตหรือถอนโมดูลเสริม ตอบคำขอเปิดใช้ ดูประวัติ จัดการบัญชีเจ้าหน้าที่
- Backend: Node รัน `.ts` ตรง + `pg` ต่อฐานเดียวกับ core (`../dooldoo`)
- UI: React/Vite ใน `ui/`

## เริ่มงานทุกครั้ง

1. อ่านดัชนีเอกสาร `docs/README.md` แล้วเปิดเฉพาะไฟล์ที่เกี่ยวข้อง ห้ามไล่อ่านทุกไฟล์
2. ถาม Knowledge Graph ก่อนเปิดไฟล์ (MCP `graphify` ใน `.mcp.json` หรือ CLI)
   ```
   graphify query "<คำถาม>"     # หาโค้ด/เอกสารที่เกี่ยวข้อง
   graphify explain "<node>"    # อธิบาย node และเพื่อนบ้าน
   graphify section "<หัวข้อ>"   # อ่านเฉพาะหัวข้อใน md แทนการเปิดทั้งไฟล์
   ```
   ไม่พบค่อยใช้ Grep/Glob หลังแก้โค้ดรัน `graphify update .`

## กติกา

- กฎความปลอดภัย ข้อมูล และ git ใช้ร่วมกับ core: อ่าน `../dooldoo/CLAUDE.md` หัวข้อ "ความปลอดภัยและข้อมูล" และ "Git และการส่งงาน"
- ตารางของแอปนี้อยู่ในสคีมา `dooldoo_service` เท่านั้น (migration ใน `src/schema.sql` ต้อง idempotent) เขียนข้อมูล core ได้เฉพาะ `dooldoo.tenant_module_entitlement`, `dooldoo.tenant_module_entitlement_history`, `dooldoo.module_access_request` ห้ามแตะสคีมาบริษัท (`tenantNNNNNN`)
- กติกาสิทธิ์โมดูลต้องตรงกับ core `src/module-entitlement.ts` (เงินเดือนต้องมี HR ถอน HR ถอนเงินเดือนด้วย) และทุกการเปลี่ยนสิทธิ์ต้องเพิ่มแถวประวัติและ audit
- Phase 2: ร่างคำขอ provisioning และ provider audit อยู่ใน `dooldoo_service` (`provision_draft`, `provision_audit`) การเปลี่ยนบริษัท/Super User ทำผ่าน Core HTTP (mTLS, `src/core-client.ts`) ตามสัญญา RBAC-10 เท่านั้น ห้ามเขียนตาราง core หรือสคีมาบริษัทตรง และห้ามเพิ่มทางอนุมัติในคอนโซล (อนุมัติอยู่ใน Core) ห้าม log token/ใบรับรอง/เลขภาษี
- SQL ใช้ `$n` เท่านั้น ข้อความ error ภาษาไทย `{ "error": "..." }`
- ฐาน production (`DATABASE_URL`) ห้ามรันเทสต์ `npm run migrate` บน production ทำได้เมื่อมี backup และผู้สั่งงานอนุมัติ เทสต์ใช้ `DATABASE_URL_TEST` และห้ามปิด guard ใน `src/db-target.ts`
- ห้าม commit `.env*` (ยกเว้น `*.example`) token รหัสผ่าน หรือข้อมูลลูกค้าจริง

## Branch

`main` = production · `test` = branch ทำงานหลัก (commit/push ที่นี่) · มี `nest` และ `name` ตามโครงเดียวกับ core ห้ามเปิด branch ใหม่เองจนกว่าผู้สั่งงานจะสั่ง

## คำสั่ง

```
npm run typecheck · npm run build · npm test (ฐานทดสอบ)
npm run migrate:test · npm run start:test (พอร์ต 3100)
```
