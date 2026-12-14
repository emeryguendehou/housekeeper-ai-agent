-- Structure de la base (aucune donnée). Appliquée par scripts/bootstrap_db.py.

CREATE TABLE agent_processed (
      message_key TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE agent_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_key TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('user', 'model')),
      content TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE assignments (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_code TEXT NOT NULL REFERENCES tasks(code),
        member_id INTEGER NOT NULL REFERENCES members(id),
        cycle_key TEXT NOT NULL,
        due_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN (
                'pending', 'in_progress',
                'completed', 'verified', 'cancelled'
            )),
        completed_at TEXT,
        verified_at TEXT,
        verified_by INTEGER REFERENCES members(id),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(task_code, cycle_key)
    );

CREATE TABLE hk_agreement_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          event TEXT NOT NULL CHECK(event IN
            ('created','accepted','refused','applied','rejected','withdrawn','failed','reverted','restored')),
          actor_member_id INTEGER REFERENCES members(id),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          happened_at TEXT NOT NULL);

CREATE TABLE hk_agreement_votes (
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          member_id INTEGER NOT NULL REFERENCES members(id),
          vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
          source TEXT NOT NULL CHECK(source IN ('private','group')),
          source_ref TEXT,
          voted_at TEXT NOT NULL,
          PRIMARY KEY (agreement_id, member_id));

CREATE TABLE hk_agreements (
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

CREATE TABLE hk_audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          happened_at TEXT NOT NULL,
          domain TEXT NOT NULL CHECK(domain IN
            ('switch','setting','rule','env','config','admin')),
          name TEXT NOT NULL,
          before_value TEXT,
          after_value TEXT,
          origin TEXT NOT NULL,
          ref TEXT,
          reason TEXT);

CREATE TABLE hk_audit_state (
          name TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL);

CREATE TABLE hk_bot_message_refs (
      sent_ref TEXT PRIMARY KEY,
      log_ref TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE hk_cleaning (
      day TEXT NOT NULL,
      task_code TEXT NOT NULL,
      assigned_to TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      completed_by TEXT,
      completed_at TEXT,
      PRIMARY KEY(day, task_code)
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

CREATE TABLE hk_completion_reversals (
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

CREATE TABLE hk_conversation_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          scope TEXT NOT NULL CHECK(scope IN ('private','group')),
          conversation_member_id INTEGER REFERENCES members(id),
          author_member_id INTEGER REFERENCES members(id),
          msg_ref TEXT UNIQUE,
          text TEXT NOT NULL CHECK(length(text) BETWEEN 1 AND 4000),
          norm_text TEXT NOT NULL,
          created_at TEXT NOT NULL,
          CHECK((scope = 'private') = (conversation_member_id IS NOT NULL)));

CREATE TABLE hk_cursor (
      task_code TEXT PRIMARY KEY,
      next_name TEXT,
      last_done_at TEXT,
      confirmed INTEGER NOT NULL DEFAULT 0 CHECK(confirmed IN (0,1))
    );

CREATE TABLE hk_cycle_swaps (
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

CREATE TABLE hk_decision_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
          event TEXT NOT NULL CHECK(event IN
            ('created','accepted','refused','activated','rejected','withdrawn','revoked','restored')),
          actor_member_id INTEGER REFERENCES members(id),
          source TEXT NOT NULL CHECK(source IN ('private','group','admin')),
          source_ref TEXT,
          operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          happened_at TEXT NOT NULL);

CREATE TABLE hk_decision_votes (
          decision_id INTEGER NOT NULL REFERENCES hk_decisions(id),
          member_id INTEGER NOT NULL REFERENCES members(id),
          vote TEXT NOT NULL CHECK(vote IN ('accept','refuse')),
          source TEXT NOT NULL CHECK(source IN ('private','group')),
          source_ref TEXT,
          voted_at TEXT NOT NULL,
          PRIMARY KEY (decision_id, member_id));

CREATE TABLE hk_decisions (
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

CREATE TABLE hk_done_announce (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK(kind IN ('done','correction')),
      cover TEXT NOT NULL,
      member TEXT NOT NULL,
      responsible TEXT,
      task TEXT NOT NULL,
      queued_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('pending','batched','dropped')),
      reason TEXT,
      batch_id INTEGER REFERENCES hk_done_announce_batch(id),
      UNIQUE (cover, kind)
    );

CREATE TABLE hk_done_announce_batch (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      delivery_day TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('reserved','sent','ambiguous')),
      reason TEXT,
      body TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reserved_at TEXT NOT NULL,
      sent_at TEXT,
      updated_at TEXT NOT NULL
    );

CREATE TABLE hk_draw (
        block INTEGER PRIMARY KEY,
        heavy_choice INTEGER NOT NULL,
        light_first TEXT NOT NULL,
        light_direction INTEGER NOT NULL
    );

CREATE TABLE hk_erase_request (
      member_id INTEGER PRIMARY KEY,
      requested_at TEXT NOT NULL
    );

CREATE TABLE hk_erasure_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      member_id INTEGER NOT NULL,
      happened_at TEXT NOT NULL,
      conversation_lines INTEGER NOT NULL,
      turns INTEGER NOT NULL,
      voice_files INTEGER NOT NULL
    );

