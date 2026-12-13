// Shared by the Next.js repos in ~/projects: keep this file identical across
// them so changes cherry-pick cleanly. Repo-specific values come from argv.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [site] = process.argv.slice(2);
if (!site) throw new Error("Expected the production site directory.");

const IMAGES = "public/images";
// Beside the web root, not in it, so the public can't fetch it.
const marker = `${site}.image-commit`;
const git = (...args) =>
  execFileSync("git", ["--literal-pathspecs", ...args], { encoding: "utf8" });
const EMPTY_TREE = git("hash-object", "-t", "tree", "/dev/null").trim();

// Resolves a tree, or the empty tree when the path doesn't exist (a repo or
// site with no images yet).
function tree(spec, run = git) {
  try {
    const id = run("rev-parse", "--verify", "--quiet", spec).trim();
    return run("cat-file", "-t", id).trim() === "tree" ? id : EMPTY_TREE;
  } catch {
    return EMPTY_TREE;
  }
}

function verifiedCommit(hash) {
  try {
    return git("rev-parse", "--verify", "--quiet", `${hash}^{commit}`).trim();
  } catch {
    return null;
  }
}

// Older builds have no marker, only the short hash a BuildTag renders as the
// text of an element. Accept it when exactly one such hash is a commit here.
function buildTagCommit() {
  const index = join(site, "index.html");
  if (!existsSync(index)) return null;
  const hashes = readFileSync(index, "utf8").matchAll(/>([a-f0-9]{7,40})</g);
  const commits = new Set(
    [...hashes].map(([, hash]) => verifiedCommit(hash)).filter(Boolean),
  );
  return commits.size === 1 ? [...commits][0] : null;
}

function deployedCommit() {
  // DEPLOYED_COMMIT wins so it can replace a marker naming a lost commit.
  const hash =
    process.env.DEPLOYED_COMMIT ??
    (existsSync(marker) ? readFileSync(marker, "utf8").trim() : undefined);
  const commit = hash
    ? /^[a-f0-9]{7,40}$/.test(hash) && verifiedCommit(hash)
    : buildTagCommit();
  if (!commit) {
    throw new Error(
      "Set DEPLOYED_COMMIT to the last deployed UI commit and retry.",
    );
  }
  return commit;
}

// A temporary Git index lets us compare a directory with a commit or restore
// files into the export without disturbing anything staged in the checkout.
function withIndex(root, action) {
  const temp = mkdtempSync(join(tmpdir(), "deploy-images-"));
  const run = (...args) =>
    execFileSync("git", [`--work-tree=${root}`, ...args], {
      env: { ...process.env, GIT_INDEX_FILE: join(temp, "index") },
      encoding: "utf8",
    }).trim();
  try {
    return action(run);
  } finally {
    rmSync(temp, { recursive: true });
  }
}

function snapshot(root) {
  if (!existsSync(join(root, "images"))) return EMPTY_TREE;
  return withIndex(root, (run) => {
    run("add", "-Af", "--", "images", ":(exclude)**/.DS_Store");
    return tree(`${run("write-tree")}:images`, run);
  });
}

function changedPaths(from, to, paths = []) {
  return git(
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    from,
    to,
    "--",
    ...paths,
  )
    .split("\0")
    .filter(Boolean);
}

function liveChanges(live, checkout) {
  const base = tree(`${deployedCommit()}:${IMAGES}`);
  // Only production edits since the deployed commit are candidates. Ignore
  // identical changes and refuse to overwrite a different edit in the PR.
  const changes = changedPaths(base, live);
  if (!changes.length) return [];
  const paths = changedPaths(live, checkout, changes);
  if (!paths.length) return [];
  const conflicts = changedPaths(base, checkout, paths);
  if (conflicts.length) {
    throw new Error(
      `Conflicting changes in Git and production:\n${conflicts.join("\n")}`,
    );
  }
  for (const name of paths) {
    // A deleted image, or a whole deleted folder, has nothing left to stat.
    const stat = lstatSync(join(site, "images", name), {
      throwIfNoEntry: false,
    });
    if (
      stat?.isSymbolicLink() ||
      !/\.(webp|jpe?g|png|gif|avif|svg|ico)$/i.test(name)
    ) {
      throw new Error(`Unexpected production image change: ${name}`);
    }
  }
  return paths;
}

function applyChanges(root) {
  if (!paths.length) return;
  const images = join(root, "images");
  mkdirSync(images, { recursive: true });
  withIndex(images, (run) => {
    // Start with the checkout so restore also removes deleted images.
    run("read-tree", checkout);
    run(
      "--literal-pathspecs",
      "restore",
      `--source=${live}`,
      "--worktree",
      "--",
      ...paths,
    );
  });
}

// Like mv: rename(2) can't cross filesystems, so copy beside the target
// first, then swap it in with a rename on the target's own filesystem.
function move(from, to) {
  try {
    renameSync(from, to);
  } catch (error) {
    if (error.code !== "EXDEV") throw error;
    const staging = mkdtempSync(`${to}.incoming-`);
    try {
      cpSync(from, staging, { recursive: true, verbatimSymlinks: true });
      chmodSync(staging, statSync(from).mode);
      renameSync(staging, to);
    } catch (copyError) {
      rmSync(staging, { recursive: true, force: true });
      throw copyError;
    }
    rmSync(from, { recursive: true });
  }
}

function publish(live) {
  if (!live) return move("out", site);
  const previous = mkdtempSync(`${site}.previous-`);
  renameSync(site, previous);
  try {
    move("out", site);
  } catch (error) {
    renameSync(previous, site);
    throw error;
  }
  if (snapshot(previous) !== live) {
    throw new Error(
      `Images changed during publication. New site is live. Reconcile images from ${previous} before continuing.`,
    );
  }
  rmSync(previous, { recursive: true });
}

if (git("status", "--porcelain", "--untracked-files=all", "--", IMAGES)) {
  throw new Error(`Commit or stash local ${IMAGES} changes before syncing.`);
}

// The status check above means the index matches HEAD for the images.
const checkout = tree(`HEAD:${IMAGES}`);
const live = existsSync(site) ? snapshot(site) : null;
const paths = live ? liveChanges(live, checkout) : [];

if (!existsSync("out/index.html") || snapshot("out") !== checkout) {
  throw new Error("The export is incomplete. Rebuild before deploying.");
}
applyChanges("out");
publish(live);

applyChanges("public");
if (paths.length) {
  const files = paths.map((name) => join(IMAGES, name));
  git("add", "-A", "--", ...files);
  console.log(
    git("commit", "--only", "-m", "Sync production images", "--", ...files),
  );
}
writeFileSync(marker, git("rev-parse", "HEAD"));
