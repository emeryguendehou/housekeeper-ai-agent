-- Généré par make_agreements_fixtures.py (agreements_admin migrate). Ne pas éditer.
CREATE TABLE IF NOT EXISTS hk_agreements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agreement_key TEXT NOT NULL UNIQUE CHECK(agreement_key GLOB 'agr:*'),
  kind TEXT NOT NULL CHECK(kind IN ('shutters_replace','shutters_swap','cleaning_swap',
                                    'cleaning_replacement','cleaning_contest','revert')),
  proposer_member_id INTEGER NOT NULL REFERENCES members(id),
  payload_json TEXT NOT NULL,
  targets_json TEXT NOT NULL,
  required_json TEXT NOT NULL,
  approval_mode TEXT NOT NULL CHECK(approval_mode IN ('counterparty','others','admin','responsible','witness')),
  status TEXT NOT NULL CHECK(status IN ('pending','applied','rejected','withdrawn','failed','reverted')),
  expires_at TEXT NOT NULL,
  reverts_id INTEGER REFERENCES hk_agreements(id),
  applied_ref TEXT,
  failure_reason TEXT CHECK(failure_reason IS NULL OR failure_reason GLOB '[a-z]*'),
  source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  CHECK((kind = 'revert') = (reverts_id IS NOT NULL)),
  CHECK((source = 'admin') = (operation_key IS NOT NULL)));

CREATE TABLE IF NOT EXISTS hk_agreement_votes (
  agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
  member_id INTEGER NOT NULL REFERENCES members(id),
  vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
  source TEXT NOT NULL CHECK(source IN ('private','group')),
  source_ref TEXT,
  voted_at TEXT NOT NULL,
  PRIMARY KEY (agreement_id, member_id));

CREATE TABLE IF NOT EXISTS hk_agreement_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
  event TEXT NOT NULL CHECK(event IN
    ('created','accepted','refused','applied','rejected','withdrawn','failed','reverted','restored')),
  actor_member_id INTEGER REFERENCES members(id),
  source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  happened_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS hk_task_reassignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL REFERENCES tm_tasks(id),
  from_member TEXT NOT NULL,
  to_member TEXT NOT NULL,
  agreement_id INTEGER REFERENCES hk_agreements(id),
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  created_at TEXT NOT NULL,
  reverted_at TEXT,
  CHECK(from_member != to_member),
  CHECK((agreement_id IS NULL) != (operation_key IS NULL)));

CREATE TABLE IF NOT EXISTS hk_task_replacements (
  task_id TEXT NOT NULL REFERENCES tm_tasks(id),
  generation INTEGER NOT NULL,
  performer TEXT NOT NULL,
  responsible TEXT NOT NULL,
  agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
  event_key TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, generation),
  CHECK(performer != responsible));

CREATE TABLE IF NOT EXISTS hk_cycle_swaps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  agreement_id INTEGER UNIQUE REFERENCES hk_agreements(id),
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  origin_sunday TEXT NOT NULL CHECK(origin_sunday GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  applies_until TEXT NOT NULL CHECK(applies_until >= origin_sunday),
  size TEXT NOT NULL CHECK(size IN ('heavy','light')),
  member_a TEXT NOT NULL,
  member_b TEXT NOT NULL CHECK(member_a < member_b),
  created_at TEXT NOT NULL,
  reverted_at TEXT,
  CHECK((agreement_id IS NULL) != (operation_key IS NULL)));

CREATE INDEX IF NOT EXISTS hk_agreements_status
  ON hk_agreements(status, kind, id);

CREATE INDEX IF NOT EXISTS hk_agreement_log_agreement
  ON hk_agreement_log(agreement_id, id);

CREATE INDEX IF NOT EXISTS hk_task_reassignments_task
  ON hk_task_reassignments(task_id, id);

CREATE INDEX IF NOT EXISTS hk_cycle_swaps_origin
  ON hk_cycle_swaps(origin_sunday, id);
