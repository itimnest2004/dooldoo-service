CREATE SCHEMA IF NOT EXISTS dooldoo_service;
REVOKE ALL ON SCHEMA dooldoo_service FROM PUBLIC;

CREATE TABLE IF NOT EXISTS dooldoo_service.staff (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE,
  display_name text NOT NULL,
  password_hash text NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'staff')),
  disabled_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS service_single_owner ON dooldoo_service.staff (role) WHERE role = 'owner';

CREATE TABLE IF NOT EXISTS dooldoo_service.session (
  token_hash text PRIMARY KEY,
  staff_id uuid NOT NULL REFERENCES dooldoo_service.staff (id) ON DELETE CASCADE,
  csrf_token text NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS service_session_staff ON dooldoo_service.session (staff_id);
CREATE INDEX IF NOT EXISTS service_session_expires ON dooldoo_service.session (expires_at);

CREATE TABLE IF NOT EXISTS dooldoo_service.audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  staff_id uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  staff_name text NOT NULL,
  action text NOT NULL,
  detail jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Phase 2 (RBAC-10): ร่างคำขอ provisioning ที่ส่งให้ Core และ audit ฝั่งผู้ให้บริการ
-- ตารางทั้งหมดอยู่ใน dooldoo_service เท่านั้น ไม่เขียนสคีมาบริษัทหรือตาราง core
CREATE TABLE IF NOT EXISTS dooldoo_service.provision_draft (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operation text NOT NULL CHECK (operation IN ('create_tenant', 'assign_super_user', 'revoke_super_user')),
  tenant_id uuid,
  tenant_label text NOT NULL,
  approval_id uuid NOT NULL UNIQUE,
  idempotency_key uuid NOT NULL UNIQUE,
  confirmation_ref uuid NOT NULL,
  reason text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL CHECK (status IN ('drafted', 'approved', 'submitting', 'unconfirmed', 'executed', 'rejected', 'expired', 'failed', 'cancelled')),
  maybe_sent boolean NOT NULL DEFAULT false,
  requested_by uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  requested_by_name text NOT NULL,
  attempt_count integer NOT NULL DEFAULT 0,
  last_attempt_id uuid,
  last_attempt_at timestamptz,
  last_error_code text,
  last_error_message text,
  core_request_id text,
  result jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS service_provision_draft_created ON dooldoo_service.provision_draft (created_at DESC);
CREATE INDEX IF NOT EXISTS service_provision_draft_tenant ON dooldoo_service.provision_draft (tenant_id);

CREATE TABLE IF NOT EXISTS dooldoo_service.provision_audit (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  draft_id uuid NOT NULL REFERENCES dooldoo_service.provision_draft (id),
  staff_id uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  staff_name text NOT NULL,
  action text NOT NULL,
  tenant_id uuid,
  attempt_id uuid,
  core_request_id text,
  outcome text,
  http_status integer,
  detail jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_provision_audit_draft ON dooldoo_service.provision_audit (draft_id, id);
CREATE INDEX IF NOT EXISTS service_provision_audit_created ON dooldoo_service.provision_audit (created_at DESC);

-- append-only: แก้ไม่ได้เลย ลบได้เฉพาะแถวที่พ้นอายุเก็บ 365 วัน และห้าม TRUNCATE (trigger ระดับแถวไม่ครอบคลุม TRUNCATE)
-- ใช้กับทั้ง audit เดิมของคอนโซลและ provision_audit
CREATE OR REPLACE FUNCTION dooldoo_service.provision_audit_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.created_at <= now() - interval '365 days' THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION '% เป็นแบบเพิ่มอย่างเดียว', TG_TABLE_NAME;
END
$$;
DROP TRIGGER IF EXISTS provision_audit_append_only ON dooldoo_service.provision_audit;
CREATE TRIGGER provision_audit_append_only BEFORE UPDATE OR DELETE ON dooldoo_service.provision_audit
  FOR EACH ROW EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
DROP TRIGGER IF EXISTS provision_audit_no_truncate ON dooldoo_service.provision_audit;
CREATE TRIGGER provision_audit_no_truncate BEFORE TRUNCATE ON dooldoo_service.provision_audit
  FOR EACH STATEMENT EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
DROP TRIGGER IF EXISTS audit_append_only ON dooldoo_service.audit;
CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON dooldoo_service.audit
  FOR EACH ROW EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
DROP TRIGGER IF EXISTS audit_no_truncate ON dooldoo_service.audit;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON dooldoo_service.audit
  FOR EACH STATEMENT EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
-- หมายเหตุ: trigger กันได้เฉพาะ role ที่ไม่ใช่เจ้าของตาราง ต้องแยก migration owner ออกจาก runtime role (ดู RBAC-11 ข้อ M-5)

REVOKE ALL ON ALL TABLES IN SCHEMA dooldoo_service FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA dooldoo_service FROM PUBLIC;

-- CON-ADMIN (CON-1223): สิทธิ์เพิ่มของเจ้าหน้าที่ และบังคับเปลี่ยนรหัสผ่านหลังเจ้าของรีเซ็ต
-- role คง 'owner' | 'staff' ตามเดิม (Core provider_staff_session อ่านค่านี้) สิทธิ์งานช่วยเหลือบริษัทแยกเป็น permissions
-- CON-SUPPORT อ่านคอลัมน์ permissions และ disabled_at ผ่านฟังก์ชันฝั่ง Core ห้ามเปลี่ยนชื่อ
ALTER TABLE dooldoo_service.staff ADD COLUMN IF NOT EXISTS permissions text[] NOT NULL DEFAULT '{}';
ALTER TABLE dooldoo_service.staff ADD COLUMN IF NOT EXISTS password_must_change boolean NOT NULL DEFAULT false;
ALTER TABLE dooldoo_service.staff ADD COLUMN IF NOT EXISTS created_at timestamptz NOT NULL DEFAULT now();
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_permissions_known' AND conrelid = 'dooldoo_service.staff'::regclass) THEN
    ALTER TABLE dooldoo_service.staff ADD CONSTRAINT staff_permissions_known
      CHECK (permissions <@ ARRAY['support', 'support_approver']::text[] AND cardinality(permissions) <= 2);
  END IF;
END
$$;
CREATE INDEX IF NOT EXISTS service_audit_created ON dooldoo_service.audit (created_at DESC, id DESC);

-- CON-SUPPORT (CON-1223): คำขอเข้าช่วยเหลือบริษัท ฝั่งคอนโซลผู้ให้บริการ
-- ตารางนี้เก็บสถานะคิวอนุมัติเท่านั้น การอนุญาต/อนุมัติ/session จริงอยู่ที่ Core (dooldoo.support_*) Service ไม่เขียนสคีมาบริษัท
-- ห้ามเก็บ launch code / token ใด ๆ ในตารางนี้หรือ audit (core_request_id ใช้จับคู่ audit ของ Core)
CREATE TABLE IF NOT EXISTS dooldoo_service.support_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  tenant_code text NOT NULL,
  tenant_name text NOT NULL,
  requester_id uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  requester_name text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('grant', 'break_glass')),
  scope text NOT NULL CHECK (scope IN ('view', 'edit')),
  minutes integer NOT NULL CHECK (minutes BETWEEN 5 AND 240 AND (mode = 'grant' OR minutes <= 120)),
  reason text NOT NULL CHECK (length(reason) BETWEEN 1 AND 500),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'launching', 'launched', 'cancelled', 'failed')),
  approver_id uuid REFERENCES dooldoo_service.staff (id),
  approver_name text,
  decided_at timestamptz,
  core_approval_id uuid,
  core_access_id uuid,
  core_request_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT support_request_two_people CHECK (approver_id IS NULL OR approver_id <> requester_id)
);
CREATE INDEX IF NOT EXISTS service_support_request_status ON dooldoo_service.support_request (status, created_at DESC);
CREATE INDEX IF NOT EXISTS service_support_request_created ON dooldoo_service.support_request (created_at DESC);
REVOKE ALL ON dooldoo_service.support_request FROM PUBLIC;

