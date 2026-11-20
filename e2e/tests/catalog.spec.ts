import { createRequire } from "node:module";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { isLocalRun, workspaceRoot } from "./helpers";

// The storefront's catalog pages read catalog-service (docs/backend/integration.md, "Storefront"). Each test asks
// GET /api/catalog/* through the gateway first and expects the page to show that answer, so nothing here depends on the
// seed's numbers. The product states (the seed's low stock, and `npm run db:mock`'s product at stock 0, archived
// product and draft) are found at run time with one read-only query on catalog_db. Nothing here writes to a database.
//
// Local runs only until catalog-service is deployed (Phase 2, as for routing.spec.ts's service health tests); the
// catalog_db checks stay local after that. Pages read the catalog through Next's 30 s fetch cache, so run this on data
// that hasn't just changed.

const NOT_DEPLOYED = "catalog-service is deployed in Phase 2";

type ApiProduct = { id: string; name: string; priceCents: number; status: "active" | "archived"; stock: number };
type ProductList = { items: ApiProduct[]; total: number };
type DepartmentCount = { slug: string; name: string; count: number };

/** Matches products in more than one department of the seed catalog, so "Refine within" has a list to show. */
const SEARCH_TERM = "wireless";

/** The largest id the API accepts (`^[1-9]\d{0,8}$`), far beyond any the catalog has handed out. */
const UNKNOWN_ID = "999999999";
/** Not an id at all: the page answers 404 without asking catalog-service. */
const MALFORMED_ID = "abc";

/** Stock from 1 up to this shows "Only N left" on the product page (its LOW_STOCK_MAX). */
const LOW_STOCK_MAX = 5;

// web-kit's formatPrice and formatCount (commerce/format.ts), copied so a formatting change there fails here.
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const integers = new Intl.NumberFormat("en-US");
const formatPrice = (cents: number) => usd.format(cents / 100);
const formatCount = (n: number) => integers.format(n);
/** CatalogView's "72 products" beside the title. */
const resultLabel = (total: number) => `${formatCount(total)} ${total === 1 ? "product" : "products"}`;

async function api<T>(request: APIRequestContext, path: string): Promise<T> {
  const response = await request.get(`/api/catalog${path}`);
  expect(response.status(), `GET /api/catalog${path}`).toBe(200);
  return (await response.json()) as T;
}

/** The product cards' names under `scope`, in grid order. */
const cardNames = (scope: Locator) => scope.getByRole("article").getByRole("heading", { level: 3 });

/** A listing page: its title, the "N products" label and the first page's cards, all as the API answered. */
async function expectListing(page: Page, title: string, list: ProductList) {
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(title);
  await expect(main.getByText(resultLabel(list.total), { exact: true })).toBeVisible();
  await expect(cardNames(main)).toHaveText(list.items.map((item) => item.name));
}

/** The product page's name and price, as the API answered. */
async function expectProduct(page: Page, product: ApiProduct) {
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { level: 1 })).toHaveText(product.name);
  await expect(main.getByText(formatPrice(product.priceCents), { exact: true })).toBeVisible();
}

async function expectNotFound(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.status(), `${path} status`).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("We couldn't find that page.");
}

/**
 * A navigation block of the catalog rail. On mobile the rail lives in the filter sheet, so this opens it first; the
 * Filters button does nothing until the page has hydrated, hence the retry.
 */
