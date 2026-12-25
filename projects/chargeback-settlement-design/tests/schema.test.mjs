// Schema tests. They load sql/schema.sql into PGlite (PostgreSQL compiled to
// WebAssembly, in memory) and check the guarantees the design relies on.
// PGlite is a single connection, so nothing here proves behaviour under real
// concurrency: see "What is not tested" in the README.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

const schemaPath = fileURLToPath(new URL("../sql/schema.sql", import.meta.url));
const schemaSql = await readFile(schemaPath, "utf8");

/** A fresh database with the schema and two banks, one run each. */
async function freshDb() {
  const db = new PGlite();
  await db.exec(schemaSql);
  await db.exec("SET search_path TO reconciliation");
  await db.exec(`
    INSERT INTO banks (code, name) VALUES ('BANK_A', 'Bank A'), ('BANK_B', 'Bank B');
    INSERT INTO runs (bank_id, file_date, mode) VALUES (1, '2026-01-15', 'full'), (2, '2026-01-15', 'full');
    INSERT INTO files (run_id, origin, copy_path, sha256, status)
      VALUES (1, 'manual_upload', 'a.csv', repeat('a', 64), 'valid'),
             (2, 'manual_upload', 'b.csv', repeat('b', 64), 'valid');
  `);
  return db;
}

/** Inserts a movement and its decision; returns the decision id. */
async function decide(db, { run = 1, file = 1, row, type = "sale", ref, merchant = "M1", amount = "100.00", rule, outcome }) {
  const m = await db.query(
    `INSERT INTO movements (file_id, row_number, type, reference, merchant_id, amount, currency)
     VALUES ($1, $2, $3, $4, $5, $6, 'MXN') RETURNING movement_id`,
    [file, row, type, ref, merchant, amount],
  );
  const d = await db.query(
    `INSERT INTO decisions (run_id, movement_id, rule, outcome) VALUES ($1, $2, $3, $4) RETURNING decision_id`,
    [run, m.rows[0].movement_id, rule, outcome],
  );
  return d.rows[0].decision_id;
}

async function addAction(db, { key, decision, type, merchant = "M1", ref, amount = "100.00", owner = "executor", status = "pending" }) {
  return db.query(
    `INSERT INTO actions (action_key, decision_id, type, merchant_id, reference, amount, currency, owner, status)
     VALUES ($1, $2, $3, $4, $5, $6, 'MXN', $7, $8) RETURNING action_id`,
    [key, decision, type, merchant, ref, amount, owner, status],
  );
}

const CLAIM = `
  UPDATE actions
  SET status = 'in_progress', attempts = attempts + 1, updated_at = now()
  WHERE action_key = $1 AND owner = 'executor' AND status IN ('pending', 'failed')
  RETURNING action_id`;

// ---------------------------------------------------------------- runs, files

test("one run per bank and file date", async () => {
  const db = await freshDb();
  await assert.rejects(db.query(`INSERT INTO runs (bank_id, file_date, mode) VALUES (1, '2026-01-15', 'full')`));
  await db.query(`INSERT INTO runs (bank_id, file_date, mode) VALUES (1, '2026-01-16', 'full')`);
});

test("a stopped run must say why", async () => {
  const db = await freshDb();
  await assert.rejects(db.query(`UPDATE runs SET status = 'stopped' WHERE run_id = 1`));
  await db.query(`UPDATE runs SET status = 'stopped', stop_reason = 'N9: file from another date' WHERE run_id = 1`);
});

test("only one valid file per run", async () => {
  const db = await freshDb();
  await assert.rejects(
    db.query(`INSERT INTO files (run_id, origin, copy_path, sha256, status) VALUES (1, 'portal', 'a2.csv', repeat('c', 64), 'valid')`),
  );
});

test("the same content is not valid twice (N9)", async () => {
  const db = await freshDb();
  await db.query(`INSERT INTO runs (bank_id, file_date, mode) VALUES (1, '2026-01-16', 'full')`);
  await assert.rejects(
    db.query(`INSERT INTO files (run_id, origin, copy_path, sha256, status) VALUES (3, 'portal', 'again.csv', repeat('a', 64), 'valid')`),
  );
});

