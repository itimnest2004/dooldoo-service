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
