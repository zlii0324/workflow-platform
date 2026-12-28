PRAGMA foreign_keys=ON;
BEGIN;
-- 部门
CREATE TABLE t_department (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  code TEXT NOT NULL CHECK (length(trim(code))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  parent_id TEXT CHECK (length(trim(parent_id))>0),
  is_active INTEGER NOT NULL CHECK (is_active IN (0,1)),
  PRIMARY KEY (id),
  UNIQUE (code),
  FOREIGN KEY (parent_id) REFERENCES t_department (id) ON DELETE RESTRICT
);
CREATE INDEX ix_department_1 ON t_department (parent_id);
-- 用户
CREATE TABLE t_user (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  user_uuid TEXT NOT NULL CHECK (length(trim(user_uuid))>0),
  login_name TEXT NOT NULL CHECK (length(trim(login_name))>0),
  employee_no TEXT CHECK (length(trim(employee_no))>0),
  display_name TEXT NOT NULL CHECK (length(trim(display_name))>0),
  email TEXT CHECK (length(trim(email))>0),
  department_id TEXT CHECK (length(trim(department_id))>0),
  password_hash TEXT NOT NULL CHECK (length(trim(password_hash))>0),
  is_active INTEGER NOT NULL CHECK (is_active IN (0,1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT CHECK (deleted_at IS NULL OR is_active=0),
  PRIMARY KEY (id),
  UNIQUE (user_uuid),
  UNIQUE (login_name),
  UNIQUE (employee_no),
  FOREIGN KEY (department_id) REFERENCES t_department (id) ON DELETE RESTRICT
);
CREATE INDEX ix_user_1 ON t_user (department_id,is_active);
-- 角色
CREATE TABLE t_role (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  code TEXT NOT NULL CHECK (length(trim(code))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  description TEXT NOT NULL CHECK (length(trim(description))>0),
  PRIMARY KEY (id),
  UNIQUE (code)
);
-- 权限动作
CREATE TABLE t_permission (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  code TEXT NOT NULL CHECK (length(trim(code))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  description TEXT NOT NULL CHECK (length(trim(description))>0),
  PRIMARY KEY (id),
  UNIQUE (code)
);
-- 用户角色
CREATE TABLE t_user_role (
  user_id TEXT NOT NULL CHECK (length(trim(user_id))>0),
  role_id TEXT NOT NULL CHECK (length(trim(role_id))>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (user_id,role_id),
  FOREIGN KEY (user_id) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (role_id) REFERENCES t_role (id) ON DELETE RESTRICT
);
CREATE INDEX ix_user_role_1 ON t_user_role (role_id);
-- 角色权限
CREATE TABLE t_role_permission (
  role_id TEXT NOT NULL CHECK (length(trim(role_id))>0),
  permission_id TEXT NOT NULL CHECK (length(trim(permission_id))>0),
  PRIMARY KEY (role_id,permission_id),
  FOREIGN KEY (role_id) REFERENCES t_role (id) ON DELETE RESTRICT,
  FOREIGN KEY (permission_id) REFERENCES t_permission (id) ON DELETE RESTRICT
);
-- 资源分类
CREATE TABLE t_category (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  code TEXT NOT NULL CHECK (length(trim(code))>0),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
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
  owner_id TEXT NOT NULL CHECK (length(trim(owner_id))>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (id),
  UNIQUE (resource_uuid),
  FOREIGN KEY (owner_id) REFERENCES t_user (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_1 ON t_resource (owner_id,resource_type);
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
  uploaded_at TEXT NOT NULL,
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
-- 资源授权
CREATE TABLE t_resource_permission (
  resource_id TEXT NOT NULL CHECK (length(trim(resource_id))>0),
  user_id TEXT NOT NULL CHECK (length(trim(user_id))>0),
  permission_id TEXT NOT NULL CHECK (length(trim(permission_id))>0),
  granted_by TEXT NOT NULL CHECK (length(trim(granted_by))>0),
  granted_at TEXT NOT NULL,
  PRIMARY KEY (resource_id,user_id,permission_id),
  FOREIGN KEY (resource_id) REFERENCES t_resource (id) ON DELETE RESTRICT,
  FOREIGN KEY (user_id) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (permission_id) REFERENCES t_permission (id) ON DELETE RESTRICT,
  FOREIGN KEY (granted_by) REFERENCES t_user (id) ON DELETE RESTRICT
);
CREATE INDEX ix_resource_permission_1 ON t_resource_permission (user_id,permission_id,resource_id);
-- 版本审核
CREATE TABLE t_review (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  round_no INTEGER NOT NULL CHECK (round_no>0),
  submitted_by TEXT NOT NULL CHECK (length(trim(submitted_by))>0),
  reviewer_id TEXT CHECK (length(trim(reviewer_id))>0),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  opinion TEXT CHECK (length(trim(opinion))>0),
  created_at TEXT NOT NULL,
  reviewed_at TEXT,
  reviewed_hash TEXT CHECK (length(reviewed_hash)=64),
  PRIMARY KEY (id),
  UNIQUE (version_id,round_no),
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  FOREIGN KEY (submitted_by) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (reviewer_id) REFERENCES t_user (id) ON DELETE RESTRICT,
  CHECK ((status='pending')=(reviewed_at IS NULL)),
  CHECK (status='pending' OR reviewer_id IS NOT NULL)
);
CREATE INDEX ix_review_1 ON t_review (status,created_at);
-- 分发请求
CREATE TABLE t_distribution (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  request_uuid TEXT NOT NULL CHECK (length(trim(request_uuid))>0),
  user_id TEXT NOT NULL CHECK (length(trim(user_id))>0),
  root_version_id TEXT NOT NULL CHECK (length(trim(root_version_id))>0),
  status TEXT NOT NULL CHECK (status IN ('queued', 'building', 'ready', 'failed', 'expired')),
  authorized_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  package_key TEXT CHECK (length(trim(package_key))>0),
  package_hash TEXT CHECK (length(package_hash)=64),
  PRIMARY KEY (id),
  UNIQUE (request_uuid),
  FOREIGN KEY (user_id) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (root_version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT,
  CHECK (expires_at>authorized_at)
);
CREATE INDEX ix_distribution_1 ON t_distribution (status,expires_at);
-- 授权版本清单
CREATE TABLE t_distribution_item (
  distribution_id TEXT NOT NULL CHECK (length(trim(distribution_id))>0),
  version_id TEXT NOT NULL CHECK (length(trim(version_id))>0),
  content_hash TEXT NOT NULL CHECK (length(content_hash)=64),
  PRIMARY KEY (distribution_id,version_id),
  FOREIGN KEY (distribution_id) REFERENCES t_distribution (id) ON DELETE RESTRICT,
  FOREIGN KEY (version_id) REFERENCES t_resource_version (id) ON DELETE RESTRICT
);
CREATE INDEX ix_distribution_item_1 ON t_distribution_item (version_id);
-- 审计事件
CREATE TABLE t_audit_log (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  actor_id TEXT CHECK (length(trim(actor_id))>0),
  action_code TEXT NOT NULL CHECK (length(trim(action_code))>0),
  target_type TEXT NOT NULL CHECK (length(trim(target_type))>0),
  target_key TEXT CHECK (length(trim(target_key))>0),
  request_uuid TEXT CHECK (length(trim(request_uuid))>0),
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure')),
  reason_code TEXT CHECK (length(trim(reason_code))>0),
  occurred_at TEXT NOT NULL,
  PRIMARY KEY (id),
  FOREIGN KEY (actor_id) REFERENCES t_user (id) ON DELETE RESTRICT
);
CREATE INDEX ix_audit_log_1 ON t_audit_log (actor_id,occurred_at);
CREATE INDEX ix_audit_log_2 ON t_audit_log (target_type,target_key,occurred_at);
-- 提示词模板
CREATE TABLE t_prompt (
  id TEXT NOT NULL CHECK (length(trim(id))>0),
  purpose TEXT NOT NULL CHECK (length(trim(purpose))>0),
  locale TEXT NOT NULL CHECK (locale IN ('zh-CN', 'en-US')),
  name TEXT NOT NULL CHECK (length(trim(name))>0),
  PRIMARY KEY (id),
  UNIQUE (purpose,locale)
);
-- 提示词修订
CREATE TABLE t_prompt_version (
  prompt_id TEXT NOT NULL CHECK (length(trim(prompt_id))>0),
  version_no INTEGER NOT NULL CHECK (version_no>0),
  body TEXT NOT NULL CHECK (length(trim(body))>0),
  author_id TEXT NOT NULL CHECK (length(trim(author_id))>0),
  created_at TEXT NOT NULL,
  PRIMARY KEY (prompt_id,version_no),
  FOREIGN KEY (prompt_id) REFERENCES t_prompt (id) ON DELETE RESTRICT,
  FOREIGN KEY (author_id) REFERENCES t_user (id) ON DELETE RESTRICT
);
-- 当前提示词
CREATE TABLE t_prompt_selection (
  prompt_id TEXT NOT NULL CHECK (length(trim(prompt_id))>0),
  version_no INTEGER NOT NULL CHECK (version_no>0),
  selected_by TEXT NOT NULL CHECK (length(trim(selected_by))>0),
  selected_at TEXT NOT NULL,
  PRIMARY KEY (prompt_id),
  FOREIGN KEY (prompt_id) REFERENCES t_prompt (id) ON DELETE RESTRICT,
  FOREIGN KEY (selected_by) REFERENCES t_user (id) ON DELETE RESTRICT,
  FOREIGN KEY (prompt_id,version_no) REFERENCES t_prompt_version (prompt_id,version_no) ON DELETE RESTRICT
);
-- 平台策略
CREATE TABLE t_system_config (
  config_key TEXT NOT NULL CHECK (length(trim(config_key))>0),
  value_type TEXT NOT NULL CHECK (value_type IN ('string', 'integer', 'boolean')),
  config_value TEXT NOT NULL CHECK (length(trim(config_value))>0),
  updated_by TEXT NOT NULL CHECK (length(trim(updated_by))>0),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (config_key),
  FOREIGN KEY (updated_by) REFERENCES t_user (id) ON DELETE RESTRICT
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