CREATE TABLE hk_events (
      event_id INTEGER PRIMARY KEY AUTOINCREMENT,
      event_key TEXT NOT NULL UNIQUE,
      task_code TEXT NOT NULL,
      assigned_to TEXT,
      performed_by TEXT NOT NULL,
      action TEXT NOT NULL,
      occurred_at TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT ''
    );

CREATE TABLE hk_group_gate_stats (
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

CREATE TABLE hk_laundry (
        day TEXT PRIMARY KEY,
        mode TEXT NOT NULL,
        assigned_to TEXT NOT NULL,
        performed_by TEXT,
        completed_at TEXT,
        event_key TEXT UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending'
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

CREATE TABLE hk_reaction_declarations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target_message_id TEXT NOT NULL,
      member_id INTEGER NOT NULL,
      delivery_table TEXT NOT NULL
        CHECK(delivery_table IN ('nm_delivery','ob_delivery')),
      delivery_key TEXT NOT NULL,
      status TEXT NOT NULL
        CHECK(status IN ('declared','asked','refused','cancelled','removed')),
      reason TEXT,
      cover TEXT,
      source_ref TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

CREATE TABLE hk_reactions (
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

CREATE TABLE hk_task_reassignments (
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

CREATE TABLE hk_task_replacements (
          task_id TEXT NOT NULL REFERENCES tm_tasks(id),
          generation INTEGER NOT NULL,
          performer TEXT NOT NULL,
          responsible TEXT NOT NULL,
          agreement_id INTEGER NOT NULL REFERENCES hk_agreements(id),
          event_key TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL,
          PRIMARY KEY (task_id, generation),
          CHECK(performer != responsible));

CREATE TABLE hk_tool_actions (
      action_key TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      owner_jid TEXT NOT NULL,
      result_json TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

CREATE TABLE hk_trace (
      trace_id TEXT PRIMARY KEY,
      received_at TEXT NOT NULL,
      channel TEXT NOT NULL CHECK(channel IN ('private','group')),
      kind TEXT NOT NULL CHECK(kind IN ('text','voice','reaction')),
      outcome TEXT NOT NULL,
      reply_ms INTEGER,
      total_ms INTEGER NOT NULL,
      gemini_calls INTEGER NOT NULL,
      gemini_errors INTEGER NOT NULL,
      prompt_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL
    );

CREATE TABLE members (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        whatsapp_id TEXT UNIQUE,
        active INTEGER NOT NULL DEFAULT 1
            CHECK(active IN (0, 1))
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

CREATE TABLE nm_outbox (
            notification_key TEXT PRIMARY KEY,
            action_key TEXT,
            action_day TEXT NOT NULL,
            destination TEXT NOT NULL
                CHECK(destination IN ('self', 'group')),
            body TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'queued'
                CHECK(status IN (
                    'queued', 'blocked',
                    'cancelled', 'sent'
                )),
            created_at TEXT NOT NULL,
            sent_at TEXT
        );

CREATE TABLE nm_sender_lease (
            id INTEGER PRIMARY KEY CHECK(id = 1),
            instance_id TEXT NOT NULL,
            expires_at TEXT NOT NULL
        );

CREATE TABLE ob_admin_changes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          table_name TEXT NOT NULL, row_key TEXT NOT NULL,
          before_json TEXT, after_json TEXT, happened_at TEXT NOT NULL);

CREATE TABLE ob_admin_ops (
          operation_key TEXT PRIMARY KEY,
          kind TEXT NOT NULL CHECK(kind GLOB '[a-z]*' AND kind NOT GLOB '*[^a-z_]*'),
          payload_json TEXT NOT NULL,
          reason TEXT NOT NULL CHECK(reason != ''),
          token TEXT NOT NULL, applied_at TEXT NOT NULL,
          reverted_by TEXT REFERENCES ob_admin_ops(operation_key));

CREATE TABLE ob_baselines (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          obligation TEXT NOT NULL,
          after_event_id INTEGER NOT NULL,
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          created_at TEXT NOT NULL);

CREATE TABLE ob_calendar_overrides (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          obligation TEXT NOT NULL, day TEXT NOT NULL, member TEXT NOT NULL,
          origin TEXT NOT NULL CHECK(origin IN ('admin','agreement')),
          agreement_id INTEGER, operation_key TEXT,
          created_at TEXT NOT NULL, revoked_at TEXT);

CREATE TABLE ob_delivery (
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

CREATE TABLE ob_delivery_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          delivery_key TEXT NOT NULL REFERENCES ob_delivery(delivery_key),
          event TEXT NOT NULL CHECK(event GLOB '[a-z]*' AND event NOT GLOB '*[^a-z_]*'),
          reason TEXT, happened_at TEXT NOT NULL);

CREATE TABLE ob_event_voids (
          event_id INTEGER PRIMARY KEY REFERENCES ob_events(id),
          voided_by TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('declarant','performer','admin')),
          source_ref TEXT, operation_key TEXT REFERENCES ob_admin_ops(operation_key),
          voided_at TEXT NOT NULL);

CREATE TABLE ob_events (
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

CREATE TABLE ob_sender_lease (
          id INTEGER PRIMARY KEY CHECK(id = 1), instance_id TEXT NOT NULL, expires_at TEXT NOT NULL);

CREATE TABLE ob_switches (
          name TEXT PRIMARY KEY CHECK(name GLOB '[a-z]*' AND name NOT GLOB '*[^a-z_.]*'),
          enabled INTEGER NOT NULL CHECK(enabled IN (0,1)),
          operation_key TEXT NOT NULL REFERENCES ob_admin_ops(operation_key),
          updated_at TEXT NOT NULL);

CREATE TABLE reminders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER NOT NULL REFERENCES assignments(id),
        reminder_key TEXT NOT NULL UNIQUE,
        scheduled_at TEXT NOT NULL,
        sent_at TEXT,
        status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending', 'sent', 'cancelled'))
    );

CREATE TABLE rotation_state (
        rotation_key TEXT PRIMARY KEY,
        next_member_index INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );

CREATE TABLE sch_daily_actions (
        action_key TEXT PRIMARY KEY,
        task_id TEXT REFERENCES tm_tasks(id),
        action_kind TEXT NOT NULL CHECK(action_kind IN
            ('cleaning_announcement', 'cleaning_reminder',
             'day_announcement', 'day_reminder')),
        action_day TEXT NOT NULL,
        target_day TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending'
            CHECK(status IN ('pending', 'cancelled', 'expired')),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );

CREATE TABLE task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        assignment_id INTEGER REFERENCES assignments(id),
        event_type TEXT NOT NULL,
        occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        metadata TEXT
    );

CREATE TABLE tasks (
        code TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        size TEXT NOT NULL,
        frequency TEXT NOT NULL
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

CREATE TABLE tg_assignment_audit (
            task_id TEXT PRIMARY KEY,
            member_name TEXT NOT NULL,
            cycle INTEGER NOT NULL,
            assigned_at TEXT NOT NULL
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

CREATE TABLE tg_cycle_overrides (
            cycle_sunday TEXT PRIMARY KEY,
            deadline_day TEXT NOT NULL,
            kind TEXT NOT NULL CHECK(kind IN ('holiday')),
            operation_key TEXT NOT NULL
                REFERENCES tg_admin_ops(operation_key),
            created_at TEXT NOT NULL,
            CHECK(deadline_day > cycle_sunday)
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

CREATE TABLE tg_rotation_roster (
            position INTEGER PRIMARY KEY,
            member_name TEXT NOT NULL UNIQUE,
            frozen_at TEXT NOT NULL
        );

CREATE TABLE tm_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_key TEXT NOT NULL UNIQUE,
        task_id TEXT NOT NULL REFERENCES tm_tasks(id),
        action TEXT NOT NULL CHECK(action IN ('created','started','completed','cancelled')),
        actor TEXT,
        happened_at TEXT NOT NULL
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

CREATE INDEX hk_agreement_log_agreement
          ON hk_agreement_log(agreement_id, id);

CREATE INDEX hk_agreements_status
          ON hk_agreements(status, kind, id);

CREATE INDEX hk_conv_private
          ON hk_conversation_log(scope, conversation_member_id, created_at);

CREATE INDEX hk_conv_time
          ON hk_conversation_log(scope, created_at);

CREATE INDEX hk_cycle_swaps_origin
          ON hk_cycle_swaps(origin_sunday, id);

CREATE INDEX hk_decision_log_decision
          ON hk_decision_log(decision_id, id);

CREATE INDEX hk_decisions_owner
          ON hk_decisions(owner_member_id, id);

CREATE INDEX hk_decisions_scope
          ON hk_decisions(visibility, status, subject, valid_from);

CREATE INDEX hk_done_announce_status
      ON hk_done_announce(status, kind);

CREATE INDEX hk_events_vacuum_lookup
        ON hk_events(task_code, occurred_at);

CREATE INDEX hk_reaction_declarations_target
      ON hk_reaction_declarations(target_message_id, member_id, id);

CREATE INDEX hk_task_reassignments_task
          ON hk_task_reassignments(task_id, id);

CREATE INDEX hk_trace_received ON hk_trace(received_at);

CREATE INDEX idx_agent_turns_chat
      ON agent_turns(chat_key, id);

CREATE INDEX idx_hk_preferences_owner
      ON hk_reminder_preferences(owner_jid, id);

CREATE INDEX nm_delivery_day ON nm_delivery(delivery_day, status);

CREATE INDEX nm_delivery_log_key ON nm_delivery_log(delivery_key, id);

CREATE INDEX nm_status_day
            ON nm_outbox(status, action_day);

CREATE UNIQUE INDEX ob_cal_override_active
          ON ob_calendar_overrides(obligation, day) WHERE revoked_at IS NULL;

CREATE INDEX ob_events_lookup
          ON ob_events(obligation, action, id);

CREATE INDEX sch_daily_actions_day
        ON sch_daily_actions(action_day, status);

CREATE INDEX tm_events_task ON tm_events(task_id, id);

CREATE INDEX tm_tasks_status_due ON tm_tasks(status, due_at);

CREATE TRIGGER hk_audit_comms_op AFTER INSERT ON hk_comms_ops WHEN NEW.kind NOT IN ('identity_import') BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'admin', 'envois.' || NEW.kind, NULL, 'appliquée', 'hk_comms_ops', NEW.operation_key, NEW.reason); END;

CREATE TRIGGER hk_audit_log_no_delete BEFORE DELETE ON hk_audit_log BEGIN SELECT RAISE(ABORT, 'journal d''audit en ajout seul'); END;

CREATE TRIGGER hk_audit_log_no_update BEFORE UPDATE ON hk_audit_log BEGIN SELECT RAISE(ABORT, 'journal d''audit en ajout seul'); END;

CREATE TRIGGER hk_audit_ob_op AFTER INSERT ON ob_admin_ops WHEN NEW.kind NOT IN ('switch', 'import_agent_turns') BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'admin', 'obligations.' || NEW.kind, NULL, 'appliquée', 'ob_admin_ops', NEW.operation_key, NEW.reason); END;

CREATE TRIGGER hk_audit_rule_insert AFTER INSERT ON hk_decisions WHEN NEW.kind = 'rule' BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'rule', NEW.subject, NULL, NEW.status, 'hk_decisions', NEW.decision_key, NULL); END;

CREATE TRIGGER hk_audit_rule_update AFTER UPDATE ON hk_decisions WHEN NEW.kind = 'rule' AND OLD.status IS NOT NEW.status BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'rule', NEW.subject, OLD.status, NEW.status, 'hk_decisions', NEW.decision_key, NULL); END;

CREATE TRIGGER hk_audit_setting_delete AFTER DELETE ON hk_settings BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'setting', OLD.name, CASE WHEN OLD.value IN ('true','false') THEN OLD.value ELSE 'modifié' END, 'retiré', 'hk_settings', NULL, NULL); END;

CREATE TRIGGER hk_audit_setting_insert AFTER INSERT ON hk_settings BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'setting', NEW.name, NULL, CASE WHEN NEW.value IN ('true','false') THEN NEW.value ELSE 'modifié' END, 'hk_settings', NULL, NULL); END;