-- SVC-REDESIGN (24 ธ.ค. 2569) คอนโซลผู้ให้บริการใหม่ (docs/plan/artifact/SVC-REDESIGN/README.md ใน repo หลัก)
-- รันซ้ำได้ทั้งบล็อก · ตารางใหม่อยู่ใน dooldoo_service เท่านั้น การกระทำกับบริษัท/ผู้ใช้จริงไปทาง Core internal API (admin-*.ts)
-- 1) สิทธิ์ใหม่: customer_admin (จัดการบัญชีลูกค้า ขอระงับบริษัท ระงับผู้ใช้ บังคับออก ปลดล็อก) และ customer_approver (อนุมัติระงับ/เปิดบริษัท)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_permissions_known' AND conrelid = 'dooldoo_service.staff'::regclass
             AND pg_get_constraintdef(oid) NOT LIKE '%customer_approver%') THEN
    ALTER TABLE dooldoo_service.staff DROP CONSTRAINT staff_permissions_known;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'staff_permissions_known' AND conrelid = 'dooldoo_service.staff'::regclass) THEN
    ALTER TABLE dooldoo_service.staff ADD CONSTRAINT staff_permissions_known
      CHECK (permissions <@ ARRAY['support', 'support_approver', 'customer_admin', 'customer_approver']::text[] AND cardinality(permissions) <= 4);
  END IF;
