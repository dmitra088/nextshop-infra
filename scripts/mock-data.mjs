#!/usr/bin/env node
// Local mock data for the backend databases (docs/backend/database.md, "Local mock data"): ten mock shoppers with
// orders in every status, their order history, returns at every stage, carts, wishlists and saved addresses in
// order_db, plus the matching stock reservations, a draft, an archived and an out-of-stock product in catalog_db.
// Local development only: it refuses any database that isn't on this machine.
//
//   npm run db:migrate                                  # first: the tables and the catalog seed
//   npm run db:mock                                     # fill an empty order_db
//   npm run db:mock -- --reset                          # wipe order_db and the stock reservations, then fill again
//   npm run db:mock -- --reset --user you@example.com   # the same, plus that local account's own data (--user repeats)
//
// Use --user only with a customer account you signed up yourself, never the e2e accounts or the design-compare
// account (database.md, "Local mock data"). The mock shoppers exist only in order_db, so nobody can sign in as them;
// they fill the admin views. Runs with the same options write the same data (a fixed random seed), with dates relative
// to now, so recent orders stay recent.
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";

const USAGE = `Usage: npm run db:mock [-- [--reset] [--user <email>]...]

  --reset          delete every order, cart, wishlist, address and return in the local order_db and every stock
                   reservation in catalog_db (restocking what they held), then write the mock data again
  --user <email>   also give this local customer account (auth_db) a cart, a wishlist, an address, four orders and
                   a return; repeat it for more accounts. Once order_db has data, add --reset:
                   npm run db:mock -- --reset --user you@example.com`;

/** The orders' ship_name and the address book's name allow 80 characters; sign-up allows longer names. */
const NAME_MAX = 80;

// --- Arguments and connections --------------------------------------------------------------------------------------

function fail(message) {
  console.error(`db:mock: ${message}`);
  process.exit(1);
}

const args = process.argv.slice(2);
const reset = args.includes("--reset");
const emailSet = new Set();
for (let i = 0; i < args.length; i++) {
  // npm forwards a second `--` (`npm run db:mock -- --reset -- --user ...`) as an argument.
  if (args[i] === "--" || args[i] === "--reset") continue;
  if (args[i] === "--help" || args[i] === "-h") {
    console.log(USAGE);
    process.exit(0);
  }
  if (args[i] === "--user") {
    const email = (args[++i] ?? "").trim().toLowerCase();
    if (!email.includes("@") || email.startsWith("-")) fail(`--user needs an email address\n\n${USAGE}`);
    emailSet.add(email);
    continue;
  }
  fail(`unknown argument ${args[i]}\n\n${USAGE}`);
}
const userEmails = [...emailSet];

let pg;
try {
  // pg is order-service's dependency; resolving it from there avoids a root dependency for one dev script.
  pg = createRequire(new URL("../services/order-service/package.json", import.meta.url))("pg");
} catch {
  fail("can't load pg from services/order-service: run `npm run clone` and `npm install` at the workspace root first");
}

// The dev container's roles and databases (dev/postgres/initdb/01-init.sh); override with the *_DATABASE_URL variables.
const URLS = {
  auth: process.env.AUTH_DATABASE_URL ?? "postgres://auth_user:auth_dev_password@127.0.0.1:55432/auth_db",
  catalog:
    process.env.CATALOG_DATABASE_URL ?? "postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db",
  order: process.env.ORDER_DATABASE_URL ?? "postgres://order_user:order_dev_password@127.0.0.1:55432/order_db",
};
for (const [name, url] of Object.entries(URLS)) {
  // The host pg really connects to: a ?host= parameter (or PGHOST, for an empty host) overrides the URL's own host.
  const { host } = new pg.Client({ connectionString: url });
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    fail(`${name} database is on ${host}; mock data is only for databases on this machine`);
  }
}

async function connect(name) {
  const client = new pg.Client({ connectionString: URLS[name], application_name: "db-mock" });
  try {
    await client.connect();
  } catch (error) {
    if (error.code === "ECONNREFUSED") {
      fail(`Postgres isn't running on ${client.host}:${client.port}: start it with \`npm run gateway:up\``);
    }
    fail(`can't connect to ${name}_db: ${error.message}`);
  }
  return client;
}

// --- Deterministic randomness and time ------------------------------------------------------------------------------

/** mulberry32: a tiny seeded PRNG, so every run builds the same mock data. */
function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = seeded(20261119);
const between = (min, max) => min + rand() * (max - min);
const pick = (list) => list[Math.floor(rand() * list.length)];
const chance = (p) => rand() < p;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const now = new Date();
// Whole seconds, so every derived timestamp is too.
now.setUTCMilliseconds(0);
const ago = (days) => new Date(now.getTime() - Math.round(days * DAY));
const plusHours = (date, hours) => new Date(date.getTime() + Math.round(hours * HOUR));
const plusSeconds = (date, seconds) => new Date(date.getTime() + seconds * 1000);
/** The UTC calendar date of `date` plus `days`, as web-kit's addDays and database.md's estimated_delivery. */
const utcDatePlus = (date, days) => new Date(date.getTime() + days * DAY).toISOString().slice(0, 10);