async function railNav(page: Page, name: string) {
  const nav = page.getByRole("navigation", { name });
  const filters = page.getByRole("button", { name: /^Filters/ });
  if (await filters.isVisible()) {
    await expect(async () => {
      if (!(await nav.isVisible())) await filters.click();
      await expect(nav).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
  }
  await expect(nav).toBeVisible();
  return nav;
}

// ---------------------------------------------------------------------------------------------------------------------
// catalog_db, read-only and local only

type ProductStates = {
  lowStock: string | null;
  outOfStock: string | null;
  archived: string | null;
  draft: string | null;
};

type PgClient = {
  connect(): Promise<void>;
  query<Row>(sql: string): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
};
type PgModule = { Client: new (config: { connectionString: string; application_name: string }) => PgClient };

/** The same variable and default as scripts/mock-data.mjs: the dev Postgres from `npm run gateway:up`. */
const CATALOG_DATABASE_URL =
  process.env.CATALOG_DATABASE_URL ?? "postgres://catalog_user:catalog_dev_password@127.0.0.1:55432/catalog_db";

/** The lowest id in each state: the seed's low stock, and the mock data's product at stock 0, archived and draft. */
const PRODUCT_STATES_SQL = `SELECT
  (SELECT min(id) FROM products WHERE status = 'active' AND stock BETWEEN 1 AND ${LOW_STOCK_MAX})::text AS "lowStock",
  (SELECT min(id) FROM products WHERE status = 'active' AND stock = 0)::text AS "outOfStock",
  (SELECT min(id) FROM products WHERE status = 'archived')::text AS archived,
  (SELECT min(id) FROM products WHERE status = 'draft')::text AS draft`;

let productStates: Promise<ProductStates> | undefined;

/**
 * PRODUCT_STATES_SQL in a READ ONLY transaction, once per worker. pg is catalog-service's dependency; loading it from
 * there avoids a root dependency, as scripts/mock-data.mjs does.
 */
function readProductStates(): Promise<ProductStates> {
  productStates ??= (async () => {
    const manifest = join(workspaceRoot(), "services", "catalog-service", "package.json");
    const { Client } = createRequire(manifest)("pg") as PgModule;
    const client = new Client({ connectionString: CATALOG_DATABASE_URL, application_name: "e2e-catalog" });
    // host:port only: the URL's password stays out of the message.
    const { host } = new URL(CATALOG_DATABASE_URL);
    await client.connect().catch((error: unknown) => {
      throw new Error(`Can't read catalog_db on ${host}: is it up (npm run gateway:up)? ${String(error)}`);
    });
    try {
      await client.query("BEGIN TRANSACTION READ ONLY");
      const { rows } = await client.query<ProductStates>(PRODUCT_STATES_SQL);
      await client.query("ROLLBACK");
      return rows[0];
    } finally {
      await client.end();
    }
  })();
  return productStates;
}

const NO_MOCK_DATA = "run `npm run db:mock -- --reset` for the mock data's product states";

// ---------------------------------------------------------------------------------------------------------------------

test.describe("catalog pages", () => {
  test.skip(!isLocalRun(), NOT_DEPLOYED);

  test("/products shows the API's total and first page", async ({ page, request }) => {
    const list = await api<ProductList>(request, "/products");
    await page.goto("/products");
    await expectListing(page, "All products", list);
  });

  test("a department page shows the API's listing for its path", async ({ page, request }) => {
    const { departments } = await api<{ departments: DepartmentCount[] }>(request, "/departments");
    const department = departments.find((candidate) => candidate.count > 0);
    expect(department, "a department with active products").toBeDefined();
    const list = await api<ProductList>(request, `/products?path=${department!.slug}`);
    expect(list.total, "the listing counts what /departments counts").toBe(department!.count);

    await page.goto(`/category/${department!.slug}`);
    await expectListing(page, department!.name, list);
  });

  test("the home page's deals and popular rails are the API's", async ({ page, request }) => {
    const [deals, popular] = await Promise.all([
      api<ProductList>(request, "/products?deals=1&pageSize=4"),
      api<ProductList>(request, "/products?sort=reviews&pageSize=8"),
    ]);
    await page.goto("/");
    const names = (list: ProductList) => list.items.map((item) => item.name);
    await expect(cardNames(page.getByRole("region", { name: "Today's deals" }))).toHaveText(names(deals));
    await expect(cardNames(page.getByRole("region", { name: "Popular right now" }))).toHaveText(names(popular));
  });

  test("a search finds the term, and Refine within lists its departments", async ({ page, request }) => {
    const q = encodeURIComponent(SEARCH_TERM);
    const [list, refine] = await Promise.all([
      api<ProductList>(request, `/products?q=${q}`),
      api<{ departments: DepartmentCount[] }>(request, `/search/refine?q=${q}`),
    ]);
    expect(list.total, `products matching "${SEARCH_TERM}"`).toBeGreaterThan(0);
    expect(refine.departments.length, `departments matching "${SEARCH_TERM}"`).toBeGreaterThan(0);

    await page.goto("/");
    const search = page.getByRole("search");
    await search.getByRole("searchbox", { name: "Search products" }).fill(SEARCH_TERM);
    await search.getByRole("button", { name: "Search" }).click();
    await expect(page).toHaveURL((url) => url.pathname === "/search" && url.searchParams.get("q") === SEARCH_TERM);
    await expectListing(page, `Results for “${SEARCH_TERM}”`, list);

    // Taxonomy order, each department with its count, each link promoting the query to that department's page.
    const links = (await railNav(page, "Refine within")).getByRole("link");
    await expect(links).toHaveText(refine.departments.map(({ name, count }) => `${name} ${formatCount(count)}`));
    for (const [index, { slug }] of refine.departments.entries()) {
      await expect(links.nth(index)).toHaveAttribute("href", `/category/${slug}?q=${q}`);
    }
  });
});

test.describe("product page", () => {
  test.skip(!isLocalRun(), NOT_DEPLOYED);

  test("shows the API's name and price", async ({ page, request }) => {
    const {
      items: [listed],
    } = await api<ProductList>(request, "/products?pageSize=1");
    const product = await api<ApiProduct>(request, `/products/${listed.id}`);
    await page.goto(`/products/${product.id}`);
    await expectProduct(page, product);
  });

  test("an unknown or malformed id answers 404", async ({ page, request }) => {
    for (const id of [UNKNOWN_ID, MALFORMED_ID]) {
      expect((await request.get(`/api/catalog/products/${id}`)).status(), `the API knows no product ${id}`).toBe(404);
      await expectNotFound(page, `/products/${id}`);
    }
  });

  test.describe("product states in catalog_db", () => {
    test.skip(!isLocalRun(), "catalog_db is only reachable locally");

    test(`a product at stock 1 to ${LOW_STOCK_MAX} shows Only N left`, async ({ page, request }) => {
      const { lowStock } = await readProductStates();
      test.skip(!lowStock, `no active product at stock 1 to ${LOW_STOCK_MAX} in catalog_db`);
      const product = await api<ApiProduct>(request, `/products/${lowStock}`);
      expect(product.status).toBe("active");
      expect(product.stock).toBeGreaterThanOrEqual(1);
      expect(product.stock).toBeLessThanOrEqual(LOW_STOCK_MAX);

      await page.goto(`/products/${product.id}`);
      await expectProduct(page, product);
      await expect(page.getByRole("main").getByText(`Only ${product.stock} left`, { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Add to cart", exact: true })).toBeEnabled();
    });

    test("a product at stock 0 shows Out of stock, with Add to cart disabled", async ({ page, request }) => {
      const { outOfStock } = await readProductStates();
      test.skip(!outOfStock, NO_MOCK_DATA);
      const product = await api<ApiProduct>(request, `/products/${outOfStock}`);
      expect(product).toMatchObject({ status: "active", stock: 0 });

      await page.goto(`/products/${product.id}`);
      await expectProduct(page, product);
      // Both Add to cart buttons (the mobile buy bar's too, where it shows) read "Out of stock" and are disabled.
      const soldOut = page.getByRole("button", { name: "Out of stock", exact: true });
      await expect(soldOut.first()).toBeVisible();
      for (const button of await soldOut.all()) await expect(button).toBeDisabled();
      await expect(page.getByRole("button", { name: /add to cart/i })).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Save to wishlist" })).toBeEnabled();
    });

    test("an archived product is no longer available, with no Add to cart", async ({ page, request }) => {
      const { archived } = await readProductStates();
      test.skip(!archived, NO_MOCK_DATA);
      const product = await api<ApiProduct>(request, `/products/${archived}`);
      expect(product.status).toBe("archived");

      await page.goto(`/products/${product.id}`);
      await expectProduct(page, product);
      await expect(page.getByRole("main").getByText("No longer available", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: /add to cart|out of stock/i })).toHaveCount(0);
      await expect(page.getByRole("button", { name: /wishlist/i })).toHaveCount(0);
    });

    test("a draft product answers 404", async ({ page, request }) => {
      const { draft } = await readProductStates();
      test.skip(!draft, NO_MOCK_DATA);
      expect((await request.get(`/api/catalog/products/${draft}`)).status(), "the API hides drafts").toBe(404);
      await expectNotFound(page, `/products/${draft}`);
    });
  });
});