CREATE TRIGGER hk_audit_setting_update AFTER UPDATE ON hk_settings WHEN OLD.value IS NOT NEW.value BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'setting', NEW.name, CASE WHEN OLD.value IN ('true','false') THEN OLD.value ELSE 'modifié' END, CASE WHEN NEW.value IN ('true','false') THEN NEW.value ELSE 'modifié' END, 'hk_settings', NULL, NULL); END;

CREATE TRIGGER hk_audit_switch_delete AFTER DELETE ON ob_switches BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', OLD.name, CASE OLD.enabled WHEN 1 THEN 'allumé' ELSE 'éteint' END, 'retiré', 'ob_switches', NULL, NULL); END;

CREATE TRIGGER hk_audit_switch_insert AFTER INSERT ON ob_switches BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', NEW.name, NULL, CASE NEW.enabled WHEN 1 THEN 'allumé' ELSE 'éteint' END, 'ob_switches', NEW.operation_key, (SELECT reason FROM ob_admin_ops WHERE operation_key = NEW.operation_key)); END;

CREATE TRIGGER hk_audit_switch_update AFTER UPDATE ON ob_switches WHEN OLD.enabled IS NOT NEW.enabled BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'switch', NEW.name, CASE OLD.enabled WHEN 1 THEN 'allumé' ELSE 'éteint' END, CASE NEW.enabled WHEN 1 THEN 'allumé' ELSE 'éteint' END, 'ob_switches', NEW.operation_key, (SELECT reason FROM ob_admin_ops WHERE operation_key = NEW.operation_key)); END;

CREATE TRIGGER hk_audit_tg_op AFTER INSERT ON tg_admin_ops BEGIN INSERT INTO hk_audit_log (happened_at, domain, name, before_value, after_value, origin, ref, reason) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), 'admin', 'menage.' || NEW.kind, NULL, 'appliquée', 'tg_admin_ops', NEW.operation_key, NEW.reason); END;

