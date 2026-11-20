import { expect, test } from "@playwright/test";
import { BASE_URL, isLocalRun } from "./helpers";

// The local API docs: the dev gateway serves Swagger UI at /api/docs (dev/api-docs), and each service serves its own
// OpenAPI document while API_DOCS_ENABLED is on, which is the default outside production. Production has neither, so
// this runs locally only. The page loads Swagger UI from jsDelivr, so the browser tests need the internet. The only
// write is a sign-in (a session row, signed out again) with the E2E_CUSTOMER_* account, as sessions.spec.ts does;
// it's skipped without that account.

const DEV_ONLY = "the Swagger UI and the services' openapi.json are local dev only";

const customer = { email: process.env.E2E_CUSTOMER_EMAIL, password: process.env.E2E_CUSTOMER_PASSWORD };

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
    // A link to one service's docs keeps its choice through the redirect.
    const linked = await request.get("/api/docs?urls.primaryName=auth-service", { maxRedirects: 0 });
    expect(linked.status()).toBe(308);
    expect(linked.headers()["location"]).toBe("/api/docs/?urls.primaryName=auth-service");

    const page = await request.get("/api/docs/", { maxRedirects: 0 });
    expect(page.status()).toBe(200);
    expect(page.headers()["content-type"]).toContain("text/html");
    const html = await page.text();
    expect(html).toContain('<div id="swagger-ui"></div>');
    // Swagger UI comes from a CDN only under Subresource Integrity: its stylesheet and two scripts, and nothing else
    // from another origin (a src or href starting with "//" or a scheme).
    const external = html.match(/<(script|link)\b[^>]*\b(src|href)="(https?:)?\/\/[^>]*>/g) ?? [];
    expect(external).toHaveLength(3);
    for (const tag of external) {
      expect(tag, tag).toMatch(/\bsrc="https:\/\/|\bhref="https:\/\//);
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
      // As long as the first load: right after `npm run dev` a service can take seconds to answer its first request.
      await expect(title).toContainText(service, { timeout: 15_000 });
      // The menu keeps the choice in the address bar, so a link can open one service's docs.
      await expect(page).toHaveURL(new RegExp(`urls\\.primaryName=${service}`));
    }
  });

  test("Try it out signs in with the body Swagger UI pre-fills, once an email and password are typed in", async ({
    page,
  }) => {
    test.skip(!customer.email || !customer.password, "set E2E_CUSTOMER_EMAIL and E2E_CUSTOMER_PASSWORD");
    await page.goto("/api/docs/?urls.primaryName=auth-service");
    const operation = page.locator(".opblock.opblock-post").filter({
      has: page.locator('.opblock-summary-path[data-path="/sign-in/email"]'),
    });
    await operation.locator(".opblock-summary").click();
    await operation.getByRole("button", { name: "Try it out" }).click();
    const editor = operation.locator("textarea.body-param__text");
    const body = JSON.parse(await editor.inputValue()) as Record<string, unknown>;
    // The document's examples: a relative callback URL, which Better Auth's origin check accepts.
    expect(body.callbackURL).toBe("/");
    await editor.fill(JSON.stringify({ ...body, email: customer.email, password: customer.password }));
    await operation.getByRole("button", { name: "Execute" }).click();
    await expect(operation.locator(".live-responses-table tr.response .response-col_status")).toHaveText(/^200\b/, {
      timeout: 15_000,
    });

    // The browser now holds the session cookie, as the signed-in endpoints need.
    const session = (await (await page.request.get("/api/auth/get-session")).json()) as { user?: { email: string } };
    expect(session.user?.email.toLowerCase()).toBe(customer.email?.toLowerCase());
    await page.request.post("/api/auth/sign-out", { data: {}, headers: { origin: new URL(BASE_URL).origin } });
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