END
$$;

-- 2) เหตุผลการปฏิเสธคำขอเข้าช่วยเหลือ (กล่องรออนุมัติบังคับใส่เหตุผลเมื่อปฏิเสธ)
ALTER TABLE dooldoo_service.support_request ADD COLUMN IF NOT EXISTS decision_reason text;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'support_request_decision_reason_len' AND conrelid = 'dooldoo_service.support_request'::regclass) THEN
    ALTER TABLE dooldoo_service.support_request ADD CONSTRAINT support_request_decision_reason_len
      CHECK (decision_reason IS NULL OR length(decision_reason) BETWEEN 1 AND 500);
  END IF;
END
$$;

-- 3) คำขอระงับ/เปิดบริษัทที่รอคนที่สองอนุมัติ (สถานะคิวเท่านั้น สถานะระงับจริงอยู่ที่ Core dooldoo.tenant_suspension)
CREATE TABLE IF NOT EXISTS dooldoo_service.admin_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('tenant_suspend', 'tenant_resume')),
  tenant_id uuid NOT NULL,
  tenant_code text NOT NULL,
  tenant_name text NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  requester_id uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  requester_name text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'cancelled', 'failed')),
  approver_id uuid REFERENCES dooldoo_service.staff (id),
  approver_name text,
  decision_reason text CHECK (decision_reason IS NULL OR length(decision_reason) BETWEEN 1 AND 500),
  decided_at timestamptz,
  core_request_id text,
  failure_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT admin_request_two_people CHECK (approver_id IS NULL OR approver_id <> requester_id)
);
-- บริษัทหนึ่งมีคำขอค้างได้ครั้งละหนึ่งรายการ
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_one_open ON dooldoo_service.admin_request (tenant_id) WHERE status IN ('pending', 'approving');
CREATE INDEX IF NOT EXISTS service_admin_request_status ON dooldoo_service.admin_request (status, created_at DESC);
REVOKE ALL ON dooldoo_service.admin_request FROM PUBLIC;

-- 4) บันทึกการติดต่อลูกค้าของเจ้าหน้าที่ (เพิ่มอย่างเดียว) ไม่ใช่ข้อมูลบริษัท ห้ามใส่รหัสผ่าน/ข้อมูลบัตร (หน้าจอเตือน)
CREATE TABLE IF NOT EXISTS dooldoo_service.company_note (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('call', 'email', 'chat', 'meeting', 'note')),
  body text NOT NULL CHECK (length(btrim(body)) BETWEEN 1 AND 2000),
  author_id uuid NOT NULL REFERENCES dooldoo_service.staff (id),
  author_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS service_company_note_tenant ON dooldoo_service.company_note (tenant_id, created_at DESC);
DROP TRIGGER IF EXISTS company_note_append_only ON dooldoo_service.company_note;
CREATE TRIGGER company_note_append_only BEFORE UPDATE OR DELETE ON dooldoo_service.company_note
  FOR EACH ROW EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
