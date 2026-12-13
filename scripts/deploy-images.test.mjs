import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./deploy-images.mjs", import.meta.url));

function setup(t) {
  const cwd = mkdtempSync(join(tmpdir(), "deploy-images-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const write = (file, contents = file) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), contents);
  };
  const read = (file) => readFileSync(join(cwd, file), "utf8").trim();
  const remove = (file) => rmSync(join(cwd, file));
  const build = () => {
    cpSync(join(cwd, "public"), join(cwd, "out"), { recursive: true });
    write("out/index.html", "new build");
  };
  const sync = (env = {}) => {
    const result = spawnSync(process.execPath, [script, "site"], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, DEPLOYED_COMMIT: undefined, ...env },
    });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const commit = () => {
    git("add", "public");
    git("commit", "-qm", "Website changes");
    return git("rev-parse", "HEAD");
  };

  git("init", "-q");
  git("config", "user.email", "deploy@example.com");
  git("config", "user.name", "Deploy test");
  git("config", "commit.gpgsign", "false");
  write("public/images/logo.png");
  for (const name of ["a", "b", "c", "unused"])
    write(`public/images/picnic/${name}.webp`);
  const base = commit();
  cpSync(join(cwd, "public"), join(cwd, "site"), { recursive: true });
  // A hex string that isn't a commit must not be mistaken for the build tag.
  write(
    "site/index.html",
    `<p>deadbeef</p><footer></footer><span>${base.slice(0, 8)}</span>`,
  );
  return { cwd, git, write, read, remove, build, sync, commit, base };
}

test("one deploy publishes PR and production image edits and commits only the production changes", (t) => {
  const { cwd, git, write, read, remove, build, sync, commit } = setup(t);
  for (const name of ["one", "two", "three"])
    write(`public/images/new page/${name}.webp`);
  remove("public/images/picnic/unused.webp");
  const pr = commit();
  write("other.txt");
  git("add", "other.txt");
  build();
  for (const name of ["a", "b", "c"]) remove(`site/images/picnic/${name}.webp`);
  for (const name of ["d", "e"])
    write(`site/images/picnic/upload-${name}.webp`, name);
  sync();
  assert.equal(read("site/index.html"), "new build");
  assert.equal(git("rev-parse", "HEAD^"), pr);
  assert.equal(git("diff", "--cached", "--name-only"), "other.txt");
  assert.equal(git("status", "--porcelain", "--", "public/images"), "");
  assert.deepEqual(
    git("diff", "--name-status", "--no-renames", pr, "HEAD").split("\n"),
    [
      "D\tpublic/images/picnic/a.webp",
      "D\tpublic/images/picnic/b.webp",
      "D\tpublic/images/picnic/c.webp",
      "A\tpublic/images/picnic/upload-d.webp",
      "A\tpublic/images/picnic/upload-e.webp",
    ],
  );
  for (const root of ["public/images", "site/images"]) {
    for (const name of ["one", "two", "three"])
      assert.equal(
        read(`${root}/new page/${name}.webp`),
        `public/images/new page/${name}.webp`,
      );
    for (const name of ["a", "b", "c", "unused"])
      assert.ok(!existsSync(join(cwd, root, "picnic", `${name}.webp`)));
    for (const name of ["d", "e"])
      assert.equal(read(`${root}/picnic/upload-${name}.webp`), name);
  }

  const synced = git("rev-parse", "HEAD");
  assert.equal(read("site.image-commit"), synced);
  build();
  sync();
  assert.equal(git("rev-parse", "HEAD"), synced);
  remove("site/images/picnic/upload-d.webp");
  build();
  sync();
  assert.ok(!existsSync(join(cwd, "public/images/picnic/upload-d.webp")));
});

test("conflicts abort before changing the checkout or the live site", (t) => {
  const { git, write, read, remove, build, sync, commit } = setup(t);
  write("public/images/picnic/a.webp", "replacement");
  write("public/images/picnic/b.webp", "PR");
  const pr = commit();
  build();
  remove("site/images/picnic/a.webp");
  write("site/images/picnic/b.webp", "admin");
  write("site/images/picnic/upload-d.webp");
  assert.throws(
    () => sync(),
    /Conflicting changes.*\npicnic\/a.webp\npicnic\/b.webp/,
  );
  assert.equal(read("site/images/picnic/b.webp"), "admin");
  assert.match(read("site/index.html"), /footer/);
  assert.equal(git("rev-parse", "HEAD"), pr);
  assert.equal(git("status", "--porcelain", "--", "public/images"), "");
});

