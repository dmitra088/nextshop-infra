#!/usr/bin/env node
// One-time GitHub setup for NextShop (docs/bootstrap.md, step 1):
//   1. create the eleven repos under dmitra088, private (skipping any that exist), described from each package.json;
//      make each one public when it's ready, as all of NextShop's are now;
//   2. while nextshop-infra is private, set its Actions access to "user", so the other private repos can call its
//      reusable deploy workflow (a public repo's reusable workflows need no setting, and GitHub refuses one);
//   3. print the one manual step: granting the consumer repos Read access to each GitHub Packages package.
// Read-only checks (does the repo exist? is the package published?) also run in --dry-run.

import { join } from "node:path";
import {
  KITS,
  OWNER,
  REPOS,
  ROOT,
  cli,
  gh,
  ghAuthenticated,
  ghInstalled,
  heading,
  info,
  probe,
  readJson,
  readPackageJson,
  runMain,
  warn,
} from "./lib/common.mjs";

const usage = `
Usage: node scripts/bootstrap-github.mjs [--dry-run]

Creates the eleven NextShop repos on GitHub (private) if they don't exist, sets nextshop-infra's
Actions access to "user" while it's private, and prints the manual package-access step.

Options:
  --dry-run    Check what exists and print what would change; change nothing.
  -h, --help   Show this help.
`;

const MAX_DESCRIPTION = 350;

function descriptionOf(repo) {
  try {
    const pkg = repo.folder === "." ? readJson(join(ROOT, "package.json")) : readPackageJson(repo);
    if (pkg?.description) return pkg.description.replace(/\s+/g, " ").trim().slice(0, MAX_DESCRIPTION);
  } catch {
    // Fall back to the built-in description below.
  }
  return repo.description;
}

/** "present" | "missing" | "unknown" (gh missing, offline or not logged in), plus visibility when known. */
function repoState(name, online) {
  if (!online) return { state: "unknown" };
  const result = probe("gh", ["repo", "view", `${OWNER}/${name}`, "--json", "isPrivate,isEmpty"]);
  if (result.status === 0) {
    const { isPrivate, isEmpty } = JSON.parse(result.stdout);
    return { state: "present", isPrivate, isEmpty };
  }
  if (/Could not resolve to a Repository/i.test(result.stderr)) return { state: "missing" };
  return { state: "unknown", error: result.stderr.split(/\r?\n/)[0] };
}

function packageState(kit, online) {
  if (!online) return "unknown";
  const name = KITS[kit].pkg.split("/")[1];
  const result = probe("gh", ["api", `users/${OWNER}/packages/npm/${name}`, "--jq", ".name"]);
  if (result.status === 0) return "published";
  return /Package not found|HTTP 404/i.test(result.stderr + result.stdout) ? "not published yet" : "unknown";
}

await runMain(() => {
  const { dryRun } = cli({ usage });
  let failures = 0;

  heading(`GitHub bootstrap for ${OWNER}${dryRun ? " (dry run)" : ""}`);
  const online = ghInstalled() && ghAuthenticated();
  if (!online) {
    const why = ghInstalled() ? 'gh is not logged in (run "gh auth login")' : 'GitHub CLI "gh" is not installed';
    if (!dryRun) throw new Error(`${why}.`);
    warn(`${why}; skipping the read-only checks.`);
  } else {
    const login = probe("gh", ["api", "user", "--jq", ".login"]).stdout;
    info(`gh is logged in as ${login || "(unknown)"}`);
    if (login && login !== OWNER) warn(`the repos are created under ${OWNER}, but gh is logged in as ${login}.`);
  }

  heading("1. Repos");
  let infraIsPublic = false;
  for (const repo of REPOS) {
    const description = descriptionOf(repo);
    const { state, isPrivate, isEmpty, error } = repoState(repo.name, online);
    if (state === "present") {
      if (repo.name === "nextshop-infra") infraIsPublic = !isPrivate;
      info(
        `exists   ${OWNER}/${repo.name}  (${isPrivate ? "private" : "public"})${isEmpty ? "  (empty, nothing pushed yet)" : ""}`
      );
      continue;
    }
    if (state === "unknown" && !dryRun) {
      warn(`couldn't check ${repo.name}: ${error ?? "unknown error"}`);
      failures += 1;
      continue;
    }
    if (state === "unknown") info(`unknown  ${OWNER}/${repo.name} (couldn't check whether it exists)`);
    const result = gh(["repo", "create", `${OWNER}/${repo.name}`, "--private", "--description", description], {
      dryRun,
    });
    if (result.status !== 0) {
      warn(`gh repo create failed for ${repo.name} (exit ${result.status}).`);
      failures += 1;
    }
  }

  heading("2. nextshop-infra Actions access (lets the app repos call deploy-app.yml)");
  if (infraIsPublic) {
    info("nextshop-infra is public, so any repo can call its reusable workflows; there's no access level to set.");
  } else {
    const accessPath = `repos/${OWNER}/nextshop-infra/actions/permissions/access`;
    const put = gh(["api", "-X", "PUT", accessPath, "-f", "access_level=user"], { dryRun });
    if (put.status !== 0) {
      warn("setting the Actions access level failed (the repo must exist and be private).");
      failures += 1;
    } else if (!dryRun) {
      const level = probe("gh", ["api", accessPath, "--jq", ".access_level"]).stdout;
      info(`access_level is now: ${level || "(unknown)"}`);
      if (level !== "user") failures += 1;
    }
  }

  heading("3. MANUAL: package access for GitHub Actions (no API exists for this)");
  info("After each kit's first release (push the kit, tag v0.1.0, release.yml publishes), open the package's");
  info('settings -> "Manage Actions access" -> "Add repository" -> pick the repos below -> Role: Read.');
  info("Dependabot doesn't get this access, so the consumers' dependabot.yml ignores @dmitra088/*.");
  for (const [kit, { pkg, actionsAccess }] of Object.entries(KITS)) {
    const name = pkg.split("/")[1];
    info("");
    info(`${pkg}  [${packageState(kit, online)}]`);
    info(`  https://github.com/users/${OWNER}/packages/npm/${name}/settings`);
    info(`  Read: ${actionsAccess.join(", ")}`);
  }

  heading("Next");
  info("Push the kits, tag v0.1.0, grant package access, run `npm run lock-sync`, then push the consumers.");
  info("The whole order is in docs/bootstrap.md.");
  return failures > 0 ? 1 : 0;
});