// --- Who shops ------------------------------------------------------------------------------------------------------

/** 32 characters, like Better Auth's ids, and obviously not a real one. */
const mockId = (prefix, n) => `${prefix}${String(n).padStart(32 - prefix.length, "0")}`;
const MOCK_ADMIN_ID = mockId("mockadmin", 1);

const address = (line1, city, postcode, phone) => ({ line1, city, postcode, phone });
const SHOPPERS = [
  ["Aarav Sharma", [address("221 100 Feet Rd, Indiranagar", "Bengaluru", "560038", "+91 98860 11223")]],
  [
    "Meera Iyer",
    [
      address("14 Besant Ave, Adyar", "Chennai", "600020", "+91 94440 22334"),
      address("Block B, 4 Rajiv Gandhi Salai, Taramani", "Chennai", "600113", "+91 94440 22334"),
    ],
  ],
  ["Rohan Mehta", [address("B-702 Sea Breeze, Carter Rd, Bandra West", "Mumbai", "400050", "+91 98200 33445")]],
  ["Ananya Reddy", [address("8-2-293 Road No. 10, Banjara Hills", "Hyderabad", "500034", "+91 99490 44556")]],
  ["Kabir Singh", [address("C-45 Defence Colony", "New Delhi", "110024", "+91 98110 55667")]],
  ["Isha Patel", [address("17 Satellite Rd, Jodhpur", "Ahmedabad", "380015", "+91 98250 66778")]],
  ["Vikram Nair", [address("3rd Floor, 22 Shanmugham Rd, Marine Drive", "Kochi", "682031", "+91 94470 77889")]],
  ["Sara Thomas", [address("Flat 3B, Lane 5, Koregaon Park", "Pune", "411001", "+91 98900 88990")]],
  ["Arjun Das", [address("12 Park St, Mullick Bazar", "Kolkata", "700016", "+91 98300 99001")]],
  [
    "Neha Kapoor",
    [
      address("No. 9, 4th Cross, Jayanagar 4th Block", "Bengaluru", "560011", "+91 99000 10112"),
      address("Tower C, Embassy Golf Links, Domlur", "Bengaluru", "560071", "+91 99000 10112"),
    ],
  ],
].map(([name, addresses], index) => ({
  id: mockId("mockuser", index + 1),
  name,
  email: `${name.toLowerCase().replace(" ", ".")}@example.com`,
  addresses: addresses.map((entry) => ({ name, ...entry })),
  mock: true,
}));

async function readAuthAccounts(emails) {
  const client = new pg.Client({ connectionString: URLS.auth, application_name: "db-mock" });
  try {
    await client.connect();
  } catch (error) {
    if (emails.length > 0) fail(`can't read auth_db for --user: ${error.message}`);
    console.warn(`db:mock: auth_db unreachable (${error.message}); admin events use a mock admin id`);
    return { adminId: MOCK_ADMIN_ID, accounts: [] };
  }
  try {
    const {
      rows: [auth],
    } = await client.query(`SELECT to_regclass('public."user"') IS NOT NULL AS ready`);
    if (!auth.ready) {
      const hint = "auth-service creates them on its first start (`npm run dev`), as does `npm run admin:create`";
      if (emails.length > 0) fail(`auth_db has no tables yet, so there's no account for --user: ${hint}`);
      console.warn(`db:mock: auth_db has no tables yet (${hint}); admin events use a mock admin id`);
      return { adminId: MOCK_ADMIN_ID, accounts: [] };
    }
    const admin = await client.query(`SELECT id FROM "user" WHERE role = 'admin' ORDER BY "createdAt" LIMIT 1`);
    const { rows } = await client.query(`SELECT id, name, email, role FROM "user" WHERE lower(email) = ANY($1)`, [
      emails,
    ]);
    const accounts = emails.map((email) => {
      const row = rows.find((candidate) => candidate.email.toLowerCase() === email);
      if (!row) fail(`no local account with the email ${email} (sign up at http://localhost:3000/register first)`);
      if (row.role === "admin") fail(`${email} is an admin account; give mock data to a customer account`);
      return row;
    });
    return { adminId: admin.rows[0]?.id ?? MOCK_ADMIN_ID, accounts };
  } finally {
    await client.end();
  }
}

// --- Catalog: extras, and what can be ordered ------------------------------------------------------------------------

/** The seeded low-stock items (database.md) and the product this script puts out of stock stay out of mock orders. */
const LOW_STOCK_IDS = [3, 13, 21, 44];
const OUT_OF_STOCK_ID = 12;

