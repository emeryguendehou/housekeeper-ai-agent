-- Généré par make_prod_fixtures.py (comms_admin migrate). Ne pas éditer.
CREATE TABLE members (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    whatsapp_id TEXT UNIQUE,
    active INTEGER NOT NULL DEFAULT 1
        CHECK(active IN (0, 1))
);

CREATE TABLE tm_tasks (
    id TEXT PRIMARY KEY,
    task_code TEXT NOT NULL,
    assigned_to TEXT,
    due_at TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
       CHECK(status IN ('pending','in_progress','completed','cancelled')),
    cleaning INTEGER NOT NULL CHECK(cleaning IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    completed_at TEXT,
    completed_by TEXT,
    CHECK(task_code != ''),
    CHECK (status != 'completed' OR (completed_at IS NOT NULL AND completed_by IS NOT NULL))
);

CREATE TABLE hk_reminder_preferences (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_jid TEXT NOT NULL,
    mode TEXT NOT NULL,
    scope TEXT NOT NULL,
    start_date TEXT,
    end_date TEXT,
    weekday INTEGER,
    reason TEXT,
    source_message_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    revoked_at TEXT
);

CREATE TABLE hk_settings (
            name TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

CREATE TABLE hk_member_identity (
            member_id INTEGER PRIMARY KEY
                REFERENCES members(id),
            lid_jid TEXT UNIQUE,
            status TEXT NOT NULL CHECK(status IN (
                'configured', 'verified', 'revoked'
            )),
            verified_at TEXT,
            intro_sent_at TEXT,
            private_delivery_enabled INTEGER NOT NULL DEFAULT 0
                CHECK(private_delivery_enabled IN (0, 1)),
            updated_at TEXT NOT NULL
        );

CREATE TABLE nm_delivery (
            delivery_key TEXT PRIMARY KEY
                CHECK(delivery_key LIKE 'prod:%'),
            kind TEXT NOT NULL CHECK(kind IN (
                'introduction', 'cleaning_announcement',
                'cleaning_assignment', 'cleaning_reminder',
                'attestation_notice', 'verification_followup'
            )),
            audience TEXT NOT NULL
                CHECK(audience IN ('group', 'member')),
            member_id INTEGER REFERENCES members(id),
            cycle_sunday TEXT,
            delivery_day TEXT NOT NULL,
            task_ids TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            body TEXT NOT NULL
                CHECK(length(body) BETWEEN 1 AND 1500),
            preference_applies INTEGER NOT NULL
                CHECK(preference_applies IN (0, 1)),
            priority INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN (
                'planned', 'reserved', 'sent',
                'ambiguous', 'skipped', 'expired'
            )),
            status_reason TEXT,
            message_id TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            reserved_at TEXT,
            sent_at TEXT,
            CHECK(
                (kind = 'cleaning_announcement'
                    AND audience = 'group' AND member_id IS NULL)
                OR (kind != 'cleaning_announcement'
                    AND audience = 'member' AND member_id IS NOT NULL)
            ),
            CHECK(preference_applies = (kind = 'cleaning_reminder'))
        );

CREATE TABLE nm_delivery_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            delivery_key TEXT NOT NULL
                REFERENCES nm_delivery(delivery_key),
            event TEXT NOT NULL CHECK(event IN (
                'planned', 'refreshed', 'replanned', 'reserved',
                'sent', 'ambiguous', 'skipped', 'expired',
                'simulated', 'resolved_sent', 'requeued'
            )),
            reason TEXT,
            happened_at TEXT NOT NULL
        );

CREATE TABLE nm_delivery_variant (
            delivery_key TEXT NOT NULL
                REFERENCES nm_delivery(delivery_key),
            task_ids TEXT NOT NULL,
            fingerprint TEXT NOT NULL,
            body TEXT NOT NULL
                CHECK(length(body) BETWEEN 1 AND 1500),
            PRIMARY KEY (delivery_key, task_ids)
        );

CREATE TABLE nm_sender_lease (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            instance_id TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );

CREATE TABLE hk_comms_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'identity_import',
                'enable_delivery', 'pause', 'resume', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES hk_comms_ops(operation_key)
        );

CREATE TABLE hk_comms_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES hk_comms_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        );

