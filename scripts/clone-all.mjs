#!/usr/bin/env node
// Clones the ten nested NextShop repos into packages/, zones/, services/ and mobile/ of this nextshop-infra checkout.
// Folders that already exist are left alone. Run it as `npm run clone` (it needs no node_modules).

import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  NESTED_REPOS,
  OWNER,
  ROOT,
  cli,
  gh,
  ghAuthenticated,
  ghInstalled,
  heading,
  info,
  repoDir,
  runMain,
  selectRepos,
  warn,
} from "./lib/common.mjs";

const usage = `
Usage: node scripts/clone-all.mjs [--dry-run] [--only <repo,...>]

Clones each missing nested repo with "gh repo clone ${OWNER}/<repo> <folder>":
${NESTED_REPOS.map((repo) => `  ${repo.folder.padEnd(26)} ${repo.name}`).join("\n")}

Options:
  --dry-run        Print what would be cloned; change nothing.
  --only <list>    Comma-separated repos (e.g. "storefront,auth-service").
  -h, --help       Show this help.
`;

await runMain(() => {
  const { values, dryRun } = cli({ usage, options: { only: { type: "string" } } });
  const repos = selectRepos(NESTED_REPOS, values.only?.split(","));

  heading(`Cloning NextShop repos into packages/, zones/, services/ and mobile/${dryRun ? " (dry run)" : ""}`);
  info(`workspace: ${ROOT}`);

  if (!ghInstalled()) {
    if (!dryRun) throw new Error('GitHub CLI "gh" is not installed. Install it, run "gh auth login", then retry.');
    warn('GitHub CLI "gh" is not installed; a real run needs it.');
  } else if (!ghAuthenticated()) {
    if (!dryRun) throw new Error('gh is not logged in. Run "gh auth login" (scopes: repo, read:packages), then retry.');
    warn('gh is not logged in; a real run needs "gh auth login".');
  }

  const counts = { cloned: 0, present: 0, skipped: 0, failed: 0 };
  for (const repo of repos) {
    const target = repoDir(repo);
    const label = `${repo.name} -> ${repo.folder}`;

    if (existsSync(join(target, ".git"))) {
      info(`ok       ${label} (already cloned)`);
      counts.present += 1;
      continue;
    }
    if (existsSync(target) && readdirSync(target).length > 0) {
      info(`skip     ${label} (folder exists but isn't a git checkout; move it aside to clone a fresh copy)`);
      counts.skipped += 1;
      continue;
    }

    info(`clone    ${label}`);
    if (!dryRun) mkdirSync(dirname(target), { recursive: true });
    const result = gh(["repo", "clone", `${OWNER}/${repo.name}`, repo.folder], { dryRun });
    if (result.status === 0) {
      counts.cloned += 1;
    } else {
      warn(`gh repo clone failed for ${repo.name} (exit ${result.status}).`);
      counts.failed += 1;
    }
  }

  heading("Summary");
  info(
    `${dryRun ? "would clone" : "cloned"} ${counts.cloned}, already present ${counts.present}, ` +
      `skipped ${counts.skipped}, failed ${counts.failed}`
  );
  if (!dryRun && counts.failed === 0) {
    info("Next: set NODE_AUTH_TOKEN (gh auth token), then `npm install` and `npm run dev`. See README.md.");
  }
  return counts.failed > 0 ? 1 : 0;
});
