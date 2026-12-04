// Shared helpers for the NextShop workspace scripts. Node built-ins only, so every script runs before `npm install`,
// and identically in PowerShell, cmd and Git Bash. Child processes are spawned with shell:false.

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

export const OWNER = "dmitra088";

/** The workspace root (the nextshop-infra checkout). */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/**
 * The eleven NextShop repos. `folder` is relative to ROOT. `description` is only a fallback for when the repo's
 * package.json isn't on disk yet (bootstrap-github prefers the package.json description).
 * `deploy`: true = deployable now (DEPLOY_ENABLED), "phase2" = deploys once the Phase 2 backend lands.
 */
export const REPOS = [
  {
    name: "nextshop-infra",
    folder: ".",
    kind: "infra",
    deploy: false,
    description: "NextShop infrastructure: local gateway, AWS stack, reusable deploy workflow, e2e tests and docs.",
  },
  {
    name: "nextshop-web-kit",
    folder: "packages/web-kit",
    kind: "kit",
    deploy: false,
    description: "NextShop shared UI, mock commerce data, zone routing and auth helpers for the Next.js zones.",
  },
  {
    name: "nextshop-service-kit",
    folder: "packages/service-kit",
    kind: "kit",
    deploy: false,
    description:
      "NextShop shared Express helpers: env validation, logging, errors, validation, pg pool, health and auth guards.",
  },
  {
    name: "nextshop-storefront",
    folder: "zones/storefront",
    kind: "zone",
    deploy: true,
    description: "NextShop storefront zone (Next.js multi-zones).",
  },
  {
    name: "nextshop-checkout",
    folder: "zones/checkout",
    kind: "zone",
    deploy: true,
    description: "NextShop checkout zone (Next.js multi-zones).",
  },
  {
    name: "nextshop-account",
    folder: "zones/account",
    kind: "zone",
    deploy: true,
    description: "NextShop account zone (Next.js multi-zones).",
  },
  {
    name: "nextshop-admin",
    folder: "zones/admin",
    kind: "zone",
    deploy: true,
    description: "NextShop admin zone (Next.js multi-zones).",
  },
  {
    name: "nextshop-auth-service",
    folder: "services/auth-service",
    kind: "service",
    deploy: true,
    description: "NextShop auth-service (Express 5 + PostgreSQL).",
  },
  {
    name: "nextshop-catalog-service",
    folder: "services/catalog-service",
    kind: "service",
    deploy: "phase2",
    description: "NextShop catalog-service (Express 5 + PostgreSQL).",
  },
  {
    name: "nextshop-order-service",
    folder: "services/order-service",
    kind: "service",
    deploy: "phase2",
    description: "NextShop order-service (Express 5 + PostgreSQL).",
  },
  {
    name: "nextshop-mobile",
    folder: "mobile",
    kind: "app",
    deploy: false,
    description: "NextShop mobile app for iOS and Android (Expo SDK 58, React Native).",
  },
];

/** The ten repos nested in the workspace: packages/, zones/, services/ and mobile/. */
export const NESTED_REPOS = REPOS.filter((repo) => repo.folder !== ".");

/**
 * The two kits on GitHub Packages, and which repos must be granted Read under the package's "Manage Actions access"
 * (there is no API for that setting). nextshop-infra reads web-kit's ZONES table in its routes contract check.
 */
export const KITS = {
  "web-kit": {
    pkg: "@dmitra088/nextshop-web-kit",
    repo: "nextshop-web-kit",
    folder: "packages/web-kit",
    actionsAccess: ["nextshop-storefront", "nextshop-checkout", "nextshop-account", "nextshop-admin", "nextshop-infra"],
  },
  "service-kit": {
    pkg: "@dmitra088/nextshop-service-kit",
    repo: "nextshop-service-kit",
    folder: "packages/service-kit",
    actionsAccess: ["nextshop-auth-service", "nextshop-catalog-service", "nextshop-order-service"],
  },
};

export const repoDir = (repo) => join(ROOT, repo.folder);

/** Forward-slash path relative to ROOT, for output. */
export const rel = (path) => relative(ROOT, path).split("\\").join("/") || ".";

/**
 * Finds repos by any handy spelling: "storefront", "nextshop-storefront", "zones/storefront".
 * Throws on names that match nothing, so typos don't silently do nothing.
 */
export function selectRepos(list, names) {
  if (!names || names.length === 0) return list;
  return names.map((raw) => {
    const name = raw.trim().replace(/\\/g, "/").replace(/\/$/, "");
    const repo = list.find(
      (candidate) =>
        candidate.name === name ||
        candidate.name === `nextshop-${name}` ||
        candidate.folder === name ||
        basename(candidate.folder) === name
    );
    if (!repo) {
      throw new UsageError(
        `Unknown repo "${raw}". Use one of: ${list.map((r) => r.name.replace(/^nextshop-/, "")).join(", ")}`
      );
    }
    return repo;
  });
}

export class UsageError extends Error {}

/**
 * Parses argv with node:util parseArgs. Every script gets --dry-run and --help. Prints `usage` and exits on --help or
 * on a usage error.
 */
export function cli({ usage, options = {}, allowPositionals = false }) {
  try {
    const parsed = parseArgs({
      args: process.argv.slice(2),
      allowPositionals,
      strict: true,
      options: {
        "dry-run": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        ...options,
      },
    });
    if (parsed.values.help) {
      console.log(usage.trim());
      process.exit(0);
    }
    return { ...parsed, dryRun: parsed.values["dry-run"] };
  } catch (error) {
    console.error(`${error.message}\n\n${usage.trim()}`);
    process.exit(2);
  }
}

