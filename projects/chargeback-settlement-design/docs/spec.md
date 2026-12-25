# Spec · Daily chargeback and settlement run

**Author:** Miguel Villarreal · **Version:** 0.1, draft · **Related:** [data model](data-model.md), [schema](../sql/schema.sql)

This spec defines the behaviour the system must meet and how each point is checked. The times are proposals to confirm with the operations team.

## 1. Goal

Every day, process each bank's movements to **block every chargeback by 07:00 at the latest** and to release only the settlements that match exactly, without repeating any action.

## 2. Scope

**In scope:** getting and validating the file, reconciling against the core ledger, deciding, blocking, releasing, the review queue, the audit log and the daily report.

**Out of scope:** handling the dispute with the bank, unblocking balances when a dispute closes, changing the core ledger and automating the bank's current portal.

## 3. Inputs and outputs

| Input | Minimum content |
|---|---|
| Bank file | Type, reference, merchant, amount and currency per movement |
| Core ledger | Transactions for the file date; the original sale of a chargeback, with no date limit |
| Configuration | High-amount threshold, deadlines, run mode |

| Output | Content |
|---|---|
| Actions on the core ledger | Blocks and releases |
| Review queue | Exceptions with their reason and the bank and core data |
| Manual block list | Chargebacks not blocked or not confirmed |
| Daily report | Released, blocked, held, exceptions and failures, with counts and amounts |
| Audit log | What, when, why and result |

## 4. Invariants

They must always hold, also after a crash:

- **I1.** No release starts before every block of the run has been attempted.
- **I2.** Nothing is released to a merchant with an open chargeback or a failed block, from any bank.
- **I3.** One action key produces at most one effect on the core ledger.
- **I4.** No chargeback stays unblocked without a warning.
- **I5.** Every block has a single owner: the executor or a person.
- **I6.** Every decision and every action is in the audit log, which is never edited or deleted.
- **I7.** In simulation mode, no operation that changes the core ledger is called.

## 5. Rules

| Rule | Condition | Outcome |
|---|---|---|
| N1 | Reference, amount and currency match; merchant has no open chargeback or failed block; amount within the threshold | Release |
| N2 | The bank reports a chargeback | Block; with no identifiable merchant, queue with high priority |
| N3 | Release for a merchant with an open chargeback or a failed block | Hold |
| N4 | Amount or currency differ | Hold |
| N5 | Only in the bank file | Hold |
| N6 | Only in the core ledger, for the file date | Hold |
| N7 | Reference and action type repeated | Hold |
| N8 | Exact match with an amount over the threshold | Hold until approved |
| N9 | File from another date, incomplete, duplicated or with a changed format | Stop the run |
| N10 | Rows read ≠ processed + rejected, or an unreadable row | Stop the run |

**Precedence:** stop > block > hold > release. Anything with no rule goes to the queue and is never released.

## 6. Failures and retries

| Situation | Behaviour |
|---|---|
| The automatic download fails | 3 retries, one every 10 minutes; at 05:30, manual upload |
| No valid file at 06:15 | Escalate; if it arrives later, all its chargebacks go to the manual list |
| The block fails or is not confirmed during the call | 2 retries, 2 minutes apart; then the manual list |
| The release gets a clear rejection | Up to 3 retries, at 1, 5 and 15 minutes |
| The release does not answer or the result is ambiguous | Query the core ledger; with no confirmation, hold and warn |
| Action "in progress" after a crash | Query the core ledger; with no confirmation, a block goes to the manual list and a release is held |
| The executor will not make 07:00 | At 06:30, the smallest blocks move to the manual list |

## 7. Acceptance criteria

**AC-01 · Exact match (N1)**
- **Given** a movement that is the same in the bank file and in the core ledger, within the threshold, for a merchant with no chargebacks
- **When** the blocks of the run have finished
- **Then** it is released once and logged with rule N1

**AC-02 · One cent of difference (N4)**
- **Given** a movement of 100.00 in the bank file and 100.01 in the core ledger
- **When** its outcome is decided
- **Then** it is held and the queue shows both amounts

**AC-03 · Chargeback and sale for the same merchant (N2, N3)**
- **Given** a merchant with a chargeback and a matching sale
- **When** the run executes
- **Then** the balance is blocked and the sale is held

**AC-04 · Failed block (N3)**
- **Given** a block that fails on all 3 attempts
- **When** releases start
- **Then** the chargeback is on the manual list, everything for that merchant is held and the other merchants continue

**AC-05 · Crash after releasing (I3)**
- **Given** the core ledger released and the process crashed before saving the result
- **When** the run resumes
- **Then** the core ledger is queried, the action is marked done and it is not released again

**AC-06 · Two processes at once (I3)**
- **Given** two processes that try to take the same action key
- **When** they act at the same time
- **Then** only one calls the core ledger

**AC-07 · File from another date (N9)**
- **Given** a file dated differently from the expected date
- **When** it is validated
- **Then** the run stops, there are no actions on the core ledger and the reason is reported

**AC-08 · High amount (N8)**
- **Given** an exact match over the threshold
- **When** an authorized person approves it
- **Then** I2 is checked again, it is released and the approver is recorded

**AC-09 · Same reference from two banks**
- **Given** two banks that report the same reference on the same day
- **When** the actions are created
- **Then** each has a different action key

**AC-10 · Simulation mode (I7)**
- **Given** a run in simulation mode
- **When** it finishes
- **Then** there are decisions and a report, and no action on the core ledger

## 8. Non-functional requirements

- **Security:** one service account per function, secrets in a vault and card data masked.
- **Separation of duties:** the person who changes rules, the one who approves and the one who executes are different.
- **Observability:** a notice on start, stop, escalation and deadline.
- **Replaceable parts:** changing a connector or an executor does not change rules N1–N10.
- **Proposed technology:** Python for the logic, PostgreSQL for state and history, and browser automation only where there is no API.

## 9. Decisions revised while modelling the data

- The action key and the run include the bank, because two banks can use the same reference on the same day.
- The state of the actions is kept apart from the audit log.
- A release is retried only after a clear rejection. An ambiguous error is queried first, because the payment may have gone through.

## 10. Open questions

1. Which columns does the bank file carry, and how does it mark a chargeback?
2. Is the reference unique, and shared with the core ledger?
3. Does the core ledger let us query blocks and releases?
4. Does the release API accept an idempotency key, and which errors guarantee that no payment was made?
5. Is everything for the merchant held, or only the disputed amount?
6. If one bank's file is missing, do the releases of the other banks wait?