DROP TRIGGER IF EXISTS company_note_no_truncate ON dooldoo_service.company_note;
CREATE TRIGGER company_note_no_truncate BEFORE TRUNCATE ON dooldoo_service.company_note
  FOR EACH STATEMENT EXECUTE FUNCTION dooldoo_service.provision_audit_guard();
REVOKE ALL ON dooldoo_service.company_note FROM PUBLIC;

-- 5) SVC-FIX (SVC-SEC L5/L6 มติ Lead 24 ธ.ค. 2569) รันซ้ำได้
--   verifying = เรียก Core แล้วไม่ทราบผล (คำตอบหาย/timeout/409 ว่าทำไปแล้ว) รอตรวจสถานะบริษัทจาก Core แล้วจบเป็น approved หรือ failed
--   expired   = คำขอ pending ที่ไม่มีผู้อนุมัติภายใน 72 ชั่วโมง (นับจาก created_at ในโค้ด console.ts) ต้องขอใหม่
--   คำขอ verifying ยังนับเป็นคำขอค้าง (บริษัทละหนึ่ง) จนกว่าจะรู้ผล
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%approving%' AND pg_get_constraintdef(oid) NOT LIKE '%verifying%' LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.admin_request DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_status_check') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_status_check
      CHECK (status IN ('pending', 'approving', 'verifying', 'approved', 'rejected', 'cancelled', 'failed', 'expired'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'dooldoo_service' AND indexname = 'service_admin_request_one_open'
             AND indexdef NOT LIKE '%verifying%') THEN
    DROP INDEX dooldoo_service.service_admin_request_one_open;
  END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_one_open ON dooldoo_service.admin_request (tenant_id)
  WHERE status IN ('pending', 'approving', 'verifying');

-- 6) FIX-1224-B (B-6, รีวิว REVIEW-1224-B 24 ธ.ค. 2569) รันซ้ำได้
--   approving = ผู้อนุมัติจองคำขอเข้าช่วยเหลือฉุกเฉินแล้ว กำลังบันทึกที่ Core (จองก่อนเรียก Core ผู้อนุมัติสองคนส่งพร้อมกันไม่ได้)
--   Core คืนผลเดิมเมื่อส่งซ้ำด้วยคำขอเดิม ผู้อนุมัติคนเดิมจึงกดซ้ำคำขอที่ค้าง approving เพื่อตรวจผลได้
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.support_request'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%launching%' AND pg_get_constraintdef(oid) NOT LIKE '%approving%' LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.support_request DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.support_request'::regclass AND conname = 'support_request_status_check') THEN
    ALTER TABLE dooldoo_service.support_request ADD CONSTRAINT support_request_status_check
      CHECK (status IN ('pending', 'approving', 'approved', 'rejected', 'launching', 'launched', 'cancelled', 'failed'));
  END IF;
END
$$;

-- 7) FIX2-1224-B (B-6, รีวิวรอบ 2 REVIEW2-1224-B) รันซ้ำได้ ฐานใหม่และฐานที่รันส่วน 6 แล้วได้ผลเดียวกัน
--   core_maybe_sent = เคยส่งคำขออนุมัติไป Core อย่างน้อยหนึ่งครั้งที่อาจถึง Core (ไม่ทราบผล) ตั้งเป็น true ตอนจองก่อนเรียก Core
--     ล้างกลับเป็น false ได้เฉพาะเมื่อรอบนั้นเป็นรอบเดียวที่ส่งและ Core ปฏิเสธแน่นอน (ไม่ได้บันทึก) คำขอที่อาจถึง Core แล้วไม่คืนเป็น pending
--   approve_attempt = ตัวระบุรอบอนุมัติล่าสุด ผลของรอบเก่าที่มาช้าคืนคำขอเป็น pending ไม่ได้ (เงื่อนไขอัปเดตผูกกับรอบ)
ALTER TABLE dooldoo_service.support_request ADD COLUMN IF NOT EXISTS core_maybe_sent boolean NOT NULL DEFAULT false;
ALTER TABLE dooldoo_service.support_request ADD COLUMN IF NOT EXISTS approve_attempt uuid;
-- คำขอที่ค้าง approving จากรุ่นก่อน (จองแล้วเรียก Core) ถือว่าอาจถึง Core แล้ว
UPDATE dooldoo_service.support_request SET core_maybe_sent = true WHERE status = 'approving' AND NOT core_maybe_sent;

