# Automation portfolio · Miguel Villarreal

**Finance operations → automation · Python · SQL · LLMs · .NET**

[![portfolio-ci](https://github.com/MVillarreal98/fde-portfolio/actions/workflows/ci.yml/badge.svg)](https://github.com/MVillarreal98/fde-portfolio/actions/workflows/ci.yml)
[![docker-suite](https://github.com/MVillarreal98/fde-portfolio/actions/workflows/docker.yml/badge.svg)](https://github.com/MVillarreal98/fde-portfolio/actions/workflows/docker.yml)

Four self-contained projects built around problems that come up in billing and
payment operations: two money records that should agree and do not, free-text
customer claims that need a decision that follows policy, files that must
match a rigid layout down to the character, and a collections sheet where
every open invoice must age and escalate on schedule.

A fifth entry is a **design case**, not a working project: the spec and the
data model for a daily chargeback and settlement run, with tests of its
PostgreSQL schema.

> **Status, plainly.** These are portfolio demos. Every dataset in this
> repository is synthetic and was written for the demos. No project has users
> or a production deployment, and nothing here measures business impact. The
> numbers below are test counts and measurements on synthetic data; each
> project README gives the command, machine and versions behind them.

## Projects

| Project | Stack | What it does | Evidence in the repo |
|---|---|---|---|
| **[Reconciliation Engine](projects/reconciliation-engine/)** | Python · pandas · DuckDB SQL | Reconciles an operations ledger against a settlement file. Each reference gets exactly one status, 7 rules explain the differences, unusable rows go to `rejected_rows.csv`, and conservation checks stop the run if the totals do not add up. The same rules run in pandas and in SQL. | 171 pytest tests with 100% statement and branch coverage on pandas 2.3.3 and 3.1.0. Parity tests require identical findings from both engines. A full run on 1,000,000 synthetic rows per side took 12.7 s (pandas) or 11.1 s (SQL) in a single run on one desktop machine. |
| **[LLM Support Desk](projects/llm-support-desk/)** | Python (stdlib) · Ollama `llama3.2:1b` · SQLite · Docker | Triages payment claims. A local LLM proposes a category and severity; deterministic rules decide the action and can only escalate. Every decision is stored in SQLite with the prompt hash, the model and the rules that fired. | 133 pytest tests with 99% line and branch coverage, including prompt-injection tests against a fake model that obeys the injection. Offline eval on 23 labeled synthetic tickets: category agreement 13/23 for `llama3.2:1b` and 21/23 for the keyword fallback; 9 of the 10 tickets that must reach a human were escalated on the LLM path. |
| **[Document Layout Automator](projects/file-layout-automator/)** | C# · .NET 8 · WPF + console CLI | Turns CSV rows into fixed-width layout files. It rejects a value instead of truncating it, reports line, field and reason, and writes nothing while any row fails. The desktop app and the CLI share one runner. | 38 xunit tests, including golden tests that compare the committed `sample_output/` with the engine's output. `dotnet build -warnaserror` passes with 0 warnings. |
| **[Collections Aging SQL](projects/collections-aging-sql/)** | DuckDB SQL · thin Python harness | Ages every open invoice from the policy due date, assigns one escalating dunning stage, applies cash FIFO so surplus is unapplied and cannot read as money owed, and lists duplicate-payment candidate pairs. Unusable rows land in `rejected_rows.csv` with a reason, and the run stops if invoiced ≠ applied + outstanding. | 37 pytest tests, including golden tests that diff all seven committed output files against a fresh run (LF everywhere: the report matches on Windows too). Amount text that is not an integer literal is rejected, duplicated invoice or payment ids are rejected after their first occurrence, and conservation holds three identities: rows, invoice cents and every payment cent landing in exactly one bucket. Ruff, mypy and an 85% branch-coverage gate pass; the installed CLI reproduces `sample_output/` byte for byte. |
| **[Chargeback & Settlement Automation](projects/chargeback-settlement-design/)** (design case) | PostgreSQL · spec · Node test harness | A design, not a working system: the spec and the data model for a daily run that blocks chargebacks before it releases matching settlements, holds anything in doubt for a person and runs each action once through a unique action key. No application code. | 22 tests load the schema into an in-memory PostgreSQL (PGlite) and check its guarantees: a repeated action key is rejected, only rule N1 may release, the audit log rejects `UPDATE`, `DELETE` and `TRUNCATE`. Real concurrency and a PostgreSQL server are not tested. |

## Problem → root cause → solution → how it would be measured

### Reconciliation Engine

- **Problem.** An operations ledger (what was captured) and a processor's
  settlement file (what was paid out) should agree reference by reference.
  Double settlements, partial settlements, orphans and settled cancellations are
  easy to miss when the check is done by hand.
- **Root causes it is built around.** Lookups that do not aggregate per
  reference, IDs read as numbers (`00123` becomes `123`), amounts that fail to
  parse without warning (`1,250.00`), and one problem counted under two rules.
  The 16 edge cases found when reviewing v1.0.0 of this project are now
  regression tests: 15 run on both engines and one checks option validation.
- **Solution.** Every column is read as text and money as integer cents.
  Each side is aggregated per reference and joined one-to-one, and each
  reference gets one status by precedence. Seven rules explain the differences.
  Every row that cannot be used is written to `rejected_rows.csv` with a reason.
  Conservation checks stop the run with exit code 1, and `--fail-on-findings`
  returns exit code 2 for schedulers.
- **How it would be measured.** On real files, the measures would be: the share of
  references reconciled automatically, the share of findings that finance
  confirms, discrepancies found per period compared with the manual check, and
  the time from file arrival to a reviewed report. None of these has been
  measured, because there is no real data here.

### LLM Support Desk

- **Problem.** Payment claims arrive as free text. Refund and escalation
  decisions have to follow policy even when the model is wrong or manipulated.
- **Root cause it is built around.** Letting a model's answer drive a money
  decision directly. On the synthetic set, `llama3.2:1b` picks the right category
  13 times out of 23. In an earlier review run, a prompt injection turned a
  $4,800 fraud claim into "close ticket, no action".
- **Solution.** The ticket is sent to the model as data, and the answer must
  pass a JSON schema that keeps only whitelisted fields. Deterministic guardrails
  then set the final action: fraud wording, money above the first-line cap,
  low confidence and unauthorized charges all escalate, and no rule can lower an
  escalation. A keyword classifier takes over when Ollama is down. Decisions and
  metrics live in SQLite (`support-desk metrics`, `GET /api/metrics`).
- **How it would be measured.** On labeled real tickets, the measures would be:
  escalation recall, over-escalation, how often the rules override the model,
  agreement with the final human resolution, and time to first response. Today
  `support-desk eval` computes category agreement, escalation recall and
  over-escalation against labels, and the SQL metrics compute escalation and
  override rates from the decision log. Both run on synthetic data only. One
  miss is documented: TK-1016, a fraud described without fraud vocabulary and
  below the cap.

### Document Layout Automator

- **Problem.** Operators re-key or re-format files into rigid fixed-width
  layouts for downstream systems. One character too many shifts every field
  after it.
- **Root causes it is built around.** Padding without a length check (silent
  truncation or overflow), amounts with two valid spellings (`602` and
  `602.00`), non-ASCII characters silently written as `?`, and partial files
  that look complete.
- **Solution.** Layout profiles are declared in C#, and each accepted line is
  exactly the sum of the field widths. An oversized value rejects its row.
  Per-row errors are reported in Spanish with line, field and reason. The write
  is fail-closed and shared by the WPF app and a CLI (exit codes 0/1/2).
- **How it would be measured.** The measures would be: files blocked before
  upload, ingestion errors reported by the receiving system, and time per file
  compared with the manual process. None has been measured: both layout specs
  and all data are synthetic.

### Collections Aging SQL

- **Problem.** An open-invoice sheet has to say, per invoice, how much is still
  owed, how late it is, which reminder or final notice must go out, and
  whether that "double payment" is the same charge paid twice.
- **Root causes it is built around.** Amounts parsed loosely (an unparseable
  amount vanishing from the aging without a trace), cash applied out of order
  (surplus over the invoice total being read as money still owed), aging
  counted from the issue date instead of the due date, rejected rows
  disappearing between tools, and a duplicate rule that flags every pair in
  the book.
- **Solution.** Two CSVs go through one staging pass that reads everything as
  text and casts with `TRY_CAST`; unusable rows land in `rejected_rows.csv`
  with the first problem that hit them. Payments are applied FIFO in SQL and
  each applies only up to what the invoice owed; the surplus is unapplied cash
  in its own column. Buckets count days past the **due date** (current,
  1-30, 31-60, 61-90, 91-plus) and dunning stages only escalate
  (pre_dunning → D3 → D15 → D35 → D60). Duplicate candidates are pairs (same
  customer, same amount, ≤ 7 days) for a reviewer. Before any report is
  written, the runner checks two identities (rows and cents) and stops with
  exit 1 if either fails; `--fail-on-findings` returns exit 2 for schedulers.
  The row identity holds by construction and is kept as a regression guard;
  the cents identity catches over-application. The project README lists what
  the staging does not catch yet.
- **How it would be measured.** On real files, the measures would be: the
  share of open invoices aged automatically, dunning letters sent on the
  correct day, duplicate candidates confirmed over dismissed, and time from
  file arrival to a distributed call sheet. None of these has been measured,
  because there is no real data here.

### Chargeback & Settlement Automation (design case)

- **Problem.** Every morning an analyst downloads each bank's file from a
  portal with no API, reconciles it by hand against the core ledger, releases
  the settlements that match and blocks the balance of every merchant with a
  chargeback. The volume no longer fits in the morning.
- **Root causes it is built around.** Paying twice when a step is retried
  after a crash, releasing money to a merchant with a chargeback reported by
  another bank, a one-cent difference treated as a match, and no record of
  who did what.
- **Solution (designed, not built).** Six stages where only *execute* moves
  money, so the first four can run as a simulation. Ten rules with
  the precedence stop > block > hold > release. Blocks run before releases.
  Every action has a unique key, and an action left "in progress" by a crash
  is checked against the core ledger instead of being repeated. The folder
  holds the spec, the data model and the PostgreSQL schema.
- **How it would be measured.** In a parallel run next to the analyst: the
  share of movements decided the same way, chargebacks blocked before the
  deadline and releases repeated (must be zero). None has been measured,
  because only the schema exists.

## SQL in this repository

- **DuckDB** ([`projects/collections-aging-sql/src/aging_sql/sql/`](projects/collections-aging-sql/src/aging_sql/sql/)):
  `staging.sql` reads every column as text, casts with `TRY_CAST` and sends
  unusable rows to `rejected_rows.csv` through an ordered `CASE` (first
  problem wins). `t_applied` applies cash FIFO with a running
  `sum() OVER (PARTITION BY invoice_id ORDER BY paid_date, payment_id)` capped
  by what the invoice owed; `aging_buckets.sql` and `dunning_states.sql` read
  a `SET VARIABLE as_of` reference date, `duplicate_payment_candidates.sql`
  self-joins customer + amount + window, and `monthly_collections.sql` runs
  `LAG()` over an aggregated month per method. The runner checks the row and
  the cents identity before writing anything.
- **DuckDB** ([`reconciliation-engine/src/reconciliation/sql/`](projects/reconciliation-engine/src/reconciliation/sql/)):
  `matched.sql` aggregates each side with CTEs, spots repeated amounts with
  `count(*) OVER (PARTITION BY ...)`, joins with `FULL OUTER JOIN` and assigns
  the status with a `CASE`. There is one SQL file per rule, and
  `duplicate_charge_candidates.sql` solves a gaps-and-islands problem with
  `lag()` and a running `sum()` window. `tests/test_parity.py` requires the SQL
  engine and the pandas engine to return the same findings.
- **PostgreSQL** ([`chargeback-settlement-design/sql/schema.sql`](projects/chargeback-settlement-design/sql/schema.sql)):
  a schema only. A `UNIQUE` action key, partial unique indexes (one valid
  file per run), `CHECK` constraints that tie an outcome to its rule, an
  `UPDATE ... RETURNING` that takes an action once, and a statement trigger
  that makes the audit log append-only. Tested on PGlite, not on a server.
- **SQLite** ([`llm-support-desk/src/support_desk/store.py`](projects/llm-support-desk/src/support_desk/store.py)):
  the `decisions` table (the decision log) and `METRICS_SQL`: escalation,
  override and fallback rates, latency per source, and rules fired, counted with
  `json_each`.

## Repository-wide checks

- **CI** ([`.github/workflows/ci.yml`](.github/workflows/ci.yml)) runs on
  pushes to `main`, `feat/**`, `fix/**` and `chore/**`, and on pull requests to
  `main`:
  - reconciliation-engine, on pandas 2.x and 3.x: `pip install -e ".[dev]"`,
    ruff, mypy, pytest with an 85% coverage gate, and two smoke checks. The
    installed `reconcile` command must reproduce `sample_output/`, and the SQL
    engine must exit with code 2 when there are findings.
  - llm-support-desk: ruff, mypy and pytest with a 95% coverage gate.
  - collections-aging-sql: ruff, mypy and pytest with an 85% branch-coverage
    gate, and two smoke checks. The installed `collections-aging` command must
    reproduce `sample_output/`, and under `--fail-on-findings` it must exit
    with code 2 while findings exist.
  - file-layout-automator, on Windows: `dotnet build -warnaserror`,
    `dotnet test`, and a CLI smoke check (exit 0 on clean input; exit 1 and no
    file written on the planted bad rows).
  - chargeback-settlement-design: `npm ci` and `npm test` on Node 22 (22
    schema tests on PGlite; no database server).
- **Docker** ([`.github/workflows/docker.yml`](.github/workflows/docker.yml))
  builds the support desk's `test` stage, so the suite runs inside the image.
  It then starts the runtime image without Ollama and waits for its healthcheck
  to report `healthy`. On `main` it publishes the runtime image to GHCR.
- **Pre-commit** ([`.pre-commit-config.yaml`](.pre-commit-config.yaml)) runs
  ruff lint and format plus basic file hygiene.

## Background (context, not impact of these tools)

Before this portfolio I worked as a Billing Specialist at Central Transport
(Monterrey, Nov 2023 – Jul 2025). I processed 240+ bills of lading a day and
1,000+ invoices a month, with billing accuracy of 99%+ (figures from my CV).
That work is why these problems were chosen. These projects were built after
that role and were never used there, and no data, code or figure from it
appears in this repository.

The synthetic data uses Mexican retail payment rails as its setting: OXXO cash
payments, SPEI transfers and cards. The projects are not affiliated with any
company.

## How it was built

Built with the help of AI coding tools. Each project's README documents its
design decisions, how it is checked and its known limitations, and each
CHANGELOG records what changed between versions.

## Quick review

Tested on Python 3.12 (the only Python version CI runs) and the .NET 8 SDK
on Windows. Run each block from the repository root; the subshells keep the
`cd` local to its project.

```bash
# Reconciliation Engine
(cd projects/reconciliation-engine && pip install -e ".[dev]" && pytest && python run_reconciliation.py)

# LLM Support Desk (stdlib runtime; Ollama is optional, the keyword fallback runs without it)
(cd projects/llm-support-desk && pip install -e ".[dev]" && python -m pytest -q -p no:cacheprovider && support-desk eval --mode fallback)

# LLM Support Desk — one-command full deployment (start Ollama, pull the model, run the desk)
(cd projects/llm-support-desk && docker compose up --build)   # UI at http://localhost:8000

# Document Layout Automator (Windows)
(cd projects/file-layout-automator && dotnet build DocumentLayoutAutomator.sln && dotnet test tests)

# Collections Aging SQL
(cd projects/collections-aging-sql && pip install -e ".[dev]" && pytest && python run_collections_aging.py)

# Chargeback & Settlement Automation, design case (Node.js 20+; no database server)
(cd projects/chargeback-settlement-design && npm install && npm test)
```

You can review each project without building it. The reconciliation,
collections-aging and layout projects commit their real demo output under
`sample_output/`, and the reconciliation, support-desk and layout projects
commit screenshots taken from the current code.

## Layout

```
projects/reconciliation-engine/   Python · pandas · DuckDB SQL
projects/llm-support-desk/        Python · Ollama · SQLite · Docker
projects/file-layout-automator/   C# · .NET 8 · WPF + CLI
projects/collections-aging-sql/   DuckDB SQL · thin Python harness
projects/chargeback-settlement-design/  PostgreSQL schema · spec · Node tests (design case)
docs/executive-summary.md         one-page summary (docs/build_summary.py generates the .txt and .html; the .pdf is printed from the .html)
.github/workflows/                CI and Docker workflows
```

MIT licensed (see [LICENSE](LICENSE)).
