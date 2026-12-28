PRAGMA foreign_keys=ON;
BEGIN;
ALTER TABLE t_review ADD COLUMN reviewed_hash TEXT CHECK (length(reviewed_hash)=64);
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
-- 限定调用链授权
CREATE TABLE t_dependency_grant (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  root_version_id TEXT NOT NULL CHECK (length(trim(root_version_id))>0),
  node_path TEXT NOT NULL CHECK (length(trim(node_path))>0),
  target_version_id TEXT NOT NULL CHECK (length(trim(target_version_id))>0),
  granted_by TEXT NOT NULL CHECK (length(trim(granted_by))>0),
  granted_at TEXT NOT NULL,
  revoked_by TEXT CHECK (length(trim(revoked_by))>0),
  revoked_at TEXT,
  revoke_reason TEXT CHECK (length(trim(revoke_reason))>0),
  PRIMARY KEY (id),
  FOREIGN KEY (root_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (target_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (granted_by) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (revoked_by) REFERENCES t_user (id) ON DELETE RESTRICT,
  CHECK (root_version_id<>target_version_id),
  CHECK (substr(node_path,1,1)='/' AND length(node_path)>1),
  CHECK ((revoked_by IS NULL)=(revoked_at IS NULL)),
  CHECK ((revoke_reason IS NULL)=(revoked_at IS NULL)),
  CHECK (revoked_at IS NULL OR revoked_at>=granted_at)
);
CREATE INDEX ix_dependency_grant_1 ON t_dependency_grant (target_version_id,revoked_at);
-- 分发路径快照
CREATE TABLE t_distribution_path (
  distribution_id TEXT NOT NULL CHECK (length(trim(distribution_id))>0),
  node_path TEXT NOT NULL CHECK (length(trim(node_path))>0),
  target_version_id TEXT NOT NULL CHECK (length(trim(target_version_id))>0),
  basis TEXT NOT NULL CHECK (basis IN ('owner', 'direct', 'delegated', 'admin')),
  grant_id TEXT CHECK (length(trim(grant_id))>0),
  PRIMARY KEY (distribution_id,node_path),
  FOREIGN KEY (grant_id) REFERENCES t_dependency_grant (id) ON DELETE RESTRICT,
  FOREIGN KEY (distribution_id,target_version_id) REFERENCES t_distribution_item (distribution_id,version_id) ON DELETE RESTRICT,
  CHECK (substr(node_path,1,1)='/' AND length(node_path)>1),
  CHECK ((basis='delegated')=(grant_id IS NOT NULL))
);
CREATE INDEX ix_distribution_path_1 ON t_distribution_path (grant_id);
CREATE INDEX ix_distribution_path_2 ON t_distribution_path (distribution_id,target_version_id);
-- 共享版本运行策略
CREATE TABLE t_execution_policy (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  risk_level TEXT NOT NULL CHECK (risk_level IN ('normal', 'high')),
  offline_seconds INTEGER NOT NULL CHECK (offline_seconds>=0),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by))>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (version_id),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (updated_by) REFERENCES t_user (id) ON DELETE RESTRICT,
  CHECK (risk_level<>'high' OR offline_seconds=0)
);
-- 执行许可签发
CREATE TABLE t_permit_issue (
  permit_uuid TEXT NOT NULL CHECK (length(trim(permit_uuid))>0),
  user_id TEXT NOT NULL CHECK (length(trim(user_id))>0),
  root_version_id TEXT NOT NULL CHECK (length(trim(root_version_id))>0),
  scope_hash TEXT NOT NULL CHECK (length(scope_hash)=64),
  policy_mode TEXT NOT NULL CHECK (policy_mode IN ('offline', 'online_only', 'denied')),
  checked_at TEXT NOT NULL,
  valid_until TEXT,
  execution_uuid TEXT CHECK (length(trim(execution_uuid))>0),
  revoked_at TEXT,
  PRIMARY KEY (permit_uuid),
  UNIQUE (execution_uuid),
  FOREIGN KEY (user_id) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (root_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  CHECK ((policy_mode='offline')=(valid_until IS NOT NULL)),
  CHECK (valid_until IS NULL OR valid_until>checked_at),
  CHECK ((policy_mode='online_only')=(execution_uuid IS NOT NULL)),
  CHECK (revoked_at IS NULL OR revoked_at>=checked_at)
);
CREATE INDEX ix_permit_issue_1 ON t_permit_issue (user_id,root_version_id,checked_at);
-- 短时下载凭证
CREATE TABLE t_download_ticket (
  distribution_id TEXT NOT NULL CHECK (length(trim(distribution_id))>0),
  ticket_uuid TEXT NOT NULL CHECK (length(trim(ticket_uuid))>0),
  issued_at TEXT NOT NULL,
  valid_until TEXT NOT NULL,
  consumed_at TEXT,
  revoked_at TEXT,
  revoke_reason TEXT CHECK (length(trim(revoke_reason))>0),
  PRIMARY KEY (distribution_id),
  UNIQUE (ticket_uuid),
  FOREIGN KEY (distribution_id) REFERENCES t_distribution (id) ON DELETE RESTRICT,
  CHECK (valid_until>issued_at),
  CHECK (consumed_at IS NULL OR (consumed_at>=issued_at AND consumed_at<valid_until)),
  CHECK (revoked_at IS NULL OR revoked_at>=issued_at),
  CHECK ((revoked_at IS NULL)=(revoke_reason IS NULL)),
  CHECK (consumed_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX ix_download_ticket_1 ON t_download_ticket (valid_until);
-- 模型白名单
CREATE TABLE t_model_access (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  base_url TEXT NOT NULL CHECK (length(trim(base_url))>0),
  model_name TEXT NOT NULL CHECK (length(trim(model_name))>0),
  is_enabled INTEGER NOT NULL CHECK (is_enabled IN (0,1)),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by))>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (base_url,model_name),
  FOREIGN KEY (updated_by) REFERENCES t_user (id) ON DELETE RESTRICT
);
-- 安装包准入
CREATE TABLE t_package_approval (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  source_key TEXT NOT NULL CHECK (length(trim(source_key))>0),
  wheel_name TEXT NOT NULL CHECK (length(trim(wheel_name))>0),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64),
  is_enabled INTEGER NOT NULL CHECK (is_enabled IN (0,1)),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by))>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (source_key,sha256),
  FOREIGN KEY (updated_by) REFERENCES t_user (id) ON DELETE RESTRICT
);
CREATE INDEX ix_package_approval_1 ON t_package_approval (sha256);
CREATE UNIQUE INDEX ux_grant_active ON t_dependency_grant(root_version_id,node_path) WHERE revoked_at IS NULL;
COMMIT;