test("missing baseline requires an explicit commit and local image edits are protected", (t) => {
  const { write, read, remove, build, sync, base } = setup(t);
  write("site/index.html", "old build");
  build();
  assert.throws(() => sync(), /DEPLOYED_COMMIT/);
  write("public/images/unsaved.webp");
  assert.throws(() => sync({ DEPLOYED_COMMIT: base }), /Commit or stash/);
  remove("public/images/unsaved.webp");
  sync({ DEPLOYED_COMMIT: base });
  assert.equal(read("site.image-commit"), base);
});

test("an incomplete export leaves the previous site intact", (t) => {
  const { build, remove, read, sync } = setup(t);
  build();
  remove("out/images/logo.png");
  assert.throws(() => sync(), /export is incomplete/);
  assert.equal(read("site/images/logo.png"), "public/images/logo.png");
  assert.match(read("site/index.html"), /footer/);
});

test("the first deploy of a new site establishes its baseline without a commit", (t) => {
  const { cwd, git, build, sync, read, base } = setup(t);
  rmSync(join(cwd, "site"), { recursive: true });
  build();
  sync();
  assert.equal(read("site.image-commit"), base);
  assert.equal(git("rev-parse", "HEAD"), base);
});

test("deploy uses the deployed commit across multiple PRs and skips identical edits", (t) => {
  const { cwd, git, write, read, remove, build, sync, commit } = setup(t);
  write("public/images/new page/hero.webp", "PR addition");
  remove("public/images/picnic/unused.webp");
  commit();
  write("public/images/picnic/a.webp", "same edit");
  write("site/images/picnic/a.webp", "same edit");
  const pr = commit();

  write("site/images/picnic/upload-new.webp", "admin upload");
  remove("site/images/picnic/b.webp");
  build();
  sync();

  for (const root of ["public/images", "site/images"]) {
    assert.equal(read(`${root}/new page/hero.webp`), "PR addition");
    assert.equal(read(`${root}/picnic/a.webp`), "same edit");
    assert.equal(read(`${root}/picnic/upload-new.webp`), "admin upload");
    assert.ok(!existsSync(join(cwd, root, "picnic/unused.webp")));
    assert.ok(!existsSync(join(cwd, root, "picnic/b.webp")));
  }
  assert.equal(git("rev-parse", "HEAD^"), pr);
  assert.deepEqual(
    git("show", "--name-status", "--format=", "HEAD").split("\n"),
    [
      "D\tpublic/images/picnic/b.webp",
      "A\tpublic/images/picnic/upload-new.webp",
    ],
  );
});

test("a repo with no images adopts uploads from a site without a build tag", (t) => {
  const { cwd, git, write, read, build, sync, commit, base } = setup(t);
  git("rm", "-rq", "public/images");
  write("public/robots.txt");
  const empty = commit();
  rmSync(join(cwd, "site"), { recursive: true });
  build();
  sync();
  assert.equal(read("site.image-commit"), empty);
  assert.equal(git("rev-parse", "HEAD"), empty);

  write("site/images/upload.webp", "admin upload");
  build();
  sync();
  assert.equal(read("public/images/upload.webp"), "admin upload");
  assert.equal(read("site/images/upload.webp"), "admin upload");
  assert.equal(git("rev-parse", "HEAD^"), empty);
  assert.notEqual(empty, base);

  rmSync(join(cwd, "site.image-commit"));
  write("site/index.html", "no tag");
  build();
  assert.throws(() => sync(), /DEPLOYED_COMMIT/);
});

test("the marker stays out of the web root and DEPLOYED_COMMIT replaces a lost one", (t) => {
  const { cwd, write, read, remove, build, sync, base } = setup(t);
  build();
  sync();
  assert.ok(!existsSync(join(cwd, "site/.image-commit")));
  write("site.image-commit", "0123456789abcdef0123456789abcdef01234567");
  remove("site/images/picnic/a.webp");
  build();
  assert.throws(() => sync(), /DEPLOYED_COMMIT/);
  sync({ DEPLOYED_COMMIT: base });
  assert.ok(!existsSync(join(cwd, "public/images/picnic/a.webp")));
});

test("deleting a whole folder on the live site removes it from the checkout", (t) => {
  const { cwd, git, build, sync } = setup(t);
  rmSync(join(cwd, "site/images/picnic"), { recursive: true });
  build();
  sync();
  assert.ok(!existsSync(join(cwd, "public/images/picnic")));
  assert.ok(!existsSync(join(cwd, "site/images/picnic")));
  assert.deepEqual(
    git("show", "--name-status", "--format=", "HEAD").split("\n"),
    [
      "D\tpublic/images/picnic/a.webp",
      "D\tpublic/images/picnic/b.webp",
      "D\tpublic/images/picnic/c.webp",
      "D\tpublic/images/picnic/unused.webp",
    ],
  );
});
