-- Généré par make_obligations_schema.py (obligations_admin migrate). Ne pas éditer.
CREATE TABLE IF NOT EXISTS ob_admin_ops (
  operation_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
  payload_json TEXT NOT NULL,
  reason TEXT NOT NULL CHECK(reason != ''),
  token TEXT NOT NULL, applied_at TEXT NOT NULL,
  reverted_by TEXT REFERENCES ob_admin_ops(operation_key));

CREATE TABLE IF NOT EXISTS ob_admin_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
  table_name TEXT NOT NULL, row_key TEXT NOT NULL,
  before_json TEXT, after_json TEXT, happened_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS ob_switches (
  name TEXT PRIMARY KEY CHECK(name GLOB '[a-z]*' AND name NOT GLOB '*[^a-z_.]*'),
  enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
  operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
  updated_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS ob_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_key TEXT NOT NULL UNIQUE,
  obligation TEXT NOT NULL CHECK(obligation GLOB '[a-z]*' AND obligation NOT GLOB '*[^a-z_]*'),
  action TEXT NOT NULL CHECK(action IN ('done','need')),
  day TEXT NOT NULL CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  performed_by TEXT,
  declared_by TEXT NOT NULL,
  holder_before TEXT,
  source TEXT NOT NULL CHECK(source IN ('seed','private','group','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  created_at TEXT NOT NULL,
  CHECK((action = 'done') = (performed_by IS NOT NULL)),
  CHECK((source IN ('seed','admin')) = (operation_key IS NOT NULL)));

CREATE TABLE IF NOT EXISTS ob_event_voids (
  event_id INTEGER PRIMARY KEY REFERENCES ob_events(id),
  voided_by TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('declarant','performer','admin')),
  source_ref TEXT, operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  voided_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS ob_calendar_overrides (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obligation TEXT NOT NULL, day TEXT NOT NULL, member TEXT NOT NULL,
  origin TEXT NOT NULL CHECK(origin IN ('admin','agreement')),
  agreement_id INTEGER, operation_key TEXT,
  created_at TEXT NOT NULL, revoked_at TEXT);

CREATE TABLE IF NOT EXISTS ob_baselines (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  obligation TEXT NOT NULL,
  after_event_id INTEGER NOT NULL,
  operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
  created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS hk_reactions (
  reaction_key TEXT PRIMARY KEY
    CHECK(reaction_key GLOB 'react:*' OR reaction_key GLOB 'unreact:*'),
  chat_kind TEXT NOT NULL CHECK(chat_kind IN ('private','group')),
  target_key_json TEXT NOT NULL,
  emoji TEXT NOT NULL CHECK(emoji IN ('✅','')),
  status TEXT NOT NULL
    CHECK(status IN ('reserved','sent','ambiguous','skipped')),
  status_reason TEXT,
  covers_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((reaction_key GLOB 'react:*') = (emoji = '✅')));

CREATE TABLE IF NOT EXISTS hk_completion_reversals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tm_tasks(id),
  generation INTEGER NOT NULL CHECK(generation >= 0),
  original_event_key TEXT NOT NULL,
  before_json TEXT NOT NULL,
  attestation_json TEXT,
  reversed_by TEXT NOT NULL,
  role TEXT NOT NULL
    CHECK(role IN ('declarant','witness','responsible','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  reversed_at TEXT NOT NULL,
  UNIQUE(task_id, generation),
  CHECK((role = 'admin') = (operation_key IS NOT NULL)));

CREATE TABLE IF NOT EXISTS hk_group_gate_stats (
  day TEXT NOT NULL
    CHECK(day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  mode TEXT NOT NULL CHECK(mode IN ('shadow','live')),
  outcome TEXT NOT NULL
    CHECK(outcome GLOB '[a-z]*' AND outcome NOT GLOB '*[^a-z_]*'
          AND length(outcome) <= 40),
  reason TEXT NOT NULL
    CHECK(reason GLOB '[a-z]*' AND reason NOT GLOB '*[^a-z0-9_]*'
          AND length(reason) <= 40),
  count INTEGER NOT NULL CHECK(count >= 1),
  PRIMARY KEY (day, mode, outcome, reason));

CREATE TABLE IF NOT EXISTS ob_delivery (
  delivery_key TEXT PRIMARY KEY CHECK(delivery_key LIKE 'ob:%'),
  obligation TEXT NOT NULL CHECK(obligation GLOB '[a-z]*' AND obligation NOT GLOB '*[^a-z_]*'),
  kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
  audience TEXT NOT NULL CHECK(audience IN ('group','member')),
  member_id INTEGER REFERENCES members(id),
  delivery_day TEXT NOT NULL,
  not_before TEXT NOT NULL DEFAULT '10:00' CHECK(not_before >= '10:00' AND not_before < '21:00'),
  state_ref TEXT NOT NULL,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 1500 AND instr(body, ':') = 0),
  preference_scope TEXT,
  priority INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL CHECK(created_by IN ('scheduler','agent','admin')),
  status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN
    ('planned','reserved','sent','ambiguous','skipped','expired')),
  status_reason TEXT, message_id TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL, reserved_at TEXT, sent_at TEXT,
  CHECK((audience = 'group' AND member_id IS NULL) OR (audience = 'member' AND member_id IS NOT NULL)));

CREATE TABLE IF NOT EXISTS ob_delivery_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_key TEXT NOT NULL REFERENCES ob_delivery(delivery_key),
  event TEXT NOT NULL CHECK(event GLOB '[a-z]*' AND event NOT GLOB '*[^a-z_]*'),
  reason TEXT, happened_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS ob_sender_lease (
  id INTEGER PRIMARY KEY CHECK(id = 1), instance_id TEXT NOT NULL, expires_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS hk_conversation_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL CHECK(scope IN ('private','group')),
  conversation_member_id INTEGER REFERENCES members(id),
  author_member_id INTEGER REFERENCES members(id),
  msg_ref TEXT UNIQUE,
  text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4000),
  norm_text TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK((scope = 'private') = (conversation_member_id IS NOT NULL)));

CREATE INDEX IF NOT EXISTS ob_events_lookup
  ON ob_events(obligation, action, id);

CREATE UNIQUE INDEX IF NOT EXISTS ob_cal_override_active
  ON ob_calendar_overrides(obligation, day) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS hk_conv_private
  ON hk_conversation_log(scope, conversation_member_id, created_at);

CREATE INDEX IF NOT EXISTS hk_conv_time
  ON hk_conversation_log(scope, created_at);
