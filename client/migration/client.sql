PRAGMA foreign_keys=ON;
BEGIN;
-- 资源分类
CREATE TABLE t_category (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  code TEXT NOT NULL CHECK (length(trim(code))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  is_explicit INTEGER NOT NULL DEFAULT 0 CHECK (is_explicit IN (0,1)),
  PRIMARY KEY (id),
  UNIQUE (code)
);
-- 检索标签
CREATE TABLE t_tag (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  PRIMARY KEY (id),
  UNIQUE (name)
);
-- 资源身份
CREATE TABLE t_resource (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  resource_uuid TEXT NOT NULL CHECK (length(trim(resource_uuid))>0),
  resource_type TEXT NOT NULL CHECK (resource_type IN ('step', 'workflow', 'assistant')),
  owner_uuid TEXT NOT NULL CHECK (length(trim(owner_uuid))>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (resource_uuid)
);
CREATE INDEX ix_resource_1 ON t_resource (owner_uuid,resource_type);
-- 资源版本
CREATE TABLE t_resource_version (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  resource_id TEXT NOT NULL CHECK (length(trim(resource_id))>0),
  version_no TEXT NOT NULL CHECK (length(trim(version_no))>0),
  spec_version TEXT NOT NULL CHECK (length(trim(spec_version))>0),
  category_id TEXT NOT NULL CHECK (length(trim(category_id))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  name_en TEXT CHECK (length(trim(name_en))>0),
  description TEXT NOT NULL CHECK (length(trim(description))>0),
  description_en TEXT CHECK (length(trim(description_en))>0),
  input_note TEXT NOT NULL CHECK (length(trim(input_note))>0),
  output_note TEXT NOT NULL CHECK (length(trim(output_note))>0),
  changelog TEXT NOT NULL CHECK (length(trim(changelog))>0),
  content_hash TEXT NOT NULL CHECK (length(content_hash)=64),
  status TEXT NOT NULL CHECK (status IN ('ready', 'deprecated', 'disabled', 'archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (resource_id,version_no),
  FOREIGN KEY (resource_id) REFERENCES t_resource (id) ON DELETE RESTRICT,
  FOREIGN KEY (category_id) REFERENCES t_category (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_version_1 ON t_resource_version (category_id,status);
-- 版本标签
CREATE TABLE t_resource_tag (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  tag_id TEXT NOT NULL CHECK (length(trim(tag_id))>0),
  PRIMARY KEY (version_id,tag_id),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (tag_id) REFERENCES t_tag (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_tag_1 ON t_resource_tag (tag_id);
-- 使用场景
CREATE TABLE t_resource_scenario (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  position INTEGER NOT NULL CHECK (position>0),
  scenario_text TEXT NOT NULL CHECK (length(trim(scenario_text))>0),
  exclusion_note TEXT CHECK (length(trim(exclusion_note))>0),
  PRIMARY KEY (version_id,position),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
-- 参数定义
CREATE TABLE t_resource_parameter (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  direction TEXT NOT NULL CHECK (direction IN ('input', 'output')),
  field_path TEXT NOT NULL CHECK (length(trim(field_path))>0),
  title TEXT NOT NULL CHECK (length(trim(title))>0),
  description TEXT NOT NULL CHECK (length(trim(description))>0),
  data_type TEXT NOT NULL CHECK (data_type IN ('string', 'integer', 'number', 'boolean', 'array', 'object', 'null')),
  business_type TEXT CHECK (length(trim(business_type))>0),
  unit TEXT CHECK (length(trim(unit))>0),
  is_required INTEGER NOT NULL CHECK (is_required IN (0,1)),
  is_nullable INTEGER NOT NULL CHECK (is_nullable IN (0,1)),
  is_sensitive INTEGER NOT NULL CHECK (is_sensitive IN (0,1)),
  default_json TEXT,
  rules_json TEXT,
  ui_json TEXT,
  position INTEGER NOT NULL CHECK (position>=0),
  PRIMARY KEY (id),
  UNIQUE (version_id,direction,field_path),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  CHECK (substr(field_path,1,1)='/'),
  CHECK (is_sensitive=0 OR default_json IS NULL)
);
-- 参数来源
CREATE TABLE t_parameter_source (
  parameter_id TEXT NOT NULL CHECK (length(trim(parameter_id))>0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('constant', 'upstream', 'parent_input', 'context', 'user_input', 'credential', 'default')),
  PRIMARY KEY (parameter_id,source_kind),
  FOREIGN KEY (parameter_id) REFERENCES t_resource_parameter (id) ON DELETE RESTRICT
);
-- 步骤运行配置
CREATE TABLE t_step_version (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  python_spec TEXT NOT NULL CHECK (length(trim(python_spec))>0),
  timeout_seconds INTEGER NOT NULL CHECK (timeout_seconds>0),
  max_retries INTEGER NOT NULL CHECK (max_retries>=0),
  retry_interval_seconds INTEGER NOT NULL CHECK (retry_interval_seconds>=0),
  is_idempotent INTEGER NOT NULL CHECK (is_idempotent IN (0,1)),
  is_confirmation_required INTEGER NOT NULL CHECK (is_confirmation_required IN (0,1)),
  PRIMARY KEY (version_id),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  CHECK (is_idempotent=1 OR max_retries=0)
);
-- 脚本索引
CREATE TABLE t_script_file (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  storage_key TEXT NOT NULL CHECK (length(trim(storage_key))>0),
  sha256 TEXT NOT NULL CHECK (length(sha256)=64),
  size_bytes INTEGER NOT NULL CHECK (size_bytes>=0),
  PRIMARY KEY (version_id),
  UNIQUE (storage_key),
  FOREIGN KEY (version_id) REFERENCES t_step_version (version_id) ON DELETE RESTRICT
);
-- 依赖声明
CREATE TABLE t_step_dependency (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  package_name TEXT NOT NULL CHECK (length(trim(package_name))>0),
  package_version TEXT NOT NULL CHECK (length(trim(package_version))>0),
  PRIMARY KEY (version_id,package_name),
  FOREIGN KEY (version_id) REFERENCES t_step_version (version_id) ON DELETE RESTRICT
);
-- 支持系统
CREATE TABLE t_step_platform (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  platform TEXT NOT NULL CHECK (platform IN ('windows', 'macos')),
  PRIMARY KEY (version_id,platform),
  FOREIGN KEY (version_id) REFERENCES t_step_version (version_id) ON DELETE RESTRICT
);
-- 本机操作能力
CREATE TABLE t_step_capability (
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  capability TEXT NOT NULL CHECK (capability IN ('file_read', 'file_write', 'file_delete', 'network', 'clipboard', 'desktop_control', 'subprocess', 'database')),
  PRIMARY KEY (version_id,capability),
  FOREIGN KEY (version_id) REFERENCES t_step_version (version_id) ON DELETE RESTRICT
);
-- 流程节点
CREATE TABLE t_workflow_node (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  node_id TEXT NOT NULL CHECK (length(trim(node_id))>0),
  child_id TEXT NOT NULL CHECK (length(trim(child_id))>0),
  position INTEGER NOT NULL CHECK (position>0),
  label TEXT CHECK (length(trim(label))>0),
  canvas_x REAL NOT NULL,
  canvas_y REAL NOT NULL,
  is_confirmation_required INTEGER NOT NULL CHECK (is_confirmation_required IN (0,1)),
  PRIMARY KEY (parent_id,node_id),
  UNIQUE (parent_id,position),
  FOREIGN KEY (parent_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (child_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_workflow_node_1 ON t_workflow_node (child_id,parent_id);
-- 流程连线
CREATE TABLE t_workflow_edge (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  from_node TEXT NOT NULL CHECK (length(trim(from_node))>0),
  to_node TEXT NOT NULL CHECK (length(trim(to_node))>0),
  PRIMARY KEY (parent_id,from_node,to_node),
  FOREIGN KEY (parent_id,from_node) REFERENCES t_workflow_node (parent_id,node_id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,to_node) REFERENCES t_workflow_node (parent_id,node_id) ON DELETE RESTRICT,
  CHECK (from_node<>to_node)
);
CREATE INDEX ix_workflow_edge_1 ON t_workflow_edge (parent_id,to_node);
-- 流程参数映射
CREATE TABLE t_workflow_mapping (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  target_scope TEXT NOT NULL CHECK (length(trim(target_scope))>0),
  target_node TEXT CHECK (length(trim(target_node))>0),
  target_param TEXT NOT NULL CHECK (length(trim(target_param))>0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('constant', 'upstream', 'parent_input', 'context', 'user_input', 'credential', 'default')),
  source_node TEXT CHECK (length(trim(source_node))>0),
  source_param TEXT CHECK (length(trim(source_param))>0),
  constant_json TEXT,
  reference_key TEXT CHECK (length(trim(reference_key))>0),
  PRIMARY KEY (parent_id,target_scope,target_param),
  FOREIGN KEY (parent_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (target_param) REFERENCES t_resource_parameter (id) ON DELETE RESTRICT,
  FOREIGN KEY (source_param) REFERENCES t_resource_parameter (id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,target_node) REFERENCES t_workflow_node (parent_id,node_id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,source_node) REFERENCES t_workflow_node (parent_id,node_id) ON DELETE RESTRICT,
  CHECK ((target_node IS NULL AND target_scope='@output') OR (target_node IS NOT NULL AND target_scope=target_node AND target_scope<>'@output')),
  CHECK ((source_kind='upstream')=(source_node IS NOT NULL)),
  CHECK ((source_kind IN ('upstream','parent_input'))=(source_param IS NOT NULL)),
  CHECK ((source_kind='constant')=(constant_json IS NOT NULL)),
  CHECK ((source_kind IN ('context','credential'))=(reference_key IS NOT NULL))
);
CREATE INDEX ix_workflow_mapping_1 ON t_workflow_mapping (parent_id,source_node);
-- 助手节点
CREATE TABLE t_assistant_node (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  node_id TEXT NOT NULL CHECK (length(trim(node_id))>0),
  child_id TEXT NOT NULL CHECK (length(trim(child_id))>0),
  position INTEGER NOT NULL CHECK (position>0),
  label TEXT CHECK (length(trim(label))>0),
  canvas_x REAL NOT NULL,
  canvas_y REAL NOT NULL,
  is_confirmation_required INTEGER NOT NULL CHECK (is_confirmation_required IN (0,1)),
  join_policy TEXT NOT NULL CHECK (join_policy IN ('all_success', 'all_done')),
  failure_policy TEXT NOT NULL CHECK (failure_policy IN ('stop', 'continue')),
  PRIMARY KEY (parent_id,node_id),
  UNIQUE (parent_id,position),
  FOREIGN KEY (parent_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (child_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_assistant_node_1 ON t_assistant_node (child_id,parent_id);
-- 助手连线
CREATE TABLE t_assistant_edge (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  from_node TEXT NOT NULL CHECK (length(trim(from_node))>0),
  to_node TEXT NOT NULL CHECK (length(trim(to_node))>0),
  PRIMARY KEY (parent_id,from_node,to_node),
  FOREIGN KEY (parent_id,from_node) REFERENCES t_assistant_node (parent_id,node_id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,to_node) REFERENCES t_assistant_node (parent_id,node_id) ON DELETE RESTRICT,
  CHECK (from_node<>to_node)
);
CREATE INDEX ix_assistant_edge_1 ON t_assistant_edge (parent_id,to_node);
-- 助手参数映射
CREATE TABLE t_assistant_mapping (
  parent_id TEXT NOT NULL CHECK (length(trim(parent_id))>0),
  target_scope TEXT NOT NULL CHECK (length(trim(target_scope))>0),
  target_node TEXT CHECK (length(trim(target_node))>0),
  target_param TEXT NOT NULL CHECK (length(trim(target_param))>0),
  source_kind TEXT NOT NULL CHECK (source_kind IN ('constant', 'upstream', 'parent_input', 'context', 'user_input', 'credential', 'default')),
  source_node TEXT CHECK (length(trim(source_node))>0),
  source_param TEXT CHECK (length(trim(source_param))>0),
  constant_json TEXT,
  reference_key TEXT CHECK (length(trim(reference_key))>0),
  PRIMARY KEY (parent_id,target_scope,target_param),
  FOREIGN KEY (parent_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (target_param) REFERENCES t_resource_parameter (id) ON DELETE RESTRICT,
  FOREIGN KEY (source_param) REFERENCES t_resource_parameter (id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,target_node) REFERENCES t_assistant_node (parent_id,node_id) ON DELETE RESTRICT,
  FOREIGN KEY (parent_id,source_node) REFERENCES t_assistant_node (parent_id,node_id) ON DELETE RESTRICT,
  CHECK ((target_node IS NULL AND target_scope='@output') OR (target_node IS NOT NULL AND target_scope=target_node AND target_scope<>'@output')),
  CHECK ((source_kind='upstream')=(source_node IS NOT NULL)),
  CHECK ((source_kind IN ('upstream','parent_input'))=(source_param IS NOT NULL)),
  CHECK ((source_kind='constant')=(constant_json IS NOT NULL)),
  CHECK ((source_kind IN ('context','credential'))=(reference_key IS NOT NULL))
);
CREATE INDEX ix_assistant_mapping_1 ON t_assistant_mapping (parent_id,source_node);
-- 本地草稿
CREATE TABLE t_resource_draft (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  resource_id TEXT NOT NULL CHECK (length(trim(resource_id))>0),
  base_version_id TEXT CHECK (length(trim(base_version_id))>0),
  title TEXT NOT NULL CHECK (length(trim(title))>0),
  workspace_path TEXT NOT NULL CHECK (length(trim(workspace_path))>0),
  revision_no INTEGER NOT NULL CHECK (revision_no>=0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (workspace_path),
  FOREIGN KEY (resource_id) REFERENCES t_resource (id) ON DELETE RESTRICT,
  FOREIGN KEY (base_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_draft_1 ON t_resource_draft (resource_id,updated_at);
-- 共享端连接
CREATE TABLE t_server_profile (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  base_url TEXT NOT NULL CHECK (length(trim(base_url))>0),
  account_uuid TEXT NOT NULL CHECK (length(trim(account_uuid))>0),
  credential_ref TEXT CHECK (length(trim(credential_ref))>0),
  PRIMARY KEY (id),
  UNIQUE (base_url,account_uuid)
);
-- 传输尝试
CREATE TABLE t_resource_transfer (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  profile_id TEXT NOT NULL CHECK (length(trim(profile_id))>0),
  batch_uuid TEXT NOT NULL CHECK (length(trim(batch_uuid))>0),
  resource_uuid TEXT NOT NULL CHECK (length(trim(resource_uuid))>0),
  version_no TEXT NOT NULL CHECK (length(trim(version_no))>0),
  local_version_id TEXT CHECK (length(trim(local_version_id))>0),
  direction TEXT NOT NULL CHECK (direction IN ('upload', 'download')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'success', 'failed', 'conflict')),
  remote_hash TEXT CHECK (length(remote_hash)=64),
  error_code TEXT CHECK (length(trim(error_code))>0),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  PRIMARY KEY (id),
  UNIQUE (profile_id,batch_uuid,resource_uuid,version_no),
  FOREIGN KEY (profile_id) REFERENCES t_server_profile (id) ON DELETE RESTRICT,
  FOREIGN KEY (local_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_transfer_1 ON t_resource_transfer (profile_id,resource_uuid,version_no,started_at);
-- 远端状态快照
CREATE TABLE t_remote_state (
  profile_id TEXT NOT NULL CHECK (length(trim(profile_id))>0),
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  remote_status TEXT NOT NULL CHECK (remote_status IN ('ready', 'deprecated', 'disabled', 'archived', 'missing', 'unknown')),
  can_execute INTEGER NOT NULL CHECK (can_execute IN (0,1)),
  checked_at TEXT NOT NULL,
  PRIMARY KEY (profile_id,version_id),
  FOREIGN KEY (profile_id) REFERENCES t_server_profile (id) ON DELETE RESTRICT,
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
-- 本地模型配置
CREATE TABLE t_model_profile (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  base_url TEXT NOT NULL CHECK (length(trim(base_url))>0),
  model_name TEXT NOT NULL CHECK (length(trim(model_name))>0),
  credential_ref TEXT CHECK (length(trim(credential_ref))>0),
  PRIMARY KEY (id),
  UNIQUE (name)
);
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
  publisher_name TEXT,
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