/** Runs `main` and turns thrown errors into a one-line message and exit code 1 (2 for usage errors). */
export async function runMain(main) {
  try {
    const code = await main();
    process.exitCode = typeof code === "number" ? code : 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`error: ${error.message}`);
      process.exitCode = 2;
      return;
    }
    console.error(`error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}

export const heading = (text) => console.log(`\n== ${text}`);
export const info = (text) => console.log(`   ${text}`);
export const warn = (text) => console.log(`   WARN  ${text}`);

/** Quotes an argument for display only (nothing is ever passed through a shell). */
function displayArg(arg) {
  return /^[\w@%+=:,./\\-]+$/.test(arg) ? arg : `"${arg.replace(/"/g, '\\"')}"`;
}

export const formatCommand = (command, args) => [command, ...args].map(displayArg).join(" ");

/**
 * Runs a command with shell:false and inherited stdio. Prints it first (`$ ...`, or `[dry-run] ...` without running
 * it). `display` = { name, skip } prints `name` in place of the command and hides the first `skip` args (npm runs as
 * `node npm-cli.js ...` but is shown as `npm ...`).
 */
export function run(command, args, { cwd = ROOT, env, dryRun = false, display } = {}) {
  const name = display?.name ?? command;
  const shown = formatCommand(name, args.slice(display?.skip ?? 0));
  const where = cwd === ROOT ? "" : `   (in ${rel(cwd)})`;
  if (dryRun) {
    console.log(`   [dry-run] ${shown}${where}`);
    return { status: 0, skipped: true };
  }
  console.log(`   $ ${shown}${where}`);
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    shell: false,
    windowsHide: true,
    stdio: "inherit",
  });
  if (result.error) {
    if (result.error.code === "ENOENT") throw new Error(`"${name}" was not found on PATH.`);
    throw result.error;
  }
  return { status: result.status ?? 1, skipped: false };
}

/** Runs a read-only command silently and returns its output; never throws (status -1 = could not start). */
export function probe(command, args, { cwd = ROOT, env } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    shell: false,
    windowsHide: true,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) return { status: -1, stdout: "", stderr: result.error.message };
  return { status: result.status ?? 1, stdout: (result.stdout ?? "").trim(), stderr: (result.stderr ?? "").trim() };
}

// ---------------------------------------------------------------------------------------------------------------------
// gh

export const ghInstalled = () => probe("gh", ["--version"]).status === 0;
export const ghAuthenticated = () => probe("gh", ["auth", "status"]).status === 0;

export function gh(args, options = {}) {
  return run("gh", args, options);
}

// ---------------------------------------------------------------------------------------------------------------------
// npm. On Windows npm is a .cmd shim, which Node refuses to spawn without a shell, so run its JS entry point with this
// Node binary instead, choosing the same npm-cli.js the shim would (a globally installed npm wins over the bundled one).

let npmEntry;

export function npmCliPath() {
  if (npmEntry !== undefined) return npmEntry;
  const fromNpmRun = process.env.npm_execpath;
  if (fromNpmRun && /npm-cli\.js$/i.test(fromNpmRun) && existsSync(fromNpmRun)) return (npmEntry = fromNpmRun);

  const nodeDir = dirname(process.execPath);
  const candidates = [];
  const prefixJs = join(nodeDir, "node_modules", "npm", "bin", "npm-prefix.js");
  if (existsSync(prefixJs)) {
    const prefix = probe(process.execPath, [prefixJs]).stdout.split(/\r?\n/)[0];
    if (prefix) {
      candidates.push(join(prefix, "node_modules", "npm", "bin", "npm-cli.js"));
      candidates.push(join(prefix, "lib", "node_modules", "npm", "bin", "npm-cli.js"));
    }
  }
  candidates.push(join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"));
  candidates.push(join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"));
  npmEntry = candidates.find((path) => existsSync(path)) ?? null;
  return npmEntry;
}

/** Runs npm. Prints it as `npm ...` whichever way it is started. */
export function npm(args, options = {}) {
  const entry = npmCliPath();
  if (entry) return run(process.execPath, [entry, ...args], { ...options, display: { name: "npm", skip: 1 } });
  if (process.platform === "win32") {
    throw new Error("Couldn't locate npm-cli.js next to this Node binary. Run the script through `npm run` instead.");
  }
  return run("npm", args, options);
}

/** Like `probe`, for npm. */
export function probeNpm(args, options = {}) {
  const entry = npmCliPath();
  return entry ? probe(process.execPath, [entry, ...args], options) : probe("npm", args, options);
}

/** npm's version as this script would run it (for the log), or "unknown". */
export function npmVersion() {
  const result = probeNpm(["--version"]);
  return result.status === 0 ? result.stdout : "unknown";
}

// ---------------------------------------------------------------------------------------------------------------------
// Registry token. Locally it comes from `gh auth token` (the gh OAuth token has read:packages). Never printed.

export function resolveNodeAuthToken() {
  if (process.env.NODE_AUTH_TOKEN) return { token: process.env.NODE_AUTH_TOKEN, source: "NODE_AUTH_TOKEN" };
  const result = probe("gh", ["auth", "token"]);
  if (result.status === 0 && result.stdout) return { token: result.stdout.split(/\r?\n/)[0], source: "gh auth token" };
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// package.json

export function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/** Writes JSON with the file's existing indentation, LF line endings and a trailing newline. */
export function writeJsonLike(path, data) {
  const previous = existsSync(path) ? readFileSync(path, "utf8") : "";
  const indent = previous.match(/^[ \t]+(?=")/m)?.[0] ?? "  ";
  writeFileSync(path, `${JSON.stringify(data, null, indent)}\n`, "utf8");
}

export function readPackageJson(repo) {
  const path = join(repoDir(repo), "package.json");
  return existsSync(path) ? readJson(path) : null;
}

export const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