const EXTRA_PRODUCTS = [
  {
    key: "draft",
    name: "Studio Over-Ear Monitor, 3rd gen",
    brand: "Aurelis Audio",
    priceCents: 27900,
    rating: 0,
    reviewCount: 0,
    status: "draft",
    stock: 0,
    colours: [
      ["Matte black", "#171717"],
      ["Sand", "#c9c5bd"],
    ],
  },
  {
    key: "archived",
    name: "Everyday Wireless Earbuds, 1st gen",
    brand: "Aurelis Audio",
    priceCents: 6900,
    rating: 4.1,
    reviewCount: 3870,
    status: "archived",
    stock: 40,
    colours: [],
  },
];

/** Old reservations prepareCatalog removed, reported once both transactions have committed. */
let cleared;

async function prepareCatalog(catalog) {
  // order_db is empty (or was just wiped), so every reservation left in catalog_db belongs to an order that no longer
  // exists: give back what the live ones hold, then remove them all.
  const restocked = await catalog.query(`
    UPDATE products p SET stock = p.stock + held.qty, updated_at = now()
    FROM (
      SELECT i.product_id, sum(i.qty)::int AS qty
      FROM stock_reservation_items i JOIN stock_reservations r USING (order_id)
      WHERE r.status = 'reserved'
      GROUP BY i.product_id
    ) held
    WHERE p.id = held.product_id`);
  const removed = await catalog.query("DELETE FROM stock_reservations");
  // Reported after COMMIT: a run that fails rolls this back too.
  cleared = removed.rowCount > 0 ? { reservations: removed.rowCount, products: restocked.rowCount } : undefined;

  // The headphones leaf, where product 1 lives.
  const {
    rows: [leaf],
  } = await catalog.query("SELECT category_id FROM products WHERE id = 1");
  if (!leaf) fail("catalog_db has no product 1: run `npm run db:migrate` first");

  const extras = {};
  for (const extra of EXTRA_PRODUCTS) {
    const found = await catalog.query("SELECT id FROM products WHERE name = $1 ORDER BY id LIMIT 1", [extra.name]);
    let id = found.rows[0]?.id;
    if (id === undefined) {
      const inserted = await catalog.query(
        `INSERT INTO products (name, brand, price_cents, rating, review_count, category_id, stock, status, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
        [
          extra.name,
          extra.brand,
          extra.priceCents,
          extra.rating,
          extra.reviewCount,
          leaf.category_id,
          extra.stock,
          extra.status,
          ago(150),
        ]
      );
      id = inserted.rows[0].id;
      for (const [position, [name, hex]] of extra.colours.entries()) {
        await catalog.query("INSERT INTO product_colours (product_id, position, name, hex) VALUES ($1, $2, $3, $4)", [
          id,
          position,
          name,
          hex,
        ]);
      }
    } else {
      await catalog.query("UPDATE products SET status = $2, stock = $3, updated_at = now() WHERE id = $1", [
        id,
        extra.status,
        extra.stock,
      ]);
    }
    extras[extra.key] = id;
  }
  await catalog.query("UPDATE products SET stock = 0, updated_at = now() WHERE id = $1", [OUT_OF_STOCK_ID]);

  const { rows: products } = await catalog.query(
    "SELECT id, name, price_cents, status, stock FROM products ORDER BY id"
  );
  const { rows: colours } = await catalog.query(
    "SELECT product_id, name FROM product_colours ORDER BY product_id, position"
  );
  const byId = new Map(products.map((product) => [product.id, { ...product, colours: [] }]));
  for (const colour of colours) byId.get(colour.product_id)?.colours.push(colour.name);

  const orderable = [...byId.values()].filter(
    (product) =>
      product.status === "active" &&
      product.id <= 72 &&
      product.id !== OUT_OF_STOCK_ID &&
      !LOW_STOCK_IDS.includes(product.id) &&
      product.stock >= 50
  );
  if (orderable.length < 40) {
    fail(
      `only ${orderable.length} seeded products are active with 50 or more units; the mock orders need 40. Undo the ` +
        'catalog changes, or reset catalog_db (docs/backend/README.md, "Reset one database")'
    );
  }
  return { byId, orderable, extras };
}

// --- Orders ---------------------------------------------------------------------------------------------------------

const PAYMENTS = [
  ["card", 0.55],
  ["upi", 0.3],
  ["netbanking", 0.15],
];
function payment() {
  let roll = rand();
  for (const [method, weight] of PAYMENTS) {
    if ((roll -= weight) < 0)
      return method === "card" ? { method, last4: String(1000 + Math.floor(rand() * 9000)) } : { method };
  }
  return { method: "upi" };
}

/** An order or cart line. Without a colour it picks one of the product's colours, or '' when it has none. */
function line(product, colour, qty = 1) {
  const chosen = colour ?? (product.colours.length > 0 ? pick(product.colours) : "");
  const valid = product.colours.length === 0 ? chosen === "" : product.colours.includes(chosen);
  if (!valid) fail(`product ${product.id} has no colour "${chosen}" (it has: ${product.colours.join(", ") || "none"})`);
  return { productId: product.id, name: product.name, colour: chosen, qty, unitPriceCents: product.price_cents };
}

function randomLines(catalog, count) {
  const lines = [];
  while (lines.length < count) {
    const product = pick(catalog.orderable);
    if (lines.some((existing) => existing.productId === product.id)) continue;
    lines.push(line(product, undefined, chance(0.8) ? 1 : chance(0.75) ? 2 : 3));
  }
  return lines;
}

/** Builds an order and its events. Timestamps follow database.md's transition table. */
function order(shopper, shipTo, { status, placedAt, lines, pay = payment(), adminId, reason }) {
  const subtotalCents = lines.reduce((sum, item) => sum + item.unitPriceCents * item.qty, 0);
  const taxCents = Math.round((subtotalCents * 8) / 100);
  const result = {
    id: randomUUID(),
    user: shopper,
    status,
    shipTo,
    payment: pay,
    lines,
    subtotalCents,
    taxCents,
    totalCents: subtotalCents + taxCents,
    placedAt,
    shippedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    events: [],
  };
  if (status === "failed") {
    // Reserve answered 409 a moment after the insert, or the reconciler gave up after 5 minutes.
    const at = reason === "expired" ? plusSeconds(placedAt, 330) : plusSeconds(placedAt, 3);
    result.events.push({ status: "failed", actor: "system", actorId: null, note: reason, at });
    return result;
  }
  result.events.push({
    status: "processing",
    actor: "user",
    actorId: shopper.id,
    note: null,
    at: plusSeconds(placedAt, 2),
  });
  if (status === "cancelled") {
    result.cancelledAt = plusHours(placedAt, between(2, 20));
    result.events.push({
      status: "cancelled",
      actor: "admin",
      actorId: adminId,
      note: "Cancelled at the customer's request",
      at: result.cancelledAt,
    });
  }
  if (status === "in-transit" || status === "delivered") {
    result.shippedAt = plusHours(placedAt, between(10, 26));
    result.events.push({ status: "in-transit", actor: "admin", actorId: adminId, note: null, at: result.shippedAt });
  }
  if (status === "delivered") {
    result.deliveredAt = plusHours(result.shippedAt, between(40, 90));
    result.events.push({ status: "delivered", actor: "admin", actorId: adminId, note: null, at: result.deliveredAt });
  }
  return result;
}

/** About 40 orders across the mock shoppers, with every status represented. */
function mockOrders(catalog, adminId) {
  const plan = [
    ...[0.05, 0.3, 0.7, 1.2].map((days) => ["processing", days]),
    ...[1.7, 2.4, 3.1, 3.9, 4.6].map((days) => ["in-transit", days]),
    ...[2.5, 9, 23, 58].map((days) => ["cancelled", days]),
    ...[3, 10].map((days, i) => ["failed", days, i === 0 ? "expired" : "out_of_stock"]),
  ];
  // Delivered: denser in the last month, so returns have candidates inside the 30-day window.
  for (let i = 0; i < 27; i++) plan.push(["delivered", i < 12 ? 5.5 + i * 2 : 30 + (i - 12) * 6 + between(0, 5)]);

  const orders = [];
  const placedBy = new Map();
  plan.forEach(([status, days, reason], index) => {
    // The first ten orders go round the shoppers, so everyone has history; the rest are random.
    const shopper = index < SHOPPERS.length ? SHOPPERS[index] : pick(SHOPPERS);
    // Shoppers with two addresses alternate, so their address book has a default and a second address.
    const count = placedBy.get(shopper.id) ?? 0;
    placedBy.set(shopper.id, count + 1);
    const shipTo = shopper.addresses[count % shopper.addresses.length];
    const placedAt = ago(days + between(0, 0.04));
    let lines = randomLines(catalog, chance(0.55) ? 1 : chance(0.6) ? 2 : 3);
    if (status === "failed" && reason === "out_of_stock")
      lines = [line(catalog.byId.get(OUT_OF_STOCK_ID), undefined, 1)];
    orders.push(order(shopper, shipTo, { status, placedAt, lines, adminId, reason }));
  });

  // The archived earbuds were bought while they were still on sale: they show "No longer available" on old orders.
  const archived = catalog.byId.get(catalog.extras.archived);
  const old = orders
    .filter((candidate) => candidate.status === "delivered" && candidate.placedAt < ago(60))
    .slice(0, 2);
  for (const target of old) {
    target.lines = [line(archived, undefined, 1), ...target.lines.slice(0, 1)];
    target.subtotalCents = target.lines.reduce((sum, item) => sum + item.unitPriceCents * item.qty, 0);
    target.taxCents = Math.round((target.subtotalCents * 8) / 100);
    target.totalCents = target.subtotalCents + target.taxCents;
  }
  return orders;
}

/** A local account's own history: database.md's two demo orders, a processing one and an old one with a refund. */
function accountOrders(catalog, account, adminId) {
  const p = (id) => catalog.byId.get(id);
  return [
    order(account, account.addresses[0], {
      status: "delivered",
      placedAt: ago(41),
      lines: [line(p(27), undefined, 1), line(p(55), undefined, 2)],
      pay: { method: "netbanking" },
      adminId,
    }),
    order(account, account.addresses[0], {
      status: "delivered",
      placedAt: ago(6),
      lines: [line(p(1), "Matte black", 1), line(p(15), undefined, 1)],
      pay: { method: "card", last4: "4242" },
      adminId,
    }),
    order(account, account.addresses[0], {
      status: "in-transit",
      placedAt: ago(1),
      lines: [line(p(6), "Slate", 1)],
      pay: { method: "upi" },
      adminId,
    }),
    order(account, account.addresses[0], {
      status: "processing",
      placedAt: ago(0.1),
      lines: [line(p(42), undefined, 1)],
      pay: { method: "card", last4: "4242" },
      adminId,
    }),
  ].map((built, index) => {
    // database.md's demo-order dates: placed 6 days ago, shipped 5, delivered 2; in transit since 12 hours ago.
    if (index === 1) {
      built.shippedAt = ago(5);
      built.deliveredAt = ago(2);
    }
    if (index === 2) built.shippedAt = ago(0.5);
    for (const event of built.events) {
      if (event.status === "in-transit") event.at = built.shippedAt;
      if (event.status === "delivered") event.at = built.deliveredAt;
    }
    return built;
  });
}

// --- Returns --------------------------------------------------------------------------------------------------------

const RETURN_PLAN = [
  { status: "requested", minAge: 1, reason: "changed_mind", refundMethod: "original" },
  { status: "approved", minAge: 3, reason: "doesnt_fit", refundMethod: "credit" },
  {
    status: "rejected",
    minAge: 4,
    reason: "changed_mind",
    refundMethod: "original",
    note: "The item shows signs of use.",
  },
  { status: "received", minAge: 6, reason: "damaged", refundMethod: "original" },
  { status: "refunded", minAge: 10, reason: "not_as_described", refundMethod: "original" },
  { status: "refunded", minAge: 35, reason: "wrong_item", refundMethod: "credit" },
  { status: "refunded", minAge: 50, reason: "damaged", refundMethod: "original" },
];
const STEPS = {
  requested: [],
  approved: ["approved"],
  rejected: ["rejected"],
  received: ["approved", "received"],
  refunded: ["approved", "received", "refunded"],
};

/** A return on `item` of a delivered order, with every step's timestamp before now (database.md's returns rules). */
function buildReturn(target, item, spec, adminId) {
  const offsets = [
    between(0.5, 3) * DAY,
    ...STEPS[spec.status].map((step) => (step === "received" ? between(1.5, 3) : between(0.5, 1.5)) * DAY),
  ];
  const room = now.getTime() - HOUR - target.deliveredAt.getTime();
  const total = offsets.reduce((sum, offset) => sum + offset, 0);
  const scale = total > room ? room / total : 1;
  let at = target.deliveredAt.getTime();
  const times = offsets.map((offset) => new Date((at += Math.round(offset * scale))));
  const lineCents = item.unitPriceCents * item.qty;
  const result = {
    order: target,
    item,
    status: spec.status,
    reason: spec.reason,
    refundMethod: spec.refundMethod,
    refundCents: lineCents + Math.round((lineCents * 8) / 100),
    requestedAt: times[0],
    stamps: {},
    events: [{ status: "requested", actor: "user", actorId: target.user.id, note: null, at: times[0] }],
  };
  STEPS[spec.status].forEach((step, i) => {
    result.stamps[step] = times[i + 1];
    result.events.push({
      status: step,
      actor: "admin",
      actorId: adminId,
      note: step === "rejected" ? spec.note : null,
      at: times[i + 1],
    });
  });
  return result;
}

function mockReturns(orders, adminId) {
  const delivered = orders
    .filter((candidate) => candidate.status === "delivered" && candidate.user.mock)
    .sort((a, b) => b.deliveredAt - a.deliveredAt);
  const used = new Set();
  return RETURN_PLAN.map((spec) => {
    const target = delivered.find(
      (candidate) => !used.has(candidate.id) && (now - candidate.deliveredAt) / DAY >= spec.minAge
    );
    if (!target) fail(`no delivered order old enough for a ${spec.status} return`);
    used.add(target.id);
    return buildReturn(target, target.lines[0], spec, adminId);
  });
}

// --- Carts, wishlists, addresses --------------------------------------------------------------------------------------

function mockCarts(catalog) {
  const p = (id) => catalog.byId.get(id);
  const special = [
    [line(p(13), undefined, 1)], // low stock: 2 left
    [line(p(OUT_OF_STOCK_ID), undefined, 1)], // out of stock: blocks checkout
    [line(p(catalog.extras.archived), undefined, 1)], // archived after it was added: unavailable
    [],
    [],
  ];
  return special.map((extra, index) => {
    const lines = [...randomLines(catalog, index < 3 ? 1 : 2), ...extra];
    return { user: SHOPPERS[index], lines };
  });
}

function mockWishlists(catalog) {
  const owners = [0, 2, 4, 5, 7, 9];
  return owners.map((owner, index) => {
    const ids = new Set();
    const size = 2 + Math.floor(rand() * 4);
    while (ids.size < size) ids.add(pick(catalog.orderable).id);
    if (index === 1) ids.add(OUT_OF_STOCK_ID);
    if (index === 3) ids.add(catalog.extras.archived);
    return { user: SHOPPERS[owner], productIds: [...ids] };
  });
}

/** What place-order's upsert would have saved: one row per distinct ship-to, the first one the default. */
function savedAddresses(orders) {
  const rows = new Map();
  for (const placed of [...orders].sort((a, b) => a.placedAt - b.placedAt)) {
    if (placed.status === "failed") continue;
    const key = [placed.user.id, placed.shipTo.name, placed.shipTo.line1, placed.shipTo.postcode]
      .join("|")
      .toLowerCase();
    const promoted = placed.events[0].at;
    const existing = rows.get(key);
    if (existing) {
      existing.lastUsedAt = promoted;
      continue;
    }
    const isDefault = ![...rows.values()].some((row) => row.userId === placed.user.id);
    rows.set(key, { userId: placed.user.id, ...placed.shipTo, isDefault, createdAt: promoted, lastUsedAt: promoted });
  }
  return [...rows.values()];
}

// --- Writing --------------------------------------------------------------------------------------------------------

async function writeReservations(catalog, orders) {
  for (const placed of orders) {
    if (placed.status === "failed") {
      // The release found no reservation and left a tombstone.
      const at = placed.events[0].at;
      await catalog.query(
        "INSERT INTO stock_reservations (order_id, status, created_at, released_at) VALUES ($1, 'released', $2, $2)",
        [placed.id, at]
      );
      continue;
    }
    const released = placed.status === "cancelled";
    await catalog.query(
      "INSERT INTO stock_reservations (order_id, status, created_at, released_at) VALUES ($1, $2, $3, $4)",
      [
        placed.id,
        released ? "released" : "reserved",
        plusSeconds(placed.placedAt, 1),
        released ? placed.cancelledAt : null,
      ]
    );
    const perProduct = new Map();
    for (const item of placed.lines) perProduct.set(item.productId, (perProduct.get(item.productId) ?? 0) + item.qty);
    for (const [productId, qty] of [...perProduct].sort(([a], [b]) => a - b)) {
      await catalog.query("INSERT INTO stock_reservation_items (order_id, product_id, qty) VALUES ($1, $2, $3)", [
        placed.id,
        productId,
        qty,
      ]);
      if (released) continue;
      const taken = await catalog.query(
        "UPDATE products SET stock = stock - $2, updated_at = now() WHERE id = $1 AND stock >= $2",
        [productId, qty]
      );
      if (taken.rowCount !== 1) {
        fail(
          `product ${productId} doesn't have ${qty} units left; reset catalog_db ` +
            '(docs/backend/README.md, "Reset one database")'
        );
      }
    }
  }
}

