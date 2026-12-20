-- Postgres schema (runs unchanged on PGlite for the demo and on a Postgres server).

-- One row per customer or contact. record_key is ours and doubles as Salesforce's Portal_Id__c.
CREATE TABLE IF NOT EXISTS records (
  record_key     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  object_type    text NOT NULL CHECK (object_type IN ('Customer', 'Contact')),
  sf_id          text UNIQUE,                -- null until Salesforce knows the record
  sf_modstamp    timestamptz,                -- latest Salesforce change time we know (If-Unmodified-Since)
  is_placeholder boolean NOT NULL DEFAULT false, -- created from an update that arrived before its create
  created_at     timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- One row per (record, field): the current value and why it won, and what Salesforce holds.
-- What we sent lives in outbound_sends, one row per attempt.
CREATE TABLE IF NOT EXISTS field_state (
  record_key    uuid NOT NULL REFERENCES records (record_key),
  field         text NOT NULL,
  -- current value (R1)
  value         text,
  cur_at        timestamptz NOT NULL,
  cur_priority  smallint NOT NULL,
  cur_event_key text NOT NULL,
  cur_actor     text NOT NULL,
  cur_source    text NOT NULL CHECK (cur_source IN ('salesforce', 'portal')),
  -- when the current value came from a snapshot (R8): that snapshot's event key, kept even if a
  -- later full-record webhook re-dates the value, so a late real event can still name the author
  snap_key      text,
  -- Salesforce baseline: the last value we know Salesforce holds (R8, R9).
  -- Ordered like R1 by (sf_at, sf_key). sf_provisional = written from OUR write's HTTP response,
  -- which only says what we asked for; a real Salesforce event at the same time replaces it.
  sf_known       boolean NOT NULL DEFAULT false,
  sf_value       text,
  sf_at          timestamptz,
  sf_key         text,
  sf_provisional boolean NOT NULL DEFAULT false,
  PRIMARY KEY (record_key, field)
);

-- Append-only history: every received edit, winners and losers (R2).
CREATE TABLE IF NOT EXISTS field_history (
  id          bigserial PRIMARY KEY,
  record_key  uuid NOT NULL REFERENCES records (record_key),
  field       text NOT NULL,
  value       text,
  actor       text NOT NULL,
  source      text NOT NULL CHECK (source IN ('salesforce', 'portal')),
  occurred_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  event_key   text NOT NULL,
  change_id   text NOT NULL,
  outcome     text NOT NULL CHECK (outcome IN ('applied', 'superseded', 'echo')),
  approx_time boolean NOT NULL DEFAULT false, -- true when the time came from a record-level snapshot (R8)
  replaced_by text,                           -- snapshot rows only: change id of the real event that later explained it
  unknown_order boolean NOT NULL DEFAULT false, -- snapshot value met a pending portal edit; order unknown, portal kept (R8)
  UNIQUE (source, change_id, field)           -- R3: the same change never lands twice
);
CREATE INDEX IF NOT EXISTS field_history_record ON field_history (record_key, field, occurred_at);

-- Fast duplicate check on delivery id (R3). Pruned after 7 days in production.
CREATE TABLE IF NOT EXISTS processed_events (
  event_id    text PRIMARY KEY,
  received_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

-- Durable "this record needs a Salesforce write" (R9, R10). Never "send this value".
CREATE TABLE IF NOT EXISTS outbox (
  id              bigserial PRIMARY KEY,
  record_key      uuid NOT NULL REFERENCES records (record_key),
  status          text NOT NULL DEFAULT 'pending'
                  -- retired = a quarantined row whose record already has newer open work (replay merged it)
                  CHECK (status IN ('pending', 'leased', 'acked', 'quarantined', 'retired')),
  attempts        int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  lease_until     timestamptz,
  attempt_id      text,
  sent_fields     jsonb,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at      timestamptz NOT NULL DEFAULT clock_timestamp()
);
-- At most one open row per record: coalescing, and one in-flight call per record.
CREATE UNIQUE INDEX IF NOT EXISTS outbox_one_open_per_record
  ON outbox (record_key) WHERE status IN ('pending', 'leased');
CREATE INDEX IF NOT EXISTS outbox_due ON outbox (next_attempt_at) WHERE status = 'pending';

-- Every value we planned to send to Salesforce, per field (R7). An echo is a webhook from the
-- integration user whose value matches a value we ACTUALLY sent (status 'sent') for that field,
-- close to the event's time: two portal edits can leave one after the other and their echoes can
-- come back in either order. 'planned' = written before the pacer wait, never left the building;
-- 'failed' = Salesforce answered 400/412, so the value did not land. Pruned after 7 days.
CREATE TABLE IF NOT EXISTS outbound_sends (
  id         bigserial PRIMARY KEY,
  record_key uuid NOT NULL REFERENCES records (record_key),
  field      text NOT NULL,
  value      text,
  attempt_id text NOT NULL,
  status     text NOT NULL DEFAULT 'planned' CHECK (status IN ('planned', 'sent', 'failed')),
  sent_at    timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS outbound_sends_field ON outbound_sends (record_key, field);
CREATE INDEX IF NOT EXISTS outbound_sends_attempt ON outbound_sends (attempt_id);

-- Portal saves to one record are serialised by a row lock, so a global sequence taken after the
-- lock orders them even inside one millisecond (R1 tie-break for portal edits).
CREATE SEQUENCE IF NOT EXISTS portal_save_seq;

-- Checkpoints (change-feed replay id).
CREATE TABLE IF NOT EXISTS sync_state (
  key   text PRIMARY KEY,
  value text NOT NULL
);
