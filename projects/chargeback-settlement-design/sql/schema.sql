-- Daily chargeback and settlement run · data schema (PostgreSQL)
-- Draft 0.1. The exact columns of the bank file and of the core ledger are
-- assumptions to confirm (see "Open questions" in docs/spec.md).

BEGIN;

CREATE SCHEMA reconciliation;
SET LOCAL search_path TO reconciliation;

CREATE TABLE banks (
    bank_id  smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    code     text NOT NULL UNIQUE,
    name     text NOT NULL
);

-- One run per bank and file date. After a crash, the same row is resumed.
CREATE TABLE runs (
    run_id               bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    bank_id              smallint NOT NULL REFERENCES banks,
    file_date            date NOT NULL,
    mode                 text NOT NULL CHECK (mode IN ('simulation', 'blocks_only', 'full')),
    status               text NOT NULL DEFAULT 'running'
                         CHECK (status IN ('running', 'stopped', 'finished')),
    stop_reason          text,
    blocks_done_by_hand  boolean NOT NULL DEFAULT false,
    started_at           timestamptz NOT NULL DEFAULT now(),
    finished_at          timestamptz,
    UNIQUE (bank_id, file_date),
    CHECK (status <> 'stopped' OR stop_reason IS NOT NULL)
);

-- Every file received. The untouched copy lives in restricted storage.
CREATE TABLE files (
    file_id        bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id         bigint NOT NULL REFERENCES runs,
    origin         text NOT NULL CHECK (origin IN ('manual_upload', 'portal', 'api')),
    copy_path      text NOT NULL,
    sha256         char(64) NOT NULL,
    status         text NOT NULL DEFAULT 'received'
                   CHECK (status IN ('received', 'valid', 'rejected')),
    reject_reason  text,
    received_at    timestamptz NOT NULL DEFAULT now(),
    CHECK (status <> 'rejected' OR reject_reason IS NOT NULL)
);

-- One valid file per run, and the same content is never valid twice (N9).
CREATE UNIQUE INDEX files_one_valid_per_run ON files (run_id) WHERE status = 'valid';
CREATE UNIQUE INDEX files_unique_content    ON files (sha256) WHERE status = 'valid';

-- Bank rows in the internal format.
-- The reference is NOT unique here: duplicates are stored so rule N7 can see them.
CREATE TABLE movements (
    movement_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    file_id      bigint NOT NULL REFERENCES files,
    row_number   integer NOT NULL CHECK (row_number > 0),
    type         text NOT NULL CHECK (type IN ('sale', 'chargeback', 'unclassifiable')),
    reference    text,            -- for a chargeback, the reference of the original sale
    merchant_id  text,            -- may be missing in a chargeback
    amount       numeric(18, 2),
    currency     char(3),
    UNIQUE (file_id, row_number),
    CHECK (type <> 'sale'
           OR (reference IS NOT NULL AND amount IS NOT NULL AND currency IS NOT NULL))
);

CREATE INDEX movements_reference ON movements (reference, type);

-- Which rule was applied and with which core-ledger data. N9 and N10 stop the
-- whole run, so they live in runs.stop_reason and not here.
CREATE TABLE decisions (
    decision_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id          bigint NOT NULL REFERENCES runs,
    movement_id     bigint UNIQUE REFERENCES movements,   -- empty for N6 (only in the core)
    core_reference  text,
    core_amount     numeric(18, 2),
    core_currency   char(3),
    rule            text NOT NULL CHECK (rule IN
                    ('N1', 'N2', 'N3', 'N4', 'N5', 'N6', 'N7', 'N8', 'NO_RULE', 'UNCLASSIFIABLE')),
    outcome         text NOT NULL CHECK (outcome IN ('release', 'block', 'hold')),
    decided_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (movement_id IS NOT NULL OR core_reference IS NOT NULL),
    CHECK (outcome <> 'release' OR rule = 'N1'),   -- only N1 releases without a person
    CHECK (outcome <> 'block'   OR rule = 'N2')
);

CREATE UNIQUE INDEX decisions_core_only ON decisions (run_id, core_reference)
    WHERE movement_id IS NULL;

-- Current state of every action on the core ledger. The unique key stops repeats.
CREATE TABLE actions (
    action_id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    action_key         text NOT NULL UNIQUE,   -- bank | file date | type | reference
    decision_id        bigint NOT NULL REFERENCES decisions,
    type               text NOT NULL CHECK (type IN ('block', 'release')),
    merchant_id        text NOT NULL,
    reference          text NOT NULL,
    amount             numeric(18, 2) NOT NULL CHECK (amount > 0),
    currency           char(3) NOT NULL,
    status             text NOT NULL DEFAULT 'pending'
                       CHECK (status IN ('pending', 'in_progress', 'done', 'failed')),
    owner              text NOT NULL DEFAULT 'executor'
                       CHECK (owner IN ('executor', 'person')),
    attempts           smallint NOT NULL DEFAULT 0,
    dispute_closed_at  timestamptz,            -- only applies to blocks
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    CHECK (type = 'block' OR dispute_closed_at IS NULL),
    CHECK (type = 'block' OR owner = 'executor')   -- nobody releases outside the system
);

-- Pending work, largest amount first.
CREATE INDEX actions_pending ON actions (type, amount DESC) WHERE status <> 'done';
-- Does the merchant have an open chargeback, with any bank? (N3)
CREATE INDEX actions_open_chargeback ON actions (merchant_id)
    WHERE type = 'block' AND dispute_closed_at IS NULL;
-- Did this reference already get this action on another date? (N7)
CREATE INDEX actions_reference ON actions (reference, type);

-- Review queue.
CREATE TABLE exceptions (
    exception_id  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    decision_id   bigint NOT NULL UNIQUE REFERENCES decisions,
    reason        text NOT NULL,
    priority      text NOT NULL DEFAULT 'normal' CHECK (priority IN ('high', 'normal')),
    resolution    text CHECK (resolution IN ('release', 'block', 'keep_held')),
    resolved_by   text,
    resolved_at   timestamptz,
    created_at    timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(resolution, resolved_by, resolved_at) IN (0, 3))
);

-- History. A correction is a new line.
CREATE TABLE audit_log (
    audit_id     bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    happened_at  timestamptz NOT NULL DEFAULT now(),
    run_id       bigint REFERENCES runs,
    action_key   text,
    actor        text NOT NULL,      -- service account or person
    what         text NOT NULL,
    why          text NOT NULL,      -- rule, or the person's decision
    result       text NOT NULL
);

CREATE INDEX audit_log_action_key ON audit_log (action_key);

CREATE FUNCTION reject_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'The audit log is append-only';
END;
$$;

CREATE TRIGGER audit_log_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

-- Manual block list, largest amount first.
CREATE VIEW manual_block_list AS
SELECT action_key, merchant_id, reference, amount, currency, status
FROM actions
WHERE type = 'block' AND owner = 'person' AND status <> 'done'
ORDER BY amount DESC;

COMMIT;