CREATE TABLE nm_admin_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'delivery_resolve', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES nm_admin_ops(operation_key)
        );

CREATE TABLE nm_admin_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES nm_admin_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        );

CREATE TABLE tm_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_key TEXT NOT NULL UNIQUE,
    task_id TEXT NOT NULL REFERENCES tm_tasks(id),
    action TEXT NOT NULL CHECK(action IN ('created','started','completed','cancelled')),
    actor TEXT,
    happened_at TEXT NOT NULL
);

CREATE TABLE tg_admin_ops (
            operation_key TEXT PRIMARY KEY,
            kind TEXT NOT NULL CHECK(kind IN (
                'cancel_cycle', 'freeze_plan',
                'reassign', 'override', 'revert'
            )),
            payload_json TEXT NOT NULL,
            reason TEXT NOT NULL CHECK(reason != ''),
            token TEXT NOT NULL,
            applied_at TEXT NOT NULL,
            reverted_by TEXT
                REFERENCES tg_admin_ops(operation_key)
        );

CREATE TABLE tg_admin_changes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            table_name TEXT NOT NULL,
            row_key TEXT NOT NULL,
            before_json TEXT,
            after_json TEXT,
            happened_at TEXT NOT NULL
        );

CREATE TABLE tg_rotation_meta (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            anchor_sunday TEXT NOT NULL,
            interval_days INTEGER NOT NULL
                CHECK(interval_days IN (7, 14)),
            base_sunday TEXT NOT NULL,
            heavy_codes TEXT NOT NULL,
            light_codes TEXT NOT NULL,
            pairing TEXT NOT NULL
                CHECK(pairing IN ('vary', 'fixed')),
            previous_sunday TEXT NOT NULL,
            previous_allocation_json TEXT NOT NULL,
            previous_source TEXT NOT NULL
                CHECK(previous_source != ''),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            frozen_at TEXT NOT NULL
        );

CREATE TABLE tg_rotation_plan (
            slot INTEGER NOT NULL CHECK(slot IN (0, 1, 2)),
            member_name TEXT NOT NULL,
            heavy_code TEXT NOT NULL,
            light_code TEXT NOT NULL,
            PRIMARY KEY (slot, member_name),
            UNIQUE (slot, heavy_code),
            UNIQUE (slot, light_code),
            UNIQUE (member_name, heavy_code),
            UNIQUE (member_name, light_code)
        );

CREATE TABLE tg_cycle_overrides (
            cycle_sunday TEXT PRIMARY KEY,
            deadline_day TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('holiday')),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            created_at TEXT NOT NULL,
            CHECK(deadline_day > cycle_sunday)
        );

CREATE TABLE hk_task_attestations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id TEXT NOT NULL UNIQUE,
            cycle_sunday TEXT NOT NULL,
            witness TEXT NOT NULL,
            responsible TEXT NOT NULL,
            source_message_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            CHECK(witness != responsible)
        );

CREATE TABLE tg_cycle_labels (
            cycle_sunday TEXT PRIMARY KEY
                REFERENCES tg_cycle_overrides(cycle_sunday),
            holiday_label TEXT NOT NULL
                CHECK(length(holiday_label) BETWEEN 1 AND 80
                      AND instr(holiday_label, ':') = 0),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            created_at TEXT NOT NULL
        );

CREATE TABLE tg_cycle_allocations (
            cycle_sunday TEXT NOT NULL
                CHECK(cycle_sunday GLOB
                      '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
            member_name TEXT NOT NULL,
            heavy_code TEXT NOT NULL
                CHECK(heavy_code IN ('bathroom', 'kitchen', 'common')),
            light_code TEXT NOT NULL
                CHECK(light_code IN ('toilets', 'vacuum_deep', 'mop')),
            generator_version TEXT NOT NULL,
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            frozen_at TEXT NOT NULL,
            PRIMARY KEY (cycle_sunday, member_name),
            UNIQUE (cycle_sunday, heavy_code),
            UNIQUE (cycle_sunday, light_code)
        );

CREATE INDEX nm_delivery_day ON nm_delivery(delivery_day, status);

CREATE INDEX nm_delivery_log_key ON nm_delivery_log(delivery_key, id);

INSERT INTO hk_settings (name, value) VALUES ('delivery_paused', 'false');
