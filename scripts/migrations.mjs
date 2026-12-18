// Shared by the Next.js repos in ~/projects: keep this file identical across
// them so changes cherry-pick cleanly. Repo-specific values come from argv.
//
// Records which db/migrations/*.sql files have run in production, in a
// schema_migrations table beside the tables they change. Run it through
// scripts.sh, which supplies the app, database and DB_PASSWORD.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DIR = "db/migrations";
// The template's example. It ships in new repos but never runs in production.
const SAMPLE = "001_create_test_table.sql";

const [command, app, database, ...args] = process.argv.slice(2);

function fail(message) {
  console.error(`Error: ${message}`);
  process.exit(1);
}

function mysql(extraArgs, stdin = "ignore", stdout = "pipe") {
  if (!process.env.DB_PASSWORD) fail("DB_PASSWORD is not set.");
  return execFileSync(
    "mysql",
    [
      "-u",
      "evroca_user",
      `-p${process.env.DB_PASSWORD}`,
      ...extraArgs,
      database,
    ],
    { encoding: "utf8", stdio: [stdin, stdout, "inherit"] },
  );
}

const query = (sql) =>
  mysql(["--batch", "--skip-column-names", "-e", sql])
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split("\t"));

const quote = (value) => `'${value.replace(/[\\']/g, "\\$&")}'`;
const numberOf = (file) => Number(file.match(/^\d+/)[0]);
const prefixes = (files) => files.map((file) => file.match(/^\d+/)[0]);
const checksum = (file) =>
  createHash("sha256")
    .update(readFileSync(join(DIR, file)))
    .digest("hex");

function migrationFiles() {
  const files = readdirSync(DIR)
    .filter((file) => file.endsWith(".sql") && file !== SAMPLE)
    .sort();
  const unnumbered = files.filter((file) => !/^\d+_/.test(file));
  if (unnumbered.length) {
    fail(`expected NNN_name.sql in ${DIR}: ${unnumbered.join(", ")}`);
  }
  return files;
}