-- 8) FIX2-1224-B (HELP-6) รันซ้ำได้ การตอบเรื่องที่ลูกค้าแจ้งหนึ่งครั้งมี requestKey คงที่ (หน้าจอส่งรหัสเดิมเมื่อส่งซ้ำ)
--   Core คืนข้อความเดิมเมื่อส่งซ้ำ ฝั่ง Service บันทึก audit helpdesk.reply ได้ครั้งเดียวต่อรหัส (แถวเดิมที่ไม่มีรหัส = NULL ไม่ชนกัน)
CREATE UNIQUE INDEX IF NOT EXISTS audit_helpdesk_reply_key ON dooldoo_service.audit ((detail->>'requestKey'))
  WHERE action = 'helpdesk.reply';

-- 9) FIX3-1224-B (B-7 รอบ 3) รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน
--   core_not_after = เส้นตายที่ส่งให้ Core พร้อมคำขอระงับ/เปิดบริษัท (เวลาจอง + settle) Core ไม่ดำเนินการหลังเส้นตาย
--   ผล "ไม่พบ" ที่ Core ตรวจใต้ล็อกของคำขอหลังเส้นตาย = ผลสุดท้าย (NOT_APPLIED) · แถวเดิม = NULL (ตรวจซ้ำย้อนหลัง 24 ชม. ในโค้ด)
ALTER TABLE dooldoo_service.admin_request ADD COLUMN IF NOT EXISTS core_not_after timestamptz;

-- 10) FIX4-1224-B (R4-03, รีวิวรอบ 4) รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน
--   last_checked_at = เวลาที่ตรวจผลจาก Core ครั้งล่าสุด (คิวตรวจผลและตรวจย้อนหลังหมุนตามค่านี้ แถวที่ตรวจแล้วไม่พบผลไม่ขวางแถวถัดไป)
--   late_final = คำขอรุ่นก่อนที่ปิด NOT_APPLIED ไปแล้วได้ผลสุดท้ายจาก Core (ตรวจหลังขั้นระบายงานรุ่นเดิม) ไม่ต้องตรวจซ้ำอีก
--   start_enforced = ทุกรอบอนุมัติที่อาจถึง Core ของคำขอเข้าช่วยเหลือนี้ส่ง startBy (Core บังคับเส้นตาย) ผล APPROVAL_NOT_FOUND จึงเป็นผลสุดท้าย
--     แถวเดิม = false (อาจมีรอบจาก Service รุ่นก่อนที่ไม่ส่ง startBy) ปิดเป็นไม่สำเร็จได้หลังขั้นระบายงานรุ่นเดิมเท่านั้น
ALTER TABLE dooldoo_service.admin_request ADD COLUMN IF NOT EXISTS last_checked_at timestamptz;
ALTER TABLE dooldoo_service.admin_request ADD COLUMN IF NOT EXISTS late_final boolean NOT NULL DEFAULT false;
ALTER TABLE dooldoo_service.support_request ADD COLUMN IF NOT EXISTS start_enforced boolean NOT NULL DEFAULT false;

-- SVC-OPS-1229 แพ็ก 1 รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน
--   reissue_super_user_invite = ร่างออกลิงก์เชิญ Super User คนแรกใหม่ (ลิงก์เดิมหาย/หมดอายุ) ต้องผ่านผู้อนุมัติในหน้าอนุมัติของ Core เหมือนร่างอื่น
--   ลิงก์/รหัสเชิญไม่เก็บในตารางใดของ Service (แสดงครั้งเดียวในคำตอบของการส่ง)
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.provision_draft'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%create_tenant%' AND pg_get_constraintdef(oid) NOT LIKE '%reissue_super_user_invite%' LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.provision_draft DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.provision_draft'::regclass AND conname = 'provision_draft_operation_check') THEN
    ALTER TABLE dooldoo_service.provision_draft ADD CONSTRAINT provision_draft_operation_check
      CHECK (operation IN ('create_tenant', 'assign_super_user', 'revoke_super_user', 'reissue_super_user_invite'));
  END IF;
