#!/usr/bin/env node
// Regenerates each nested repo's own package-lock.json the way the repo's CI sees it: standalone (no workspace), with
// @dmitra088/* resolved from GitHub Packages. The workspace root links the kits locally, so the root lockfile is
// useless to the repos' CI; each repo commits its own lockfile instead. Inside each repo this runs:
//   npm install --package-lock-only --workspaces=false --ignore-scripts
// (--workspaces=false stops npm from walking up to the workspace root; node_modules is not touched).

import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  DEPENDENCY_FIELDS,
  NESTED_REPOS,
  ROOT,
  cli,
  heading,
  info,
  npm,
  npmVersion,
  readJson,
  readPackageJson,
  rel,
  repoDir,
  resolveNodeAuthToken,
  runMain,
  selectRepos,
  warn,
} from "./lib/common.mjs";

const usage = `
Usage: node scripts/lock-sync.mjs [--dry-run] [--only <repo,...>] [--fresh]

Runs, inside each nested repo:
  npm install --package-lock-only --workspaces=false --ignore-scripts --no-audit --no-fund
so its package-lock.json resolves @dmitra088/* from GitHub Packages, as CI's "npm ci" will.

NODE_AUTH_TOKEN must be able to read the @dmitra088 packages. If it isn't set, the output of
"gh auth token" is used (the gh token has read:packages). The token is never printed.
A repo without its own .npmrc mapping @dmitra088 borrows the workspace .npmrc (--userconfig).

Options:
  --dry-run        Print what would run; change nothing.
  --only <list>    Comma-separated repos (e.g. "storefront,checkout" or "web-kit").
  --fresh          Delete each package-lock.json first (re-resolves every transitive version).
  -h, --help       Show this help.
`;

const REGISTRY = "https://npm.pkg.github.com/";
const SCOPE = "@dmitra088/";
const INSTALL_ARGS = [
  "install",
  "--package-lock-only",
  "--workspaces=false",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
];

function scopedDependencies(pkg) {
  const found = new Map();
  for (const field of DEPENDENCY_FIELDS) {
    for (const [name, spec] of Object.entries(pkg[field] ?? {})) {
      if (name.startsWith(SCOPE)) found.set(name, spec);
    }
  }
  return found;
}

/**
 * Each repo should carry its own .npmrc mapping @dmitra088 to GitHub Packages (CI and Docker builds read it). With
 * --workspaces=false npm doesn't read the workspace root's .npmrc, so when a repo lacks the mapping this run borrows
 * the root one through --userconfig and says so.
 */
function npmrcProblem(dir) {
  const path = join(dir, ".npmrc");
  if (!existsSync(path)) return "has no .npmrc";
  const text = readFileSync(path, "utf8");
  if (!/^\s*@dmitra088:registry\s*=\s*https:\/\/npm\.pkg\.github\.com\/?\s*$/m.test(text)) {
    return ".npmrc doesn't map @dmitra088:registry to https://npm.pkg.github.com";
  }
  if (!/^\s*\/\/npm\.pkg\.github\.com\/:_authToken\s*=/m.test(text)) {
    return ".npmrc has no //npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN} line";
  }
  return null;
}

const ROOT_NPMRC = join(ROOT, ".npmrc");

/** Lock entries for @dmitra088/* that point at a local folder (a workspace link) instead of the registry. */
function staleScopedEntries(lockPath) {
  if (!existsSync(lockPath)) return [];
  try {
    const lock = readJson(lockPath);
    return Object.entries(lock.packages ?? {})
      .filter(([key]) => key.startsWith(`node_modules/${SCOPE}`) || key.includes(`/node_modules/${SCOPE}`))
      .filter(([, entry]) => entry.link === true || (entry.resolved && !entry.resolved.startsWith(REGISTRY)))
      .map(([key]) => key);
  } catch {
    return ["(unreadable package-lock.json)"];
  }
}

function lockedVersions(lockPath, names) {
  const lock = readJson(lockPath);
  return [...names].map((name) => {
    const entry = lock.packages?.[`node_modules/${name}`];
    const fromRegistry = Boolean(entry?.resolved?.startsWith(REGISTRY)) && entry?.link !== true;
    return { name, version: entry?.version, fromRegistry };
  });
}

