import { expect, test } from "@playwright/test";
import { isLocalRun } from "./helpers";

// The local API docs: the dev gateway serves Swagger UI at /api/docs (dev/api-docs), and each service serves its own
// OpenAPI document while API_DOCS_ENABLED is on, which is the default outside production. Production has neither, so
// this runs locally only. The page loads Swagger UI from jsDelivr, so the browser tests need the internet. Nothing
// here writes: the one Try it out is a GET.

const DEV_ONLY = "the Swagger UI and the services' openapi.json are local dev only";

/** What each service serves, and one path its document must have. */
const DOCUMENTS = [
  { service: "catalog-service", url: "/api/catalog/openapi.json", path: "/api/catalog/products" },
  { service: "order-service", url: "/api/orders/openapi.json", path: "/api/orders/cart" },
  { service: "auth-service", url: "/api/auth/openapi.json", path: "/sign-in/email" },
] as const;

type Document = { openapi: string; info: { title: string }; paths: Record<string, unknown>; servers?: unknown };

test.describe("API docs over HTTP", { tag: "@http" }, () => {
  test.beforeEach(() => test.skip(!isLocalRun(), DEV_ONLY));

  for (const { service, url, path } of DOCUMENTS) {
    test(`${service} serves its OpenAPI 3.1 document at ${url}`, async ({ request }) => {
      const response = await request.get(url, { maxRedirects: 0 });
      expect(response.status()).toBe(200);
      expect(response.headers()["content-type"]).toContain("application/json");
      expect(response.headers()["cache-control"]).toBe("private, no-store");
      const document = (await response.json()) as Document;
      expect(document.openapi).toMatch(/^3\.1\./);
      expect(document.info.title).toContain(service);
      expect(Object.keys(document.paths)).toContain(path);
    });
  }

  test("auth-service's document sends Try it out to /api/auth on this origin, with no bearer auth", async ({
    request,
  }) => {
    const document = (await (await request.get("/api/auth/openapi.json")).json()) as Document;
    expect(document.servers).toEqual([{ url: "/api/auth" }]);
    expect(JSON.stringify(document)).not.toMatch(/bearerAuth|apiKeyCookie/);
  });

  test("/api/docs redirects to /api/docs/, which is the Swagger UI page", async ({ request }) => {
    const bare = await request.get("/api/docs", { maxRedirects: 0 });
    expect(bare.status()).toBe(308);
    expect(bare.headers()["location"]).toBe("/api/docs/");

    const page = await request.get("/api/docs/", { maxRedirects: 0 });
    expect(page.status()).toBe(200);
    expect(page.headers()["content-type"]).toContain("text/html");
    const html = await page.text();
    expect(html).toContain('<div id="swagger-ui"></div>');
    // Swagger UI comes from a CDN only under Subresource Integrity.
    for (const tag of html.match(/<(script|link)\b[^>]*\bhttps:\/\/[^>]*>/g) ?? []) {
      expect(tag, tag).toMatch(/\bintegrity="sha384-[\w+/=]+"/);
    }

    const init = await request.get("/api/docs/swagger-init.js");
    expect(init.status()).toBe(200);
    const script = await init.text();
    for (const { url } of DOCUMENTS) expect(script).toContain(url);
  });
});

test.describe("API docs in the browser", () => {
  test.beforeEach(() => test.skip(!isLocalRun(), DEV_ONLY));

  test("Swagger UI lists the three services and switches between them", async ({ page }) => {
    await page.goto("/api/docs/");
    const title = page.locator(".information-container .title");
    await expect(title).toContainText("catalog-service", { timeout: 15_000 });

    const definitions = page.locator("select#select");
    await expect(definitions.locator("option")).toHaveText(DOCUMENTS.map(({ service }) => service));
    for (const { service } of DOCUMENTS.slice(1)) {
      await definitions.selectOption(service);
      await expect(title).toContainText(service);
      // The menu keeps the choice in the address bar, so a link can open one service's docs.
      await expect(page).toHaveURL(new RegExp(`urls\\.primaryName=${service}`));
    }
  });

  test("Try it out calls catalog-service through the gateway", async ({ page }) => {
    await page.goto("/api/docs/?urls.primaryName=catalog-service");
    const operation = page.locator(".opblock").filter({
      has: page.locator('.opblock-summary-path[data-path="/api/catalog/departments"]'),
    });
    await operation.locator(".opblock-summary").click();
    await operation.getByRole("button", { name: "Try it out" }).click();
    await operation.getByRole("button", { name: "Execute" }).click();
    // The row of the response that came back, not the table's "Code" header cell.
    await expect(operation.locator(".live-responses-table tr.response .response-col_status")).toHaveText(/^200\b/, {
      timeout: 15_000,
    });
  });
});