END
$$;

-- SVC-OPS-1229 แพ็ก 2 รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน
--   user_password_reset = คำขอลิงก์ตั้งรหัสผ่านใหม่ของผู้ใช้ที่เป็น Super User ต้องมีผู้อนุมัติ customer_approver คนละคน (กลไกสองคนเดิม)
--   user_id/user_label = ผู้ใช้เป้าหมาย · tenant_* = บริษัทหนึ่งที่ผู้ใช้เป็น Super User (แสดงในกล่องรออนุมัติ)
--   ลิงก์/รหัสไม่เก็บในตารางใดของ Service (แสดงครั้งเดียวในคำตอบของการอนุมัติ)
--   คำขอค้างของบริษัท (ระงับ/เปิด) นับเฉพาะชนิดบริษัท · คำขอลิงก์ค้างได้ผู้ใช้ละหนึ่ง
ALTER TABLE dooldoo_service.admin_request ADD COLUMN IF NOT EXISTS user_id uuid;
ALTER TABLE dooldoo_service.admin_request ADD COLUMN IF NOT EXISTS user_label text;
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%tenant_suspend%' AND pg_get_constraintdef(oid) NOT LIKE '%user_password_reset%' LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.admin_request DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_kind_check') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_kind_check
      CHECK (kind IN ('tenant_suspend', 'tenant_resume', 'user_password_reset'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_user_target') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_user_target
      CHECK ((kind = 'user_password_reset') = (user_id IS NOT NULL)
        AND (user_label IS NULL OR length(user_label) BETWEEN 1 AND 200));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'dooldoo_service' AND indexname = 'service_admin_request_one_open'
             AND indexdef NOT LIKE '%tenant_suspend%') THEN
    DROP INDEX dooldoo_service.service_admin_request_one_open;
  END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_one_open ON dooldoo_service.admin_request (tenant_id)
  WHERE status IN ('pending', 'approving', 'verifying') AND kind IN ('tenant_suspend', 'tenant_resume');
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_user_open ON dooldoo_service.admin_request (user_id)
  WHERE status IN ('pending', 'approving', 'verifying') AND kind = 'user_password_reset';

-- SVC-OPS-1229 แพ็ก 6 รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน (docs/plan/artifact/SVC-OPS-1229/PACK-6.md ใน repo หลัก)
--   tenant_close / tenant_reopen = ปิดบริษัท (ลูกค้าดู/ส่งออกได้ บันทึกไม่ได้ เก็บข้อมูล 5 ปี) และเปิดคืน ใช้กลไกสองคนและการตรวจผลเดียวกับระงับ/เปิด
--   tenant_export = ส่งออกข้อมูลบริษัททั้งชุดตามคำขอของเจ้าหน้าที่ (ผู้อนุมัติ customer_approver คนละคน) ลิงก์แสดงครั้งเดียวในคำตอบการอนุมัติ
--     ไม่เก็บลิงก์/รหัส/ไฟล์ในตารางใดของ Service (ไฟล์สร้างที่ Core ตอนผู้ถือลิงก์ดาวน์โหลด)
--   คำขอค้างของบริษัท: ระงับ/เปิด/ปิด/เปิดคืน รวมกันบริษัทละหนึ่ง · คำขอส่งออกค้างได้บริษัทละหนึ่งแยกต่างหาก
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND contype = 'c'
             AND pg_get_constraintdef(oid) LIKE '%user_password_reset%' AND pg_get_constraintdef(oid) LIKE '%tenant_suspend%'
             AND pg_get_constraintdef(oid) NOT LIKE '%tenant_export%' AND pg_get_constraintdef(oid) NOT LIKE '%user_id%' LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.admin_request DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_kind_check') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_kind_check
      CHECK (kind IN ('tenant_suspend', 'tenant_resume', 'user_password_reset', 'tenant_close', 'tenant_reopen', 'tenant_export'));
  END IF;
  IF EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'dooldoo_service' AND indexname = 'service_admin_request_one_open'
             AND indexdef NOT LIKE '%tenant_close%') THEN
    DROP INDEX dooldoo_service.service_admin_request_one_open;
  END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_one_open ON dooldoo_service.admin_request (tenant_id)
  WHERE status IN ('pending', 'approving', 'verifying') AND kind IN ('tenant_suspend', 'tenant_resume', 'tenant_close', 'tenant_reopen');
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_export_open ON dooldoo_service.admin_request (tenant_id)
  WHERE status IN ('pending', 'approving', 'verifying') AND kind = 'tenant_export';