await runMain(() => {
  const { values, dryRun } = cli({
    usage,
    options: { only: { type: "string" }, fresh: { type: "boolean", default: false } },
  });
  const repos = selectRepos(NESTED_REPOS, values.only?.split(","));

  heading(`lock-sync: per-repo lockfiles against GitHub Packages${dryRun ? " (dry run)" : ""}`);
  info(`npm ${npmVersion()}`);
  const auth = resolveNodeAuthToken();
  if (auth) info(`NODE_AUTH_TOKEN: from ${auth.source} (not shown)`);
  else warn('no NODE_AUTH_TOKEN and "gh auth token" failed; @dmitra088 packages will not resolve.');

  const results = [];
  for (const repo of repos) {
    const dir = repoDir(repo);
    heading(`${repo.folder} (${repo.name})`);
    const pkg = readPackageJson(repo);
    if (!pkg) {
      info("skip: not cloned (no package.json)");
      results.push({ repo, outcome: "skipped", note: "not cloned" });
      continue;
    }

    const scoped = scopedDependencies(pkg);
    const extraArgs = [];
    if (scoped.size > 0) {
      info(`@dmitra088 deps: ${[...scoped].map(([name, spec]) => `${name}@${spec}`).join(", ")}`);
      const problem = npmrcProblem(dir);
      if (problem) {
        warn(
          `${problem}; using the workspace .npmrc for this run. Add one to the repo: its CI and Docker build need it.`
        );
        extraArgs.push(`--userconfig=${ROOT_NPMRC}`);
      }
      if (!auth) {
        if (dryRun) {
          warn("no registry token; a real run would fail here.");
        } else {
          results.push({ repo, outcome: "failed", note: "no registry token" });
          continue;
        }
      }
    } else {
      info("no @dmitra088 deps");
    }

    const lockPath = join(dir, "package-lock.json");
    const stale = staleScopedEntries(lockPath);
    if (values.fresh || stale.length > 0) {
      const why = values.fresh ? "--fresh" : `workspace links in the lockfile: ${stale.join(", ")}`;
      if (existsSync(lockPath)) {
        info(`${dryRun ? "would delete" : "deleting"} ${rel(lockPath)} (${why})`);
        if (!dryRun) rmSync(lockPath);
      }
    }

    const env = { ...process.env, ...(auth ? { NODE_AUTH_TOKEN: auth.token } : {}) };
    const result = npm([...INSTALL_ARGS, ...extraArgs], { cwd: dir, env, dryRun });
    if (result.status !== 0) {
      warn(`npm exited ${result.status}`);
      results.push({ repo, outcome: "failed", note: `npm exited ${result.status}` });
      continue;
    }
    if (dryRun) {
      results.push({ repo, outcome: "would sync", note: "" });
      continue;
    }

    const locked = scoped.size > 0 ? lockedVersions(lockPath, scoped.keys()) : [];
    for (const entry of locked) {
      info(
        `locked: ${entry.name} ${entry.version ?? "?"} ${entry.fromRegistry ? "from npm.pkg.github.com" : "NOT from the registry"}`
      );
    }
    const bad = locked.filter((entry) => !entry.fromRegistry);
    results.push(
      bad.length > 0
        ? { repo, outcome: "failed", note: `not resolved from GitHub Packages: ${bad.map((e) => e.name).join(", ")}` }
        : { repo, outcome: "ok", note: locked.map((e) => `${e.name.slice(SCOPE.length)}@${e.version}`).join(", ") }
    );
  }

  heading("Summary");
  for (const { repo, outcome, note } of results) {
    info(`${outcome.padEnd(11)} ${repo.folder.padEnd(26)} ${note}`);
  }
  if (!dryRun && results.some((r) => r.outcome === "ok")) {
    info("");
    info("Commit each repo's package-lock.json (with its package.json, if that changed) and push.");
  }
  return results.some((r) => r.outcome === "failed") ? 1 : 0;
});