test("a rejected file must say why", async () => {
  const db = await freshDb();
  await assert.rejects(
    db.query(`INSERT INTO files (run_id, origin, copy_path, sha256, status) VALUES (1, 'portal', 'bad.csv', repeat('d', 64), 'rejected')`),
  );
});

// ------------------------------------------------------- movements, decisions

test("a sale needs reference, amount and currency", async () => {
  const db = await freshDb();
  await assert.rejects(
    db.query(`INSERT INTO movements (file_id, row_number, type, reference, amount, currency) VALUES (1, 1, 'sale', NULL, 100, 'MXN')`),
  );
});

test("a duplicated reference is stored, so N7 can see it", async () => {
  const db = await freshDb();
  await db.query(`INSERT INTO movements (file_id, row_number, type, reference, amount, currency) VALUES (1, 1, 'sale', 'REF1', 100, 'MXN')`);
  await db.query(`INSERT INTO movements (file_id, row_number, type, reference, amount, currency) VALUES (1, 2, 'sale', 'REF1', 100, 'MXN')`);
  const r = await db.query(`SELECT count(*)::int AS n FROM movements WHERE reference = 'REF1'`);
  assert.equal(r.rows[0].n, 2);
});

test("amounts keep every cent: 100.00 is not 100.01 (AC-02)", async () => {
  const db = await freshDb();
  const r = await db.query(`SELECT 100.00::numeric(18,2) = 100.01::numeric(18,2) AS same, (0.1::numeric(18,2) + 0.2::numeric(18,2))::text AS sum`);
  assert.equal(r.rows[0].same, false);
  assert.equal(r.rows[0].sum, "0.30");
});

test("only rule N1 may release", async () => {
  const db = await freshDb();
  await assert.rejects(decide(db, { row: 1, ref: "REF1", rule: "N4", outcome: "release" }));
  await decide(db, { row: 2, ref: "REF2", rule: "N1", outcome: "release" });
});

test("only rule N2 may block", async () => {
  const db = await freshDb();
  await assert.rejects(decide(db, { row: 1, ref: "REF1", rule: "N3", outcome: "block" }));
  await decide(db, { row: 2, type: "chargeback", ref: "REF2", rule: "N2", outcome: "block" });
});

test("one decision per movement", async () => {
  const db = await freshDb();
  await decide(db, { row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await assert.rejects(db.query(`INSERT INTO decisions (run_id, movement_id, rule, outcome) VALUES (1, 1, 'N4', 'hold')`));
});

// -------------------------------------------------------------------- actions

test("the same action key is rejected the second time (I3)", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await addAction(db, { key: "BANK_A|2026-01-15|release|REF1", decision: d, type: "release", ref: "REF1" });
  await assert.rejects(addAction(db, { key: "BANK_A|2026-01-15|release|REF1", decision: d, type: "release", ref: "REF1" }));
});

test("the same reference from two banks gets two action keys (AC-09)", async () => {
  const db = await freshDb();
  const a = await decide(db, { run: 1, file: 1, row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  const b = await decide(db, { run: 2, file: 2, row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await addAction(db, { key: "BANK_A|2026-01-15|release|REF1", decision: a, type: "release", ref: "REF1" });
  await addAction(db, { key: "BANK_B|2026-01-15|release|REF1", decision: b, type: "release", ref: "REF1" });
  const r = await db.query(`SELECT count(*)::int AS n FROM actions WHERE reference = 'REF1'`);
  assert.equal(r.rows[0].n, 2);
});

test("an action amount must be positive", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await assert.rejects(addAction(db, { key: "K1", decision: d, type: "release", ref: "REF1", amount: "0.00" }));
});

test("a release cannot be handed to a person", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await assert.rejects(addAction(db, { key: "K1", decision: d, type: "release", ref: "REF1", owner: "person" }));
});

test("taking an action works once; the second attempt gets no row (AC-06, one connection)", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, ref: "REF1", rule: "N1", outcome: "release" });
  await addAction(db, { key: "K1", decision: d, type: "release", ref: "REF1" });
  const first = await db.query(CLAIM, ["K1"]);
  const second = await db.query(CLAIM, ["K1"]);
  assert.equal(first.rows.length, 1);
  assert.equal(second.rows.length, 0);
  const r = await db.query(`SELECT status, attempts FROM actions WHERE action_key = 'K1'`);
  assert.deepEqual(r.rows[0], { status: "in_progress", attempts: 1 });
});

