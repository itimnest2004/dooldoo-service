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

REVOKE ALL ON ALL TABLES IN SCHEMA dooldoo_service FROM PUBLIC;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA dooldoo_service FROM PUBLIC;
