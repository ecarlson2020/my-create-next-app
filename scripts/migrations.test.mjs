import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./migrations.mjs", import.meta.url));

// Stands in for the mysql client: keeps schema_migrations in rows.json and logs
// each migration piped to it. SQL containing BROKEN fails.
const FAKE_MYSQL = `#!${process.execPath}
const fs = require("node:fs");
const rows = fs.existsSync("rows.json") ? JSON.parse(fs.readFileSync("rows.json")) : {};
const at = process.argv.indexOf("-e");
if (at === -1) {
  const sql = fs.readFileSync(0, "utf8");
  if (sql.includes("BROKEN")) process.exit(1);
  fs.appendFileSync("ran.log", sql + "\\n");
} else {
  const sql = process.argv[at + 1];
  const values = [...sql.matchAll(/'([^']*)'/g)].map((m) => m[1]);
  if (sql.startsWith("INSERT")) {
    const [app, file, sum, commit] = values;
    const marked = sql.includes("NOW(), TRUE");
    rows[app + "/" + file] = [file, sum, commit, marked ? "2026-01-02 03:04" : "", marked ? "1" : "0"];
  } else if (sql.startsWith("UPDATE")) {
    rows[values.join("/")][3] = "2026-01-02 03:04";
  } else if (sql.startsWith("DELETE")) {
    delete rows[values.join("/")];
  } else if (sql.startsWith("SELECT")) {
    const app = sql.match(/app = '([^']*)'/)[1];
    for (const [key, row] of Object.entries(rows))
      if (key.startsWith(app + "/")) console.log(row.join("\\t"));
  }
  fs.writeFileSync("rows.json", JSON.stringify(rows));
}
`;

