#!/usr/bin/env node
// Rolls a released kit version out to its consumers: pins every repo that depends on @dmitra088/nextshop-<kit> to
// exactly <version>, then runs lock-sync for the repos it changed. Release the kit first (runbooks.md, "Release a kit").

import { join } from "node:path";
import {
  KITS,
  NESTED_REPOS,
  ROOT,
  UsageError,
  cli,
  heading,
  info,
  probeNpm,
  readPackageJson,
  repoDir,
  resolveNodeAuthToken,
  run,
  runMain,
  warn,
  writeJsonLike,
} from "./lib/common.mjs";

const usage = `
Usage: node scripts/bump-kit.mjs <web-kit|service-kit> <version> [--dry-run] [--skip-lock-sync] [--skip-registry-check]

Sets every consumer's dependency on @dmitra088/nextshop-<kit> to exactly <version>, then runs
"node scripts/lock-sync.mjs --only <changed repos>" so their lockfiles resolve it from GitHub Packages.

Options:
  --dry-run               Print what would change; change nothing.
  --skip-lock-sync        Only edit package.json files.
  --skip-registry-check   Don't check that <version> is published first.
  -h, --help              Show this help.
`;

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const PINNED_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];

function isPublished(pkg, version, token) {
  const env = { ...process.env, ...(token ? { NODE_AUTH_TOKEN: token } : {}) };
  // Run from the workspace root, whose .npmrc maps @dmitra088 to GitHub Packages.
  const result = probeNpm(["view", `${pkg}@${version}`, "version", "--json", "--workspaces=false"], { cwd: ROOT, env });
  if (result.status !== 0) return { published: false, detail: (result.stderr || result.stdout).split(/\r?\n/)[0] };
  try {
    const parsed = JSON.parse(result.stdout || "null");
    const versions = Array.isArray(parsed) ? parsed : [parsed];
    return { published: versions.includes(version), detail: result.stdout || "no matching version" };
  } catch {
    return { published: false, detail: result.stdout };
  }
}

await runMain(() => {
  const { values, positionals, dryRun } = cli({
    usage,
    allowPositionals: true,
    options: {
      "skip-lock-sync": { type: "boolean", default: false },
      "skip-registry-check": { type: "boolean", default: false },
    },
  });
  const [kitName, version] = positionals;
  if (positionals.length !== 2) throw new UsageError("expected <web-kit|service-kit> <version>. See --help.");
  const kit = KITS[kitName];
  if (!kit) throw new UsageError(`unknown kit "${kitName}"; use web-kit or service-kit.`);
  if (!SEMVER.test(version)) throw new UsageError(`"${version}" is not a plain semver version like 0.2.0.`);

  heading(`bump-kit: ${kit.pkg} -> ${version}${dryRun ? " (dry run)" : ""}`);

  const kitRepo = NESTED_REPOS.find((repo) => repo.name === kit.repo);
  const kitPkg = readPackageJson(kitRepo);
  if (!kitPkg) warn(`${kit.folder} is not cloned; can't compare its version.`);
  else if (kitPkg.version !== version) {
    warn(
      `${kit.folder} is at ${kitPkg.version}, not ${version}. Release v${version} first (npm version ${version} --workspaces=false in the kit, push the tag).`
    );
  } else info(`${kit.folder} is at ${version}`);

  if (!values["skip-registry-check"]) {
    const auth = resolveNodeAuthToken();
    const check = isPublished(kit.pkg, version, auth?.token);
    if (check.published) info(`${kit.pkg}@${version} is published on GitHub Packages`);
    else if (dryRun)
      warn(`${kit.pkg}@${version} doesn't look published (${check.detail}); a real run would stop here.`);
    else {
      throw new Error(
        `${kit.pkg}@${version} isn't published (${check.detail}). Wait for the kit's release.yml, or pass --skip-registry-check.`
      );
    }
  }

  heading("Consumers");
  const changed = [];
  for (const repo of NESTED_REPOS) {
    if (repo.name === kit.repo) continue;
    const pkg = readPackageJson(repo);
    if (!pkg) continue;
    let touched = false;
    for (const field of PINNED_FIELDS) {
      const current = pkg[field]?.[kit.pkg];
      if (current === undefined) continue;
      if (current === version) {
        info(`ok       ${repo.folder.padEnd(26)} ${field} already ${version}`);
        continue;
      }
      info(`update   ${repo.folder.padEnd(26)} ${field} ${current} -> ${version}`);
      pkg[field][kit.pkg] = version;
      touched = true;
    }
    if (pkg.peerDependencies?.[kit.pkg] !== undefined) {
      warn(`${repo.folder}: peerDependencies range "${pkg.peerDependencies[kit.pkg]}" left as is; update it by hand.`);
    }
    if (touched) {
      changed.push(repo);
      if (!dryRun) writeJsonLike(join(repoDir(repo), "package.json"), pkg);
    }
  }
  if (changed.length === 0) info("nothing to change");

  if (changed.length > 0 && !values["skip-lock-sync"]) {
    heading("Lockfiles");
    const args = ["scripts/lock-sync.mjs", "--only", changed.map((repo) => repo.folder).join(",")];
    if (dryRun) args.push("--dry-run");
    // lock-sync prints its own commands, so this one runs even in a dry run (lock-sync gets --dry-run).
    const result = run(process.execPath, args, { cwd: ROOT, display: { name: "node" } });
    if (result.status !== 0) return result.status;
  }

  heading("Next");
  info("1. npm install at the workspace root (NODE_AUTH_TOKEN set), so the workspace links the kit again.");
  info("2. Commit package.json + package-lock.json in each changed repo and push.");
  info("   Each app whose DEPLOY_ENABLED is true redeploys from that push.");
  return 0;
});
