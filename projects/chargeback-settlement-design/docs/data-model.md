# Data model · Daily chargeback and settlement run

**Author:** Miguel Villarreal · **Version:** 0.1, draft · **Database:** PostgreSQL

This document takes the design down to tables. The full schema is in [schema.sql](../sql/schema.sql). The exact columns depend on the bank file and on what the core ledger lets us query (see the open questions in the [spec](spec.md)).

## Diagram

```mermaid
erDiagram
    banks     ||--o{ runs       : "has"
    runs      ||--o{ files      : "receives"
    files     ||--o{ movements  : "contains"
    runs      ||--o{ decisions  : "produces"
    movements |o--o| decisions  : "gets"
    decisions ||--o{ actions    : "creates"
    decisions ||--o| exceptions : "may open"
    runs      |o--o{ audit_log  : "records"
```

In words: **bank → run → file → movement → decision → action or exception**. The audit log follows the whole path.

## Tables

| Table | Stores | Main guarantee |
|---|---|---|
| `banks` | Acquiring banks | Unique code |
| `runs` | Each daily run | One per bank and file date |
| `files` | Origin, hash and location of the original copy | One valid file per run |
| `movements` | Bank rows in the internal format | Each row is stored once |
| `decisions` | Rule applied, outcome and the core data used | One per movement; only N1 releases without a person |
| `actions` | Current state of every block or release | Unique action key |
| `exceptions` | Review queue and its resolution | Every resolution says who and when |
| `audit_log` | History of what happened | Append-only |

The manual block list is a view over `actions`, not another table. That way every block has one state and one owner.

## Design decisions

- **Relational database.** The data is highly related and the guarantees matter more than a flexible format.
- **Money as `numeric(18,2)`.** Floating-point types cannot represent every cent exactly, and N1 needs an exact match.
- **Decision and action are separate.** This allows simulation mode: decisions are stored and no actions are created.
- **`actions` and `audit_log` are separate.** The first says how something is now; the second, how it got there. Both are written in the same transaction.
- **The reference is not unique in `movements`.** If it were, the database would reject the duplicate before N7 could hold it.
- **Card data stays out of the model.** The original copy is stored apart, with restricted access.

## How an action runs only once

The action key is `bank | file date | type | reference`.

**1. Take the action**, in a short transaction. If no row comes back, another process already took it, it is already done, or it belongs to a person:

```sql
UPDATE reconciliation.actions
SET status = 'in_progress', attempts = attempts + 1, updated_at = now()
WHERE action_key = $1
  AND owner = 'executor'
  AND status IN ('pending', 'failed')
RETURNING *;
```

**2. Call the core ledger**, outside the transaction.

**3. Save the result** in `actions` and add the line to `audit_log`, in another transaction.

A PostgreSQL transaction cannot include the core ledger. If the process crashes between steps 2 and 3, the action stays `in_progress` and is not repeated blindly: the core ledger is queried. If it cannot confirm, a block goes to the manual list and a release is held.

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> in_progress : taken
    in_progress --> done : the core confirms
    in_progress --> failed : clear rejection
    failed --> in_progress : retry
    done --> [*]
```

## Before releasing

The merchant must not have an open chargeback **with any bank** (N3):

```sql
SELECT EXISTS (
    SELECT 1
    FROM reconciliation.actions
    WHERE merchant_id = $1
      AND type = 'block'
      AND dispute_closed_at IS NULL
);
```

So that two runs for different banks do not cross, registering a block and taking a release for the same merchant use the same per-merchant lock (`pg_advisory_xact_lock`).

## Decisions revised while modelling

| Topic | First design | This model | Reason |
|---|---|---|---|
| Action key and run | Date, action and reference; one run per date | The bank is added | Two banks can use the same reference on the same day |
| Record of actions | The audit log itself | A separate `actions` table | A unique key and an atomic status change stop two processes from acting at once |
| States | In progress, done, failed | `pending` is added | Lets an owner be assigned before the work starts |

## To confirm

- Whether the reference is unique and shared between the bank and the core ledger.
- Whether the core ledger reports active blocks, completed releases and the closing of a dispute.
- How long the files and the audit log must be kept.