-- SVC-OPS-APPROVER รันซ้ำได้ ฐานใหม่และฐานเดิมได้ผลเดียวกัน (docs/plan/artifact/SVC-OPS-1229/PACK-APPROVER.md ใน repo หลัก)
--   approver_enable / approver_disable = เปิดคืน/ปิดผู้อนุมัติของหน้าอนุมัติใน Core (สองคน: ผู้ขอ → customer_approver คนละคน Core ตรวจซ้ำ)
--     user_id = บัญชี Core ของผู้อนุมัติที่ทีมปฏิบัติการลงทะเบียนไว้ (คอนโซลเลือกบัญชีใหม่หรือผูกบัญชีเจ้าหน้าที่ไม่ได้ SEC-APPROVER H-1)
--   สองชนิดนี้ไม่ผูกบริษัท (tenant_* ว่าง) · ชนิดอื่นรวมลิงก์ตั้งรหัสผ่าน (user_password_reset) ต้องมีบริษัทครบเหมือนเดิม
--   คำขอทะเบียนผู้อนุมัติค้างได้บัญชีละหนึ่ง
--   ฐานทดสอบที่เคยรันฉบับก่อน (ยังไม่ขึ้น production): ถอนคอลัมน์ link_staff_id และแปลงชนิด approver_register ที่ค้างเป็น approver_enable
ALTER TABLE dooldoo_service.admin_request DROP COLUMN IF EXISTS link_staff_id;
ALTER TABLE dooldoo_service.admin_request ALTER COLUMN tenant_id DROP NOT NULL;
ALTER TABLE dooldoo_service.admin_request ALTER COLUMN tenant_code DROP NOT NULL;
ALTER TABLE dooldoo_service.admin_request ALTER COLUMN tenant_name DROP NOT NULL;
DROP INDEX IF EXISTS dooldoo_service.service_admin_request_approver_open;
DO $$
DECLARE c record;
BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND contype = 'c'
             AND ((pg_get_constraintdef(oid) LIKE '%tenant_export%' AND pg_get_constraintdef(oid) NOT LIKE '%approver_enable%')
               OR (conname IN ('admin_request_user_target', 'admin_request_tenant_target') AND pg_get_constraintdef(oid) NOT LIKE '%approver_enable%')) LOOP
    EXECUTE format('ALTER TABLE dooldoo_service.admin_request DROP CONSTRAINT %I', c.conname);
  END LOOP;
  UPDATE dooldoo_service.admin_request SET kind = 'approver_enable' WHERE kind = 'approver_register';
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_kind_check') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_kind_check
      CHECK (kind IN ('tenant_suspend', 'tenant_resume', 'user_password_reset', 'tenant_close', 'tenant_reopen', 'tenant_export',
        'approver_enable', 'approver_disable'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_user_target') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_user_target
      CHECK ((kind IN ('user_password_reset', 'approver_enable', 'approver_disable')) = (user_id IS NOT NULL)
        AND (user_label IS NULL OR length(user_label) BETWEEN 1 AND 200));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'dooldoo_service.admin_request'::regclass AND conname = 'admin_request_tenant_target') THEN
    ALTER TABLE dooldoo_service.admin_request ADD CONSTRAINT admin_request_tenant_target
      CHECK (CASE WHEN kind IN ('approver_enable', 'approver_disable') THEN tenant_id IS NULL AND tenant_code IS NULL AND tenant_name IS NULL
        ELSE tenant_id IS NOT NULL AND tenant_code IS NOT NULL AND tenant_name IS NOT NULL END);
  END IF;
END
$$;
CREATE UNIQUE INDEX IF NOT EXISTS service_admin_request_approver_one_open ON dooldoo_service.admin_request (user_id)
  WHERE status IN ('pending', 'approving', 'verifying') AND kind IN ('approver_enable', 'approver_disable');