test("a failed action can be taken again; a done one cannot", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, type: "chargeback", ref: "REF1", rule: "N2", outcome: "block" });
  await addAction(db, { key: "K1", decision: d, type: "block", ref: "REF1", status: "failed" });
  assert.equal((await db.query(CLAIM, ["K1"])).rows.length, 1);
  await db.query(`UPDATE actions SET status = 'done' WHERE action_key = 'K1'`);
  assert.equal((await db.query(CLAIM, ["K1"])).rows.length, 0);
});

test("the executor does not take a block that belongs to a person (I5)", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, type: "chargeback", ref: "REF1", rule: "N2", outcome: "block" });
  await addAction(db, { key: "K1", decision: d, type: "block", ref: "REF1", owner: "person" });
  assert.equal((await db.query(CLAIM, ["K1"])).rows.length, 0);
});

test("an open chargeback with one bank is seen from any bank, until the dispute closes (N3)", async () => {
  const db = await freshDb();
  const d = await decide(db, { run: 2, file: 2, row: 1, type: "chargeback", ref: "REF9", merchant: "M7", rule: "N2", outcome: "block" });
  await addAction(db, { key: "BANK_B|2026-01-15|block|REF9", decision: d, type: "block", merchant: "M7", ref: "REF9" });
  const open = `SELECT EXISTS (SELECT 1 FROM actions WHERE merchant_id = $1 AND type = 'block' AND dispute_closed_at IS NULL) AS open`;
  assert.equal((await db.query(open, ["M7"])).rows[0].open, true);
  assert.equal((await db.query(open, ["M1"])).rows[0].open, false);
  await db.query(`UPDATE actions SET dispute_closed_at = now() WHERE merchant_id = 'M7'`);
  assert.equal((await db.query(open, ["M7"])).rows[0].open, false);
});

test("the manual block list shows pending blocks owned by a person, largest first", async () => {
  const db = await freshDb();
  const rows = [
    { row: 1, ref: "R1", amount: "50.00", owner: "person", status: "pending" },
    { row: 2, ref: "R2", amount: "900.00", owner: "person", status: "failed" },
    { row: 3, ref: "R3", amount: "700.00", owner: "person", status: "done" },
    { row: 4, ref: "R4", amount: "999.00", owner: "executor", status: "pending" },
  ];
  for (const x of rows) {
    const d = await decide(db, { row: x.row, type: "chargeback", ref: x.ref, amount: x.amount, rule: "N2", outcome: "block" });
    await addAction(db, { key: `K${x.row}`, decision: d, type: "block", ref: x.ref, amount: x.amount, owner: x.owner, status: x.status });
  }
  const r = await db.query(`SELECT reference FROM manual_block_list`);
  assert.deepEqual(r.rows.map((x) => x.reference), ["R2", "R1"]);
});

// ----------------------------------------------------- exceptions, audit log

test("an exception is resolved completely or not at all", async () => {
  const db = await freshDb();
  const d = await decide(db, { row: 1, ref: "REF1", rule: "N4", outcome: "hold" });
  await db.query(`INSERT INTO exceptions (decision_id, reason) VALUES ($1, 'amount differs')`, [d]);
  await assert.rejects(db.query(`UPDATE exceptions SET resolution = 'release' WHERE decision_id = $1`, [d]));
  await db.query(`UPDATE exceptions SET resolution = 'keep_held', resolved_by = 'analyst', resolved_at = now() WHERE decision_id = $1`, [d]);
});

test("the audit log accepts new lines and rejects UPDATE, DELETE and TRUNCATE (I6)", async () => {
  const db = await freshDb();
  await db.query(`INSERT INTO audit_log (run_id, action_key, actor, what, why, result) VALUES (1, 'K1', 'svc-executor', 'release', 'N1', 'done')`);
  await assert.rejects(db.query(`UPDATE audit_log SET result = 'edited'`), /append-only/);
  await assert.rejects(db.query(`DELETE FROM audit_log`), /append-only/);
  await assert.rejects(db.query(`TRUNCATE audit_log`), /append-only/);
  const r = await db.query(`SELECT count(*)::int AS n, min(result) AS result FROM audit_log`);
  assert.deepEqual(r.rows[0], { n: 1, result: "done" });
});
