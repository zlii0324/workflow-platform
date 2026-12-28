PRAGMA foreign_keys=ON;
BEGIN;
-- 宿主环境前提
CREATE TABLE t_step_requirement (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos')),
  requirement_kind TEXT NOT NULL CHECK (requirement_kind IN ('application', 'driver', 'session', 'permission')),
  requirement_key TEXT NOT NULL CHECK (length(trim(requirement_key))>0),
  version_spec TEXT CHECK (length(trim(version_spec))>0),
  instruction TEXT NOT NULL CHECK (length(trim(instruction))>0),
  PRIMARY KEY (version_id,platform,requirement_kind,requirement_key),
  FOREIGN KEY (version_id,platform) REFERENCES t_step_platform (version_id,platform) ON DELETE RESTRICT
);
-- 锁定依赖文件
CREATE TABLE t_step_wheel (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos')),
  cpu_arch TEXT NOT NULL CHECK (length(trim(cpu_arch))>0),
  python_abi TEXT NOT NULL CHECK (length(trim(python_abi))>0),
  package_name TEXT NOT NULL CHECK (length(trim(package_name))>0),
  package_version TEXT NOT NULL CHECK (length(trim(package_version))>0),
  is_direct INTEGER NOT NULL CHECK (is_direct IN (0,1)),
  wheel_name TEXT NOT NULL CHECK (length(trim(wheel_name))>0),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64),
  PRIMARY KEY (version_id,platform,cpu_arch,python_abi,package_name),
  FOREIGN KEY (version_id,platform) REFERENCES t_step_platform (version_id,platform) ON DELETE RESTRICT
);
CREATE INDEX ix_step_wheel_1 ON t_step_wheel (sha256);
-- 版本来源
CREATE TABLE t_local_origin (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  origin_kind TEXT NOT NULL CHECK (origin_kind IN ('local', 'generated', 'imported', 'unknown')),
  publisher_uuid TEXT CHECK (length(trim(publisher_uuid))>0),
  manifest_hash TEXT CHECK (length(manifest_hash)=64),
  recorded_at TEXT NOT NULL,
  PRIMARY KEY (version_id),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  CHECK (origin_kind<>'imported' OR (publisher_uuid IS NOT NULL AND manifest_hash IS NOT NULL))
);
-- 入口离线许可
CREATE TABLE t_execution_permit (
  profile_id TEXT NOT NULL CHECK (length(trim(profile_id))>0),
  root_version_id TEXT NOT NULL CHECK (length(trim(root_version_id))>0),
  permit_uuid TEXT NOT NULL CHECK (length(trim(permit_uuid))>0),
  scope_hash TEXT NOT NULL CHECK (length(scope_hash)=64),
  policy_mode TEXT NOT NULL CHECK (policy_mode IN ('offline', 'online_only', 'denied')),
  checked_at TEXT NOT NULL,
  valid_until TEXT,
  proof_key TEXT CHECK (length(trim(proof_key))>0),
  revoked_at TEXT,
  PRIMARY KEY (profile_id,root_version_id),
  UNIQUE (permit_uuid),
  FOREIGN KEY (profile_id,root_version_id) REFERENCES t_remote_state (profile_id,version_id) ON DELETE RESTRICT,
  CHECK ((policy_mode='offline')=(valid_until IS NOT NULL)),
  CHECK (valid_until IS NULL OR valid_until>checked_at),
  CHECK (policy_mode<>'offline' OR proof_key IS NOT NULL),
  CHECK (revoked_at IS NULL OR revoked_at>=checked_at)
);
-- 本地运行确认
CREATE TABLE t_run_consent (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  content_hash TEXT NOT NULL CHECK (length(content_hash)=64),
  reason TEXT NOT NULL CHECK (reason IN ('generated', 'first_import', 'critical')),
  decision TEXT NOT NULL CHECK (decision IN ('accepted', 'declined')),
  decided_at TEXT NOT NULL,
  PRIMARY KEY (id),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_run_consent_1 ON t_run_consent (version_id,reason,decided_at);
COMMIT;
