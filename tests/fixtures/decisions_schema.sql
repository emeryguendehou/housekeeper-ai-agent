-- Généré par make_decision_fixtures.py (decisions_admin migrate). Ne pas éditer.
CREATE TABLE IF NOT EXISTS hk_decisions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_key TEXT NOT NULL UNIQUE CHECK(decision_key GLOB 'dec:*'),
  kind TEXT NOT NULL CHECK(kind IN ('rule','exception','commitment')),
  subject TEXT NOT NULL CHECK(subject GLOB '[a-z]*' AND subject NOT GLOB '*[^a-z_]*'),
  members_json TEXT NOT NULL,
  weekday INTEGER CHECK(weekday IS NULL OR weekday BETWEEN 0 AND 6),
  summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 300),
  valid_from TEXT NOT NULL CHECK(valid_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  valid_to TEXT CHECK(valid_to IS NULL OR
    (valid_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND valid_to >= valid_from)),
  visibility TEXT NOT NULL CHECK(visibility IN ('private','household')),
  owner_member_id INTEGER NOT NULL REFERENCES members(id),
  status TEXT NOT NULL CHECK(status IN ('proposed','active','rejected','withdrawn','revoked')),
  approval_mode TEXT NOT NULL CHECK(approval_mode IN ('none','others','admin','affected')),
  required_json TEXT NOT NULL,
  expires_at TEXT,
  revokes_id INTEGER REFERENCES hk_decisions(id),
  source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  ended_at TEXT,
  ended_by_member_id INTEGER REFERENCES members(id),
  CHECK(kind != 'rule' OR visibility = 'household'),
  CHECK(kind = 'rule' OR approval_mode = 'none'),
  CHECK(kind != 'exception' OR valid_to IS NOT NULL),
  CHECK(kind = 'rule' OR revokes_id IS NULL),
  CHECK(status != 'proposed' OR expires_at IS NOT NULL),
  CHECK((source = 'admin') = (operation_key IS NOT NULL)));

CREATE TABLE IF NOT EXISTS hk_decision_votes (
  decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
  member_id INTEGER NOT NULL REFERENCES members(id),
  vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
  source TEXT NOT NULL CHECK(source IN ('private','group')),
  source_ref TEXT,
  voted_at TEXT NOT NULL,
  PRIMARY KEY (decision_id, member_id));

CREATE TABLE IF NOT EXISTS hk_decision_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
  event TEXT NOT NULL CHECK(event IN
    ('created','accepted','refused','activated','rejected','withdrawn','revoked','restored')),
  actor_member_id INTEGER REFERENCES members(id),
  source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
  source_ref TEXT,
  operation_key TEXT REFERENCES ob_admin_ops(operation_key),
  happened_at TEXT NOT NULL);

CREATE INDEX IF NOT EXISTS hk_decisions_scope
  ON hk_decisions(visibility, status, subject, valid_from);

CREATE INDEX IF NOT EXISTS hk_decisions_owner
  ON hk_decisions(owner_member_id, id);

CREATE INDEX IF NOT EXISTS hk_decision_log_decision
  ON hk_decision_log(decision_id, id);
