# Chargeback & Settlement Automation · design case

A design for a daily run that blocks chargebacks and releases matching
settlements: a **spec**, a **PostgreSQL data model** and **tests of the schema's
guarantees**. There is no application code here.

> **Status, plainly.** This is a design case, not a working system. It started
> as a take-home business case in a hiring process; the company's details and
> its case statement are not in this repository, and the scenario below is
> written in generic terms. The matching engine, the connectors and the
> executors are **not implemented**. What runs is the schema: 22 tests load it
> into an in-memory PostgreSQL and check its constraints. There are no users, no
> production deployment and no measured business impact.

## Problem → root cause → solution → how it would be measured

- **Problem.** Every morning an analyst downloads each bank's file from a
  portal with no API, reconciles it by hand against the core ledger, releases
  the settlements that match and blocks the balance of every merchant with a
  chargeback. Volume has grown several times over and the manual process no
  longer fits in the morning.
- **Root causes it is built around.** Paying twice when a step is retried
  after a crash; releasing money to a merchant that has a chargeback reported
  by another bank; a one-cent difference treated as a match; a file from the
  wrong date processed as today's; and no record of who did what.
- **Solution.** Six stages (get, validate, reconcile, decide, execute, report)
  where only *execute* moves money, so the first four can run as a simulation.
  Ten rules decide each movement, with the precedence stop > block > hold >
  release: an exact match is released, a chargeback is blocked, any doubt is
  held for a person. Blocks run before releases. Every action has a unique key
  (`bank | file date | type | reference`), so it runs once. When a crash leaves
  an action "in progress", the system queries the core ledger instead of
  repeating it blindly.
- **How it would be measured.** In a parallel run next to the analyst: the
  share of movements decided the same way, chargebacks blocked before the
  deadline, releases repeated (must be zero) and the analyst's time per
  morning. None of this has been measured, because nothing has been built.

## What is in this folder

| File | What it is |
|---|---|
| [docs/spec.md](docs/spec.md) | Goal, scope, 7 invariants, rules N1–N10, failures and retries, 10 acceptance criteria in Given/When/Then, open questions |
| [docs/data-model.md](docs/data-model.md) | Tables, diagram, design decisions and how an action runs only once |
| [sql/schema.sql](sql/schema.sql) | The PostgreSQL schema: 8 tables, 1 view, 1 trigger |
| [tests/schema.test.mjs](tests/schema.test.mjs) | 22 tests of the schema's guarantees |

## Run the tests

Needs Node.js 20 or later. No database server is required: the tests use
[PGlite](https://pglite.dev), PostgreSQL compiled to WebAssembly, in memory.

```
npm install
npm test
```

Last run: 22 tests, 22 pass, on Node.js 24.19.0 and PGlite 0.6.3 (Windows 10).

## What the tests check

- **No action twice.** A repeated action key is rejected; the same reference
  from two banks gets two different keys.
- **Taking an action.** The `UPDATE ... RETURNING` that takes an action returns
  a row the first time and none the second; a failed action can be retried, a
  finished one cannot; the executor never takes a block that belongs to a
  person.
- **Who may move money.** Only rule N1 can release and only rule N2 can block;
  a release cannot be assigned to a person; amounts must be positive.
- **Files and runs.** One run per bank and date; one valid file per run; the
  same file content is never valid twice; a stopped run or a rejected file must
  say why.
- **Cross-bank chargebacks.** An open chargeback from one bank is visible when
  another bank's release is checked, until the dispute closes.
- **Audit log.** New lines are accepted; `UPDATE`, `DELETE` and `TRUNCATE` are
  rejected.
- **Exact money.** `numeric(18,2)` keeps 100.00 different from 100.01.

## What is not tested

- **Real concurrency.** PGlite is a single connection. The tests show that the
  second attempt to take an action gets no row, but not that this holds when
  two connections race. The per-merchant lock (`pg_advisory_xact_lock`)
  described in the data model is not exercised either.
- **A PostgreSQL server.** The schema has only been loaded into PGlite.
- **The core ledger.** There is no integration, real or simulated; the retry
  and "query before repeating" behaviour in the spec exists only on paper.
- **The acceptance criteria as a whole.** They describe the application; only
  the parts a schema can guarantee are tested here.

## How it was built

Built with the help of AI coding tools. The design decisions, the tests and the
limits above are documented here.