async function writeOrders(db, orders, returns, carts, wishlists, addresses) {
  for (const placed of [...orders].sort((a, b) => a.placedAt - b.placedAt)) {
    const lastEvent = placed.events.at(-1).at;
    const {
      rows: [inserted],
    } = await db.query(
      `INSERT INTO orders (id, user_id, email, status, subtotal_cents, tax_cents, delivery_cents, total_cents, ship_name,
         ship_line1, ship_city, ship_postcode, ship_phone, payment_method, payment_last4, placed_at, estimated_delivery,
         shipped_at, delivered_at, cancelled_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       RETURNING order_number`,
      [
        placed.id,
        placed.user.id,
        placed.user.email,
        placed.status,
        placed.subtotalCents,
        placed.taxCents,
        placed.totalCents,
        placed.shipTo.name,
        placed.shipTo.line1,
        placed.shipTo.city,
        placed.shipTo.postcode,
        placed.shipTo.phone,
        placed.payment.method,
        placed.payment.last4 ?? null,
        placed.placedAt,
        utcDatePlus(placed.placedAt, 5),
        placed.shippedAt,
        placed.deliveredAt,
        placed.cancelledAt,
        lastEvent,
      ]
    );
    placed.orderNumber = inserted.order_number;
    for (const [position, item] of placed.lines.entries()) {
      const {
        rows: [row],
      } = await db.query(
        `INSERT INTO order_items (order_id, position, product_id, name, colour, qty, unit_price_cents)
         VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [placed.id, position, item.productId, item.name, item.colour, item.qty, item.unitPriceCents]
      );
      item.id = row.id;
    }
    for (const event of placed.events) {
      await db.query(
        "INSERT INTO order_events (order_id, status, actor, actor_id, note, at) VALUES ($1, $2, $3, $4, $5, $6)",
        [placed.id, event.status, event.actor, event.actorId, event.note, event.at]
      );
    }
  }

  for (const entry of [...returns].sort((a, b) => a.requestedAt - b.requestedAt)) {
    const {
      rows: [row],
    } = await db.query(
      `INSERT INTO returns (order_id, order_item_id, user_id, qty, reason, refund_method, refund_cents, status,
         requested_at, approved_at, rejected_at, received_at, refunded_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id, return_number`,
      [
        entry.order.id,
        entry.item.id,
        entry.order.user.id,
        entry.item.qty,
        entry.reason,
        entry.refundMethod,
        entry.refundCents,
        entry.status,
        entry.requestedAt,
        entry.stamps.approved ?? null,
        entry.stamps.rejected ?? null,
        entry.stamps.received ?? null,
        entry.stamps.refunded ?? null,
        entry.events.at(-1).at,
      ]
    );
    entry.returnNumber = row.return_number;
    for (const event of entry.events) {
      await db.query(
        "INSERT INTO return_events (return_id, status, actor, actor_id, note, at) VALUES ($1, $2, $3, $4, $5, $6)",
        [row.id, event.status, event.actor, event.actorId, event.note, event.at]
      );
    }
  }

  for (const row of addresses) {
    await db.query(
      `INSERT INTO addresses (user_id, name, line1, city, postcode, phone, is_default, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [row.userId, row.name, row.line1, row.city, row.postcode, row.phone, row.isDefault, row.createdAt, row.lastUsedAt]
    );
  }

  for (const cart of carts) {
    const addedAt = ago(between(0.2, 6));
    for (const [i, item] of cart.lines.entries()) {
      // Lines added together keep their order (database.md: now() + i microseconds); here, i seconds.
      await db.query(
        "INSERT INTO cart_items (user_id, product_id, colour, qty, added_at) VALUES ($1, $2, $3, $4, $5)",
        [cart.user.id, item.productId, item.colour, item.qty, plusSeconds(addedAt, i)]
      );
    }
  }

  for (const wishlist of wishlists) {
    for (const productId of wishlist.productIds) {
      await db.query("INSERT INTO wishlist_items (user_id, product_id, added_at) VALUES ($1, $2, $3)", [
        wishlist.user.id,
        productId,
        ago(between(1, 60)),
      ]);
    }
  }
}

// --- Main -----------------------------------------------------------------------------------------------------------

const catalogDb = await connect("catalog");
const orderDb = await connect("order");

try {
  const {
    rows: [tables],
  } = await orderDb.query(
    "SELECT to_regclass('public.orders') IS NOT NULL AS orders, to_regclass('public.return_events') IS NOT NULL AS events"
  );
  const {
    rows: [view],
  } = await catalogDb.query("SELECT to_regclass('public.product_search') IS NOT NULL AS present");
  if (!tables.orders || !tables.events || !view.present)
    fail("the tables don't exist yet: run `npm run db:migrate` first");

  const {
    rows: [existing],
  } = await orderDb.query(`SELECT
    (SELECT count(*) FROM orders)::int + (SELECT count(*) FROM cart_items)::int +
    (SELECT count(*) FROM wishlist_items)::int + (SELECT count(*) FROM addresses)::int AS rows`);
  if (existing.rows > 0 && !reset) {
    const again = ["--reset", ...userEmails.flatMap((email) => ["--user", email])].join(" ");
    fail(
      `order_db already has data. Run \`npm run db:mock -- ${again}\` to replace it: that deletes every order, cart, ` +
        "wishlist, address and return in your local order_db."
    );
  }

  const { adminId, accounts } = await readAuthAccounts(userEmails);

  await catalogDb.query("BEGIN");
  await orderDb.query("BEGIN");

  if (reset) {
    await orderDb.query(
      "TRUNCATE return_events, returns, order_events, order_items, orders, cart_items, wishlist_items, addresses RESTART IDENTITY"
    );
    // ALTER SEQUENCE ... RESTART is transactional (setval isn't), so a run that fails leaves the numbers alone. Without
    // a value it goes back to the migration's START WITH: #1002 and R1001.
    await orderDb.query("ALTER SEQUENCE order_number_seq RESTART; ALTER SEQUENCE return_number_seq RESTART");
  }

  const catalog = await prepareCatalog(catalogDb);
  const realShoppers = accounts.map((account) => {
    const name = account.name.trim().slice(0, NAME_MAX).trim() || "Local Customer";
    return {
      id: account.id,
      name,
      email: account.email,
      addresses: [{ name, ...address("7 Lavelle Rd", "Bengaluru", "560001", "+91 90000 12345") }],
      mock: false,
    };
  });

  const orders = mockOrders(catalog, adminId);
  const returns = mockReturns(orders, adminId);
  for (const shopper of realShoppers) {
    const own = accountOrders(catalog, shopper, adminId);
    orders.push(...own);
    // The old delivered order was refunded; the recent one stays inside the 30-day window, ready to return.
    returns.push(buildReturn(own[0], own[0].lines[1], RETURN_PLAN[4], adminId));
  }
  const carts = mockCarts(catalog);
  const wishlists = mockWishlists(catalog);
  for (const shopper of realShoppers) {
    const p = (id) => catalog.byId.get(id);
    carts.push({ user: shopper, lines: [line(p(2), "Sand", 1), line(p(46), undefined, 2)] });
    wishlists.push({ user: shopper, productIds: [9, 18, 47] });
  }

  await writeReservations(catalogDb, orders);
  await writeOrders(orderDb, orders, returns, carts, wishlists, savedAddresses(orders));

  // Both transactions did all their work; commit order_db first, then catalog_db.
  await orderDb.query("COMMIT");
  await catalogDb.query("COMMIT");
  if (cleared) {
    console.log(
      `db:mock: catalog_db: ${cleared.reservations} old reservations removed, ${cleared.products} products restocked`
    );
  }

  // --- Summary ----------------------------------------------------------------------------------------------------
  const { rows: byStatus } = await orderDb.query(
    "SELECT status, count(*)::int AS n FROM orders GROUP BY status ORDER BY min(placed_at)"
  );
  const { rows: returnStatus } = await orderDb.query(
    "SELECT status, count(*)::int AS n FROM returns GROUP BY status ORDER BY status"
  );
  const {
    rows: [counts],
  } = await orderDb.query(`SELECT
    (SELECT count(*) FROM order_items)::int AS items, (SELECT count(*) FROM order_events)::int AS events,
    (SELECT count(*) FROM return_events)::int AS return_events, (SELECT count(*) FROM addresses)::int AS addresses,
    (SELECT count(*) FROM cart_items)::int AS cart_lines, (SELECT count(DISTINCT user_id) FROM cart_items)::int AS carts,
    (SELECT count(*) FROM wishlist_items)::int AS wishlist_items, (SELECT min(order_number) FROM orders) AS first,
    (SELECT max(order_number) FROM orders) AS last`);
  const {
    rows: [reservations],
  } = await catalogDb.query(`SELECT
    count(*) FILTER (WHERE status = 'reserved')::int AS reserved,
    count(*) FILTER (WHERE status = 'released' AND EXISTS (
      SELECT 1 FROM stock_reservation_items i WHERE i.order_id = r.order_id))::int AS released,
    count(*) FILTER (WHERE status = 'released' AND NOT EXISTS (
      SELECT 1 FROM stock_reservation_items i WHERE i.order_id = r.order_id))::int AS tombstones
    FROM stock_reservations r`);

  const list = (rows) => rows.map((row) => `${row.status} ${row.n}`).join(", ");
  console.log(
    `db:mock: order_db
  orders #${counts.first}-#${counts.last}: ${list(byStatus)} (pending and failed are hidden from every page)
  ${counts.items} order items, ${counts.events} order events
  returns: ${list(returnStatus)}; ${counts.return_events} return events
  ${counts.addresses} saved addresses, ${counts.carts} carts with ${counts.cart_lines} lines, ${counts.wishlist_items} wishlist items
db:mock: catalog_db
  stock reservations: ${reservations.reserved} reserved, ${reservations.released} released (cancelled), ${reservations.tombstones} tombstones (failed)
  product ${catalog.extras.draft} is a draft, ${catalog.extras.archived} is archived, ${OUT_OF_STOCK_ID} is out of stock
db:mock: ${SHOPPERS.length} mock shoppers (no sign-in)${realShoppers.length ? ` and ${realShoppers.map((s) => s.email).join(", ")}` : ""}; ` +
      `admin actions are by ${adminId === MOCK_ADMIN_ID ? "a mock admin" : "your local admin account"}`
  );
} catch (error) {
  await orderDb.query("ROLLBACK").catch(() => {});
  await catalogDb.query("ROLLBACK").catch(() => {});
  console.error("db:mock: nothing was written:", error.message);
  process.exitCode = 1;
} finally {
  await orderDb.end();
  await catalogDb.end();
}