// Several repos share one production database, so every row carries its app.
function recorded() {
  if (!app || app === "something") {
    fail("set PRODUCTION_WEBSITE in scripts.sh to this site's own name.");
  }
  query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    app VARCHAR(64) NOT NULL,
    filename VARCHAR(191) NOT NULL,
    checksum CHAR(64) NOT NULL,
    git_commit VARCHAR(40) NOT NULL,
    started_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    applied_at TIMESTAMP NULL DEFAULT NULL,
    marked BOOLEAN NOT NULL DEFAULT FALSE,
    PRIMARY KEY (app, filename)
  )`);
  const rows = query(
    `SELECT filename, checksum, git_commit,
       COALESCE(DATE_FORMAT(applied_at, '%Y-%m-%d %H:%i'), ''), marked
     FROM schema_migrations WHERE app = ${quote(app)} ORDER BY filename`,
  );
  return new Map(
    rows.map(([file, sum, commit, appliedAt, marked]) => [
      file,
      { sum, commit, appliedAt, marked: marked === "1" },
    ]),
  );
}

// Resolves every argument before anything runs, so a typo in the last one
// can't leave the first ones applied.
function resolve(files, specs, { ranges = false } = {}) {
  const found = specs.flatMap((spec) => {
    const [, from, to] = spec.match(/^(\d+)(?:-(\d+))?$/) ?? [];
    if (!from || (to && !ranges)) fail(`unknown migration '${spec}'.`);
    const matches = files.filter((file) =>
      to
        ? numberOf(file) >= Number(from) && numberOf(file) <= Number(to)
        : numberOf(file) === Number(from),
    );
    if (!matches.length) fail(`no migration matching '${spec}'.`);
    if (!to && matches.length > 1) {
      fail(`${spec} matches ${matches.join(" and ")}. Renumber the new one.`);
    }
    return matches;
  });
  return [...new Set(found)];
}

function save(file, { marked }) {
  query(
    `INSERT INTO schema_migrations
       (app, filename, checksum, git_commit, applied_at, marked)
     VALUES (${[app, file, checksum(file), process.env.GIT_COMMIT || "unknown"]
       .map(quote)
       .join(", ")}, ${marked ? "NOW(), TRUE" : "NULL, FALSE"})
     ON DUPLICATE KEY UPDATE checksum = VALUES(checksum),
       git_commit = VALUES(git_commit), started_at = NOW(),
       applied_at = VALUES(applied_at), marked = VALUES(marked)`,
  );
}

function status() {
  const files = migrationFiles();
  const rows = recorded();
  const names = [...new Set([...files, ...rows.keys()])].sort();
  if (!names.length) console.log(`${app} has no migrations.`);
  const width = Math.max(...names.map((name) => name.length));
  for (const name of names) {
    const row = rows.get(name);
    const state = !row ? "PENDING" : row.appliedAt ? "applied" : "UNFINISHED";
    const notes = [];
    if (row?.appliedAt) {
      notes.push(
        row.marked
          ? `marked by hand ${row.appliedAt}`
          : `${row.appliedAt} at ${row.commit}`,
      );
    }
    if (row && !files.includes(name)) notes.push("file is gone or renamed");
    else if (row && row.sum !== checksum(name)) {
      notes.push("file changed since");
    }
    console.log(
      `${state.padEnd(10)}  ${name.padEnd(width)}  ${notes.join(", ")}`.trimEnd(),
    );
  }
}

// Takes the same arguments as `npm run deploy`: migrations named there are
// about to run, so only the others block it.
function check() {
  const files = migrationFiles();
  const named = resolve(
    files,
    args.filter((arg) => /^\d/.test(arg)),
  );
  if (!files.length) return;
  const targets = args.filter((arg) => !/^\d/.test(arg));
  const rows = recorded();
  const missing = files.filter(
    (file) => !named.includes(file) && !rows.get(file)?.appliedAt,
  );
  if (!missing.length) return;

  const unfinished = missing.filter((file) => rows.has(file));
  const pending = missing.filter((file) => !rows.has(file));
  const lines = ["Not deploying: production is missing migrations."];
  if (unfinished.length) {
    lines.push(
      "",
      "Started but never finished, so possibly half applied:",
      ...unfinished.map((file) => `  ${file}`),
      "Check the tables, then rerun with `npm run deploy-db <number>` or, if",
      "you completed it by hand, `npm run migrations-mark <number>`.",
    );
  }
  // Only a migration this script ran itself proves that higher numbers are new.
  // Below it, or with none yet, a pending one may have run before tracking
  // began. Rerunning that on live tables could destroy data, so never print a
  // command that would.
  const lastRun = Math.max(
    0,
    ...[...rows]
      .filter(([, row]) => !row.marked)
      .map(([file]) => numberOf(file)),
  );
  const unclear = pending.filter(
    (file) => numberOf(file) < lastRun || !lastRun,
  );
  const fresh = pending.filter((file) => !unclear.includes(file));
  if (unclear.length) {
    lines.push(
      "",
      "Not recorded, but may have run before migrations were tracked:",
      ...unclear.map((file) => `  ${file}`),
      "Check production for the tables or columns each one changes. Then:",
      "  Already there:             npm run migrations-mark <numbers>",
      "  Missing, or a new site:    npm run deploy-db <numbers>",
    );
  }
  if (fresh.length) {
    const run = files.filter(
      (file) => named.includes(file) || fresh.includes(file),
    );
    lines.push(
      "",
      "Pending:",
      ...fresh.map((file) => `  ${file}`),
      `To run them first:  npm run deploy ${[...prefixes(run), ...targets].join(" ")}`,
    );
  }
  lines.push(
    "",
    "To deploy anyway, set SKIP_MIGRATION_CHECK=1. Use it for a migration that",
    "has to wait for the new API, such as dropping a column.",
  );
  console.error(lines.join("\n"));
  process.exit(1);
}

function apply() {
  if (!args.length) fail("name the migrations to run, e.g. 010 011.");
  const files = resolve(migrationFiles(), args);
  const rows = recorded();
  const done = files.filter((file) => rows.get(file)?.appliedAt);
  if (done.length) fail(`already applied: ${done.join(", ")}`);

  for (const file of files) {
    console.log(`→ Applying migration: ${DIR}/${file}`);
    // Recorded before it runs: MariaDB can't roll back ALTER or CREATE, so one
    // that dies partway must not look as if it never started.
    save(file, { marked: false });
    const sql = openSync(join(DIR, file), "r");
    try {
      mysql([], sql, "inherit");
    } catch {
      fail(
        `${file} failed and may be half applied. Fix the cause, then rerun it or, if you complete it by hand, use \`npm run migrations-mark ${prefixes([file])[0]}\`.`,
      );
    } finally {
      closeSync(sql);
    }
    query(
      `UPDATE schema_migrations SET applied_at = NOW()
       WHERE app = ${quote(app)} AND filename = ${quote(file)}`,
    );
  }
}

function mark() {
  if (!args.length) fail("name the migrations to mark, e.g. 001-009 011.");
  const files = resolve(migrationFiles(), args, { ranges: true });
  const rows = recorded();
  for (const file of files) {
    if (rows.get(file)?.appliedAt) {
      console.log(`Already recorded: ${file}`);
    } else {
      save(file, { marked: true });
      console.log(`Marked as applied: ${file}`);
    }
  }
}

// Forgets a record, so the migration counts as pending again: for one marked by
// mistake or rolled back by hand. Looks in the records, not the directory, so
// it also clears one whose file is gone.
function unmark() {
  if (!args.length) fail("name the migrations to unmark, e.g. 010 011.");
  const rows = recorded();
  for (const file of resolve([...rows.keys()], args)) {
    query(
      `DELETE FROM schema_migrations
       WHERE app = ${quote(app)} AND filename = ${quote(file)}`,
    );
    console.log(`No longer recorded: ${file}`);
  }
}

const commands = { status, check, apply, mark, unmark };
if (!Object.hasOwn(commands, command)) fail(`unknown command '${command}'.`);
try {
  commands[command]();
} catch (error) {
  // mysql already printed why. Its arguments, which Node puts in the error
  // message, include the password.
  if (error.syscall?.startsWith("spawn"))
    fail(`can't run mysql: ${error.code}`);
  if (error.status === undefined) throw error;
  fail("the database query failed.");
}
