#!/usr/bin/env node
// Sets the DEPLOY_ENABLED repository variable that gates each app's deploy.yml (`if: vars.DEPLOY_ENABLED == 'true'`).
// Phase 1 deploys storefront, checkout, account, admin and auth-service; --phase2 adds catalog-service and order-service.

import { OWNER, REPOS, cli, gh, ghAuthenticated, ghInstalled, heading, info, runMain, warn } from "./lib/common.mjs";

const usage = `
Usage: node scripts/set-repo-vars.mjs [--dry-run] [--phase2] [--disable]

Runs "gh variable set DEPLOY_ENABLED --body true --repo ${OWNER}/<repo>" for:
  ${REPOS.filter((repo) => repo.deploy === true)
    .map((repo) => repo.name)
    .join(", ")}

Options:
  --dry-run    Print the commands; change nothing.
  --phase2     Also enable ${REPOS.filter((repo) => repo.deploy === "phase2")
    .map((repo) => repo.name)
    .join(" and ")}.
  --disable    Set the variable to "false" instead (pushes to main then skip the deploy job).
  -h, --help   Show this help.
`;

await runMain(() => {
  const { values, dryRun } = cli({
    usage,
    options: {
      phase2: { type: "boolean", default: false },
      disable: { type: "boolean", default: false },
    },
  });
  const value = values.disable ? "false" : "true";
  const repos = REPOS.filter((repo) => repo.deploy === true || (values.phase2 && repo.deploy === "phase2"));

  heading(`DEPLOY_ENABLED=${value} on ${repos.length} repos${dryRun ? " (dry run)" : ""}`);
  if (!ghInstalled() || !ghAuthenticated()) {
    if (!dryRun) throw new Error('gh is missing or not logged in. Run "gh auth login", then retry.');
    warn('gh is missing or not logged in; a real run needs "gh auth login".');
  }

  let failures = 0;
  for (const repo of repos) {
    const result = gh(["variable", "set", "DEPLOY_ENABLED", "--body", value, "--repo", `${OWNER}/${repo.name}`], {
      dryRun,
    });
    if (result.status !== 0) {
      warn(`failed for ${repo.name} (exit ${result.status})`);
      failures += 1;
    }
  }

  heading("Summary");
  info(
    `${dryRun ? "would set" : "set"} DEPLOY_ENABLED=${value} on ${repos.length - failures} of ${repos.length} repos`
  );
  if (!dryRun && value === "true" && failures === 0) {
    info(
      "Deploys now run on every push to main. First deploy order: auth-service, storefront, checkout, account, admin."
    );
  }
  return failures > 0 ? 1 : 0;
});
