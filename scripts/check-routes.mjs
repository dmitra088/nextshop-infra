#!/usr/bin/env node
// Routes contract test (docs/contracts.md section 2): dev/Caddyfile, deploy/Caddyfile and deploy/Caddyfile.vps (the
// gateway on a single VM, deploy/vps/README.md) must route exactly the
// paths that ZONES / SERVICES in @dmitra088/nextshop-web-kit/zones give each app, to that app's upstream, and
// nothing else, apart from each environment's declared extras (dev only: the Next dev overlay, and the Swagger UI
// that Caddy serves itself with file_server). It checks the declared path matchers and then replays probe paths
// through Caddy's matching rules, comparing the result with web-kit's own ownerOf(). Exits 1 with a list of
// differences.
//
//   node scripts/check-routes.mjs                      # web-kit from the workspace (build it first)
//   WEB_KIT_DIR=<installed package> node scripts/check-routes.mjs
//   node scripts/check-routes.mjs --dev=<Caddyfile> --deploy=<Caddyfile> --vps=<Caddyfile>
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(
  process.argv.slice(2).map((arg) => {
    const match = /^--(dev|deploy|vps)=(.+)$/.exec(arg);
    if (!match) fail(`unknown argument ${arg}`);
    return [match[1], match[2]];
  }),
);

function fail(message) {
  console.error(`check-routes: ${message}`);
  process.exit(2);
}

async function loadWebKit() {
  const specifier = process.env.WEB_KIT_DIR
    ? pathToFileURL(join(resolve(process.env.WEB_KIT_DIR), "dist", "zones.js")).href
    : "@dmitra088/nextshop-web-kit/zones";
  try {
    return await import(specifier);
  } catch (error) {
    return fail(
      `can't load ${specifier}: ${error.message}\n` +
        "  Build web-kit first (npm run build -w packages/web-kit) or point WEB_KIT_DIR at an installed copy.",
    );
  }
}

const { ZONES, SERVICES, DEFAULT_ZONE, ownerOf } = await loadWebKit();
if (!ZONES || !SERVICES || !DEFAULT_ZONE || typeof ownerOf !== "function") {
  fail("web-kit's zones module doesn't export ZONES, SERVICES, DEFAULT_ZONE and ownerOf");
}

const ENVIRONMENTS = [
  {
    name: "dev",
    file: args.dev ?? join(root, "dev", "Caddyfile"),
    zoneUpstream: (zone) => `host.docker.internal:${ZONES[zone].devPort}`,
    serviceUpstream: (service) => `host.docker.internal:${SERVICES[service].devPort}`,
    // The Next dev overlay calls /__nextjs_* at the site root; a configurable dev server answers it. /api/docs is the
    // Swagger UI page (dev/api-docs), which Caddy serves from disk: a handle with file_server and no reverse_proxy.
    extras: [
      { pattern: "/__nextjs*", upstream: /^\{\$DEV_ZONE_UPSTREAM(?::(.+))?\}$/ },
      { pattern: "/api/docs", fileServer: true },
      { pattern: "/api/docs/*", fileServer: true },
    ],
    originCheck: false,
  },
  {
    name: "deploy",
    file: args.deploy ?? join(root, "deploy", "Caddyfile"),
    zoneUpstream: (zone) => `${zone}:3000`,
    serviceUpstream: (service) => `${service}:4000`,
    extras: [],
    originCheck: true,
  },
  {
    // A single VM with no CloudFront in front: no origin secret, the same upstreams as deploy.
    name: "vps",
    file: args.vps ?? join(root, "deploy", "Caddyfile.vps"),
    zoneUpstream: (zone) => `${zone}:3000`,
    serviceUpstream: (service) => `${service}:4000`,
    extras: [],
    originCheck: false,
  },
];

// ------------------------------------------------------------------ Caddyfile parsing (the subset NextShop uses)

