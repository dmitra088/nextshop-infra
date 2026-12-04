#!/usr/bin/env node
// Day-to-day git across the eleven NextShop repos: `npm run status` shows every repo's branch, how far it is from its
// upstream and its uncommitted changes; `npm run pull` fast-forwards them all. Each folder is its own git repo, so a
// plain `git status` at the workspace root only ever shows nextshop-infra.

import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  REPOS,
  UsageError,
  cli,
  heading,
  info,
  probe,
  repoDir,
  run,
  runMain,
  selectRepos,
  warn,
} from "./lib/common.mjs";

const usage = `
Usage: node scripts/repos.mjs <status|pull> [--only <repo,...>] [--no-fetch] [--dry-run]

  status   Fetches each repo, then prints its branch, how many commits it is ahead of / behind its upstream, and its
           uncommitted changes (npm run status).
  pull     Fast-forwards each repo's current branch from its upstream with "git pull --ff-only" (npm run pull).
           Repos with uncommitted changes, without an upstream, or whose branch has diverged are skipped and listed;
           nothing is ever merged, rebased or stashed for you.

Options:
  --only <list>    Comma-separated repos (e.g. "checkout,web-kit" or "infra").
  --no-fetch       status only: use what was last fetched instead of fetching first.
  --dry-run        pull only: print what would run; change nothing.
  -h, --help       Show this help.
`;

const git = (repo, args) => probe("git", args, { cwd: repoDir(repo) });
const short = (repo) => repo.name.replace(/^nextshop-/, "");

/** Branch, upstream, ahead/behind and dirty count for one repo; undefined when the folder isn't a git checkout. */
function inspect(repo) {
  if (!existsSync(join(repoDir(repo), ".git"))) return undefined;
  const branch = git(repo, ["branch", "--show-current"]).stdout || "(detached)";
  const upstream = git(repo, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  let ahead = 0;
  let behind = 0;
  if (upstream.status === 0) {
    const [a, b] = git(repo, ["rev-list", "--left-right", "--count", "HEAD...@{u}"]).stdout.split(/\s+/).map(Number);
    ahead = a || 0;
    behind = b || 0;
  }
  const changes = git(repo, ["status", "--porcelain"]).stdout.split("\n").filter(Boolean).length;
  return { branch, upstream: upstream.status === 0 ? upstream.stdout : undefined, ahead, behind, changes };
}

function status(repos, { fetch }) {
  heading(`NextShop repos${fetch ? "" : " (not fetched)"}`);
  const width = Math.max(...repos.map((repo) => short(repo).length));
  let attention = 0;
  for (const repo of repos) {
    const label = short(repo).padEnd(width);
    if (fetch && existsSync(join(repoDir(repo), ".git"))) {
      const fetched = git(repo, ["fetch", "--quiet", "--prune"]);
      if (fetched.status !== 0) warn(`${short(repo)}: fetch failed (${fetched.stderr.split("\n")[0] || "offline?"})`);
    }
    const state = inspect(repo);
    if (!state) {
      info(`${label}  not cloned — run: npm run clone`);
      attention += 1;
      continue;
    }
    const sync = !state.upstream
      ? "no upstream (push with: git push -u origin HEAD)"
      : state.ahead || state.behind
        ? [state.ahead && `${state.ahead} to push`, state.behind && `${state.behind} to pull`]
            .filter(Boolean)
            .join(", ")
        : "up to date";
    const changes = state.changes ? `${state.changes} uncommitted` : "clean";
    if (!state.upstream || state.ahead || state.behind || state.changes) attention += 1;
    info(`${label}  ${state.branch.padEnd(24)} ${sync.padEnd(22)} ${changes}`);
  }
  info("");
  info(attention ? `${attention} repo(s) need attention.` : "Everything is clean and up to date.");
  return 0;
}

function pull(repos, { dryRun }) {
  heading(`Pulling NextShop repos (fast-forward only)${dryRun ? " (dry run)" : ""}`);
  const skipped = [];
  let failed = 0;
  for (const repo of repos) {
    const state = inspect(repo);
    if (!state) {
      skipped.push(`${short(repo)}: not cloned (npm run clone)`);
      continue;
    }
    if (state.changes) {
      skipped.push(`${short(repo)}: ${state.changes} uncommitted change(s); commit or stash them, then pull`);
      continue;
    }
    if (!state.upstream) {
      skipped.push(`${short(repo)}: branch "${state.branch}" has no upstream`);
      continue;
    }
    const result = run("git", ["pull", "--ff-only", "--quiet"], { cwd: repoDir(repo), dryRun });
    if (result.status !== 0) {
      failed += 1;
      skipped.push(
        `${short(repo)}: "${state.branch}" has diverged from ${state.upstream}; rebase or merge it yourself`
      );
    }
  }
  if (skipped.length) {
    heading("Skipped");
    for (const line of skipped) warn(line);
  }
  return failed ? 1 : 0;
}

await runMain(() => {
  const { values, positionals, dryRun } = cli({
    usage,
    allowPositionals: true,
    options: { only: { type: "string" }, "no-fetch": { type: "boolean", default: false } },
  });
  const [command = "status", ...extra] = positionals;
  if (extra.length) throw new UsageError(`Unexpected arguments: ${extra.join(" ")}`);
  const repos = selectRepos(REPOS, values.only?.split(","));
  if (command === "status") return status(repos, { fetch: !values["no-fetch"] });
  if (command === "pull") return pull(repos, { dryRun });
  throw new UsageError(`Unknown command "${command}". Use "status" or "pull".`);
});