function setup(t, names = ["001_a", "002_b", "003_c"]) {
  const cwd = mkdtempSync(join(tmpdir(), "migrations-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, "bin"));
  mkdirSync(join(cwd, "db/migrations"), { recursive: true });
  writeFileSync(join(cwd, "bin/mysql"), FAKE_MYSQL);
  chmodSync(join(cwd, "bin/mysql"), 0o755);
  const write = (name, sql = name) =>
    writeFileSync(join(cwd, `db/migrations/${name}.sql`), sql);
  const remove = (name) => rmSync(join(cwd, `db/migrations/${name}.sql`));
  names.forEach((name) => write(name));

  const runAs = (app, command, ...args) => {
    const result = spawnSync(
      process.execPath,
      [script, command, app, "db", ...args],
      {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${join(cwd, "bin")}${delimiter}${process.env.PATH}`,
          DB_PASSWORD: "hunter2",
          GIT_COMMIT: "abc1234",
        },
      },
    );
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /hunter2/);
    return { ok: result.status === 0, output };
  };
  const ran = () => {
    const log = join(cwd, "ran.log");
    return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  };
  const run = (...args) => runAs("site", ...args);
  return { runAs, run, ran, write, remove };
}

test("records what it applies and refuses to run it again", (t) => {
  const { run, ran } = setup(t);
  assert.ok(run("apply", "001", "2").ok);
  assert.deepEqual(ran(), ["001_a", "002_b"]);

  const { output } = run("status");
  assert.match(output, /applied +001_a\.sql +2026-01-02 03:04 at abc1234\n/);
  assert.match(output, /PENDING +003_c\.sql\n/);

  const again = run("apply", "003", "001");
  assert.ok(!again.ok);
  assert.match(again.output, /already applied: 001_a\.sql/);
  assert.equal(ran().length, 2);
});

test("validates every number before running any", (t) => {
  const { run, ran } = setup(t);
  assert.match(run("apply", "001", "009").output, /no migration matching/);
  assert.match(run("apply", "001-003").output, /unknown migration/);
  assert.match(run("apply").output, /name the migrations/);
  assert.deepEqual(ran(), []);
});

test("refuses a number two files share", (t) => {
  const { run, ran } = setup(t, ["001_a", "001_b"]);
  assert.match(run("apply", "001").output, /001_a\.sql and 001_b\.sql/);
  assert.deepEqual(ran(), []);
});

test("a failed migration stays unfinished until it is rerun", (t) => {
  const { run, ran, write } = setup(t);
  write("002_b", "BROKEN");
  assert.ok(!run("apply", "001", "002", "003").ok);
  assert.deepEqual(ran(), ["001_a"]);
  assert.match(run("status").output, /UNFINISHED +002_b\.sql/);
  assert.match(run("check", "003", "api").output, /half applied:\n +002_b/);

  write("002_b", "fixed");
  assert.ok(run("apply", "002", "003").ok);
  assert.ok(run("check", "api", "ui").ok);
});

test("marks ranges as applied without running them", (t) => {
  const { run, ran } = setup(t, ["001_a", "003_c", "004_d"]);
  assert.ok(run("mark", "001-003").ok);
  assert.deepEqual(ran(), []);
  const { output } = run("status");
  assert.match(output, /applied +003_c\.sql +marked by hand/);
  assert.match(output, /PENDING +004_d/);
});

test("marking leaves the record of a real run alone", (t) => {
  const { run } = setup(t);
  run("apply", "001");
  assert.match(run("mark", "001-002").output, /Already recorded: 001_a/);
  assert.match(run("status").output, /001_a\.sql +2026-01-02 03:04 at abc1234/);
});

test("check blocks on pending migrations the deploy doesn't name", (t) => {
  const { run } = setup(t);
  run("apply", "001");
  const blocked = run("check", "003", "api");
  assert.ok(!blocked.ok);
  assert.match(blocked.output, /Pending:\n +002_b\.sql\n/);
  assert.match(blocked.output, /npm run deploy 002 003 api\n/);
  assert.ok(run("check", "002", "003", "api", "ui").ok);
});

test("check never offers to run ones that may predate tracking", (t) => {
  const { run } = setup(t, ["001_a", "002_b", "003_c", "004_d"]);
  const offered = /npm run deploy \d/;
  const unclear = /may have run before[^\n]*\n +001_a\.sql\n +002_b\.sql\n/;
  const none = run("check", "api", "ui");
  assert.ok(!none.ok);
  assert.match(none.output, unclear);
  assert.doesNotMatch(none.output, offered);

  run("mark", "001");
  assert.doesNotMatch(run("check", "api").output, offered);
  run("unmark", "001");

  run("apply", "003");
  const { output } = run("check", "api");
  assert.match(output, unclear);
  assert.match(output, /Pending:\n +004_d\.sql\n.*npm run deploy 004 api\n/);
});

test("unmark makes a migration pending again", (t) => {
  const { run, ran, remove } = setup(t);
  run("mark", "001-003");
  assert.ok(run("unmark", "002").ok);
  assert.match(run("status").output, /PENDING +002_b/);
  assert.ok(run("apply", "002").ok);
  assert.deepEqual(ran(), ["002_b"]);

  remove("003_c");
  assert.ok(run("unmark", "003").ok);
  assert.doesNotMatch(run("status").output, /003_c/);
  assert.ok(!run("unmark", "003").ok);
  assert.match(run("unmark", "001-002").output, /unknown migration/);
});

test("status notes edited and renamed files", (t) => {
  const { run, write, remove } = setup(t);
  run("mark", "001-003");
  write("002_b", "edited");
  remove("003_c");
  const { output } = run("status");
  assert.match(output, /002_b\.sql .*file changed since/);
  assert.match(output, /003_c\.sql .*file is gone or renamed/);
});

test("apps sharing a database don't see each other's records", (t) => {
  const { run, runAs } = setup(t);
  runAs("other", "mark", "001-003");
  assert.match(run("status").output, /PENDING +001_a/);
});

test("ignores the template sample and rejects the template's name", (t) => {
  const { runAs, write } = setup(t, ["001_create_test_table"]);
  assert.ok(runAs("something", "check", "api", "ui").ok);
  write("002_real");
  const { ok, output } = runAs("something", "check", "api", "ui");
  assert.ok(!ok);
  assert.match(output, /set PRODUCTION_WEBSITE/);
});