const stripComment = (line) => line.replace(/(^|\s)#.*$/, "$1").trim();
const opensBlock = (line) => /(^|\s)\{$/.test(line);
/** Where a handle sends a request, for comparisons and messages: its upstream, or "file_server". */
const describe = (handle) => (handle.fileServer ? "file_server" : (handle.upstream ?? "(nothing)"));

function parseCaddyfile(text) {
  const problems = [];
  const snippets = new Map(); // name -> body lines
  const matchers = new Map(); // name -> { paths, line }
  const handles = []; // { matcher, paths, upstream, fileServer, line, inRoute }
  const responds = []; // { matcher, status, line, inRoute }
  const routeLines = [];
  const stack = []; // open block kinds
  let snippet = null;
  let handle = null;

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = stripComment(raw);
    const n = index + 1;
    if (!line) return;
    if (line === "}") {
      const kind = stack.pop();
      if (kind === "snippet") snippet = null;
      if (kind === "handle") {
        if (!handle.upstream && !handle.fileServer)
          problems.push(`line ${handle.line}: handle block has no reverse_proxy`);
        if (handle.upstream && handle.fileServer)
          problems.push(`line ${handle.line}: handle block has both reverse_proxy and file_server`);
        handle = null;
      }
      return;
    }
    const tokens = line.replace(/(^|\s)\{$/, "").trim().split(/\s+/);
    const top = stack.length === 0;

    if (snippet) snippet.push(line);
    if (top && line === "{") return stack.push("global");
    if (top && /^\([\w-]+\)\s*\{$/.test(line)) {
      snippet = [];
      snippets.set(line.slice(1, line.indexOf(")")), snippet);
      return stack.push("snippet");
    }
    if (top && opensBlock(line)) return stack.push("site");
    if (stack[0] !== "site") {
      if (opensBlock(line)) stack.push("other");
      return;
    }

    const inRoute = stack.includes("route");
    if (tokens[0].startsWith("@")) {
      if (opensBlock(line)) problems.push(`line ${n}: block matchers aren't supported here; use "@name path ..."`);
      matchers.set(tokens[0].slice(1), { paths: tokens[1] === "path" ? tokens.slice(2) : null, line: n });
    } else if (tokens[0] === "route" && opensBlock(line)) {
      routeLines.push(n);
      return stack.push("route");
    } else if (tokens[0] === "handle" && opensBlock(line)) {
      if (handle) problems.push(`line ${n}: nested handle blocks aren't supported`);
      const matcher = tokens[1]?.startsWith("@") ? tokens[1].slice(1) : null;
      const paths = !matcher && tokens.length > 1 ? tokens.slice(1) : null;
      handle = { matcher, paths, upstream: null, fileServer: false, line: n, inRoute };
      handles.push(handle);
      return stack.push("handle");
    } else if (/^handle_path$|^handle_errors$/.test(tokens[0])) {
      problems.push(`line ${n}: ${tokens[0]} isn't supported by this check`);
    } else if (tokens[0] === "respond") {
      const matcher = tokens[1]?.startsWith("@") ? tokens[1].slice(1) : null;
      responds.push({ matcher, status: tokens.at(-1), line: n, inRoute });
    } else if (handle && tokens[0] === "reverse_proxy") {
      handle.upstream = tokens[1];
    } else if (handle && tokens[0] === "file_server") {
      handle.fileServer = true;
    } else if (tokens[0] === "file_server") {
      problems.push(`line ${n}: file_server outside a handle block isn't supported by this check`);
    } else if (handle && tokens[0] === "import") {
      const body = snippets.get(tokens[1]);
      if (!body) problems.push(`line ${n}: unknown snippet ${tokens[1]}`);
      else if (!body.some((l) => /^reverse_proxy \{args(\[0\]|\.0)\}/.test(l)))
        problems.push(`line ${n}: snippet ${tokens[1]} must "reverse_proxy {args[0]}"`);
      else handle.upstream = tokens[2];
    } else if (tokens[0] === "reverse_proxy") {
      problems.push(`line ${n}: reverse_proxy outside a handle block isn't supported by this check`);
    }
    if (opensBlock(line)) stack.push("other");
  });

  if (stack.length) problems.push("unbalanced braces");
  for (const h of handles) {
    if (h.matcher) {
      const m = matchers.get(h.matcher);
      if (!m) problems.push(`line ${h.line}: handle uses undefined matcher @${h.matcher}`);
      else if (!m.paths) problems.push(`line ${m.line}: @${h.matcher} must be a path matcher ("@name path ...")`);
      else h.paths = m.paths;
    }
  }
  return { problems, handles, matchers, responds, routeLines };
}

// Caddy's path matcher: exact, or one leading/trailing "*" (prefix/suffix/substring); case-insensitive.
function caddyPathMatches(pattern, path) {
  const p = pattern.toLowerCase();
  const s = path.toLowerCase();
  const stars = p.split("*").length - 1;
  if (stars === 0) return s === p;
  if (stars === 1 && p.endsWith("*")) return s.startsWith(p.slice(0, -1));
  if (stars === 1 && p.startsWith("*")) return s.endsWith(p.slice(1));
  if (stars === 2 && p.startsWith("*") && p.endsWith("*")) return s.includes(p.slice(1, -1));
  throw new Error(`unsupported path pattern ${pattern}`);
}

// ------------------------------------------------------------------ the contract

function expectedRoutes(env) {
  const routes = new Map(); // pattern -> { upstream, owner }
  const add = (prefix, upstream, owner) => {
    routes.set(prefix, { upstream, owner });
    routes.set(`${prefix}/*`, { upstream, owner });
  };
  for (const [service, config] of Object.entries(SERVICES)) {
    for (const prefix of config.prefixes) add(prefix, env.serviceUpstream(service), service);
  }
  for (const [zone, config] of Object.entries(ZONES)) {
    if (zone === DEFAULT_ZONE) continue; // the catch-all serves the default zone
    for (const prefix of [...config.prefixes, ...(config.assetPrefix ? [config.assetPrefix] : [])]) {
      add(prefix, env.zoneUpstream(zone), zone);
    }
  }
  return routes;
}

function probePaths(env) {
  const prefixes = [
    ...Object.values(SERVICES).flatMap((c) => c.prefixes),
    ...Object.values(ZONES).flatMap((c) => [...c.prefixes, ...(c.assetPrefix ? [c.assetPrefix] : [])]),
  ];
  const paths = new Set(["/", "/products", "/products/42", "/search", "/login", "/healthz", "/api", "/api/other"]);
  paths.add("/_next/static/chunks/app.js");
  for (const prefix of prefixes) {
    for (const suffix of ["", "/", "/x", "/x/y.js", "x", "-x", "s"]) paths.add(prefix + suffix);
    paths.add(`${prefix}/_next/static/chunks/a.js`);
  }
  for (const extra of env.extras) paths.add(extra.pattern.replace("*", "_original-stack-frames"));
  return [...paths];
}

function check(env) {
  const differences = [];
  let text;
  try {
    text = readFileSync(env.file, "utf8");
  } catch (error) {
    return [`can't read ${env.file}: ${error.message}`];
  }
  const parsed = parseCaddyfile(text);
  differences.push(...parsed.problems);

  const catchAll = parsed.handles.filter((h) => !h.paths);
  const routed = parsed.handles.filter((h) => h.paths);
  const defaultUpstream = env.zoneUpstream(DEFAULT_ZONE);
  if (catchAll.length !== 1) {
    differences.push(`expected exactly one catch-all "handle {" for ${DEFAULT_ZONE}, found ${catchAll.length}`);
  } else if (catchAll[0].upstream !== defaultUpstream) {
    differences.push(`catch-all goes to ${catchAll[0].upstream}, expected ${defaultUpstream} (${DEFAULT_ZONE})`);
  }

  // 1. Declared patterns vs the contract.
  const expected = expectedRoutes(env);
  const seen = new Map();
  for (const h of routed) {
    for (const pattern of h.paths) {
      if (seen.has(pattern)) differences.push(`${pattern} is routed twice (lines ${seen.get(pattern)} and ${h.line})`);
      seen.set(pattern, h.line);
      const want = expected.get(pattern);
      const extra = env.extras.find((e) => e.pattern === pattern);
      if (want) {
        if (h.upstream !== want.upstream)
          differences.push(`${pattern} -> ${describe(h)}, expected ${want.upstream} (${want.owner})`);
      } else if (extra?.fileServer) {
        if (!h.fileServer) differences.push(`${pattern} -> ${describe(h)}, expected file_server`);
      } else if (extra) {
        const match = extra.upstream.exec(h.upstream ?? "");
        if (!match) differences.push(`${pattern} -> ${h.upstream}, expected ${extra.upstream}`);
        else if (match[1] && match[1] !== defaultUpstream)
          differences.push(`${pattern} defaults to ${match[1]}, expected ${defaultUpstream}`);
      } else {
        const hint = /[^/]\*$/.test(pattern) ? ' (not segment-safe: use "/x" and "/x/*")' : "";
        differences.push(`unexpected route ${pattern} -> ${describe(h)} at line ${h.line}${hint}`);
      }
    }
  }
  for (const [pattern, want] of expected) {
    if (!seen.has(pattern)) differences.push(`missing route ${pattern} -> ${want.upstream} (${want.owner})`);
  }

  // 2. Probe paths through Caddy's first-match order vs web-kit's ownerOf().
  for (const path of probePaths(env)) {
    const handle = routed.find((h) => h.paths.some((p) => caddyPathMatches(p, path))) ?? catchAll[0];
    const got = handle ? describe(handle) : "(nothing)";
    const owner = ownerOf(path);
    const extra = owner === DEFAULT_ZONE && env.extras.find((e) => caddyPathMatches(e.pattern, path));
    const want = extra ? null : owner in SERVICES ? env.serviceUpstream(owner) : env.zoneUpstream(owner);
    const ok = extra ? (extra.fileServer ? handle?.fileServer === true : extra.upstream.test(got)) : got === want;
    if (!ok) {
      const expected = want ?? (extra.fileServer ? "file_server" : extra.upstream);
      differences.push(`probe ${path}: Caddy -> ${got}, web-kit owner ${owner} -> ${expected}`);
    }
  }

  // 3. Production only: the origin secret is checked, inside the ordered route block, before anything is proxied.
  if (env.originCheck) {
    const gate = /^\s*@(\S+)\s+not\s+header\s+X-Origin-Verify\s+\{\$ORIGIN_VERIFY\}\s*$/m.exec(text);
    const respond = gate && parsed.responds.find((r) => r.matcher === gate[1] && r.status === "403");
    if (!gate) differences.push('missing the "@name not header X-Origin-Verify {$ORIGIN_VERIFY}" matcher');
    else if (!respond) differences.push(`missing "respond @${gate[1]} ... 403"`);
    else if (!respond.inRoute) differences.push("the origin check must sit inside the route block");
    if (parsed.handles.some((h) => !h.inRoute)) differences.push("every handle must sit inside the route block");
    if (respond && parsed.handles.some((h) => h.line < respond.line))
      differences.push("the origin check must come before the first handle");
  }
  return differences;
}

let failed = false;
const owners = [...Object.keys(SERVICES), ...Object.keys(ZONES)].join(", ");
console.log(`check-routes: contract from web-kit (${owners}; default ${DEFAULT_ZONE})`);
for (const env of ENVIRONMENTS) {
  const differences = check(env);
  const label = env.file.startsWith(root) ? env.file.slice(root.length + 1).replaceAll("\\", "/") : env.file;
  if (differences.length === 0) {
    console.log(`  ok   ${label}`);
  } else {
    failed = true;
    console.log(`  FAIL ${label}`);
    for (const difference of differences) console.log(`         - ${difference}`);
  }
}
process.exit(failed ? 1 : 0);
