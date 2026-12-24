import type { Queryable } from './db.ts'

// FIX-1224-B (B-3, รีวิว REVIEW-1224-B มติ Lead 24 ธ.ค. 2569) บรรเทาการอนุมัติตัวเองด้วยสองบัญชี
// ผู้อนุมัติที่ผู้ขอสร้างบัญชี รีเซ็ตรหัสผ่าน เปิดบัญชีคืน หรือให้สิทธิ์อนุมัติ (permission) ภายใน 72 ชั่วโมง อนุมัติคำขอของผู้ขอคนนั้นไม่ได้
// อ่านจาก audit ของ Service (add_staff/reset_password/enable_staff/staff_permissions, detail.staff = บัญชีเป้าหมาย)
// Core ตรวจซ้ำด้วย dooldoo.provider_staff_linked (src/migrations/040-fix-1224-b-provider-staff.sql ใน repo หลัก) กฎเดียวกัน
// ความเสี่ยงที่เหลือ (บัญชีเก่ากว่า 72 ชม. ของคนเดียวกัน) บันทึกที่ docs/plan/07-decisions-risks.md
export const linkedWindowHours = 72
export const linkedMessage = 'ผู้อนุมัติเพิ่งถูกสร้างบัญชี รีเซ็ตรหัสผ่าน เปิดบัญชีคืน หรือได้รับสิทธิ์อนุมัติจากผู้ขอภายใน 72 ชั่วโมง ต้องให้เจ้าหน้าที่คนอื่นอนุมัติ'

export async function approverLinked(db: Queryable, requesterId: string, approverId: string, permission: 'customer_approver' | 'support_approver') {
  const { rows } = await db.query<{ linked: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM dooldoo_service.audit l
       WHERE l.staff_id = $1 AND l.created_at > now() - make_interval(hours => ${linkedWindowHours}) AND l.detail ->> 'staff' = $2::text
         AND (l.action IN ('add_staff', 'reset_password', 'enable_staff')
           OR (l.action = 'staff_permissions' AND coalesce(l.detail -> 'after', '[]'::jsonb) ? $3
               AND NOT coalesce(l.detail -> 'before', '[]'::jsonb) ? $3))) AS linked`,
    [requesterId, approverId, permission],
  )
  return rows[0]?.linked === true
}
