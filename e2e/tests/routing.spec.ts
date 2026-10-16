import { expect, test, type APIResponse } from "@playwright/test";
import {
  ADMIN_PROTECTED,
  CUSTOMER_PROTECTED,
  LOOKALIKE_PATHS,
  PUBLIC_PATHS,
  SERVICE_HEALTH,
  ZONES,
  ZONE_NAMES,
  notServedBy,
  sessionCookieName,
} from "./contract";
import { BASE_URL, isLocalRun, zoneOrigin } from "./helpers";

// The routing contract (docs/contracts.md §2) over plain HTTP: health paths, which app answers which path, and the
// proxy's sign-in redirects. No page content is asserted, so none of this depends on the UI.

const PUBLIC_ORIGIN = new URL(BASE_URL).origin;
const JUNK_SESSION = { cookie: `${sessionCookieName(BASE_URL)}=junk.not-a-real-session` };

async function expectHealthy(response: APIResponse, name: string) {
  expect(response.status(), `${response.url()} status`).toBe(200);
  expect(response.headers()["content-type"] ?? "").toContain("application/json");
  expect(response.headers()["cache-control"] ?? "").toContain("no-store");
  const body = (await response.json()) as { ok?: unknown; service?: unknown; sha?: unknown };
  expect(body.ok).toBe(true);
  expect(String(body.service), "service names the app").toContain(name);
  expect(typeof body.sha === "string" && body.sha.length > 0, "sha is a non-empty string").toBe(true);
}

/** The redirect target, resolved against the public origin (the proxy sends a relative Location). */
function redirectTarget(response: APIResponse) {
  const location = response.headers()["location"];
  expect(location, `${response.url()} sends a Location header`).toBeTruthy();
  return new URL(location, PUBLIC_ORIGIN);
}

async function expectSignInRedirect(response: APIResponse, loginPath: string, next: string) {
  expect(response.status(), `${response.url()} status`).toBe(307);
  const target = redirectTarget(response);
  expect(target.origin, "stays on the public origin").toBe(PUBLIC_ORIGIN);
  expect(target.pathname).toBe(loginPath);
  expect(target.searchParams.get("next")).toBe(next);
}

test.describe("routing contract", { tag: "@http" }, () => {
  test.describe("health paths", () => {
    for (const zone of ZONE_NAMES) {
      const { healthPath, devPort } = ZONES[zone];

      test(`the gateway routes ${healthPath} to ${zone}`, async ({ request }) => {
        await expectHealthy(await request.get(healthPath, { maxRedirects: 0 }), zone);
      });

      test(`${zone} answers ${healthPath} on its own port ${devPort}`, async ({ request }) => {
        test.skip(!isLocalRun(), "zone dev ports are only reachable locally");
        await expectHealthy(await request.get(zoneOrigin(zone) + healthPath, { maxRedirects: 0 }), zone);
      });
    }

    test(`auth-service answers ${SERVICE_HEALTH["auth-service"]}`, async ({ request }) => {
      const response = await request.get(SERVICE_HEALTH["auth-service"], { maxRedirects: 0 });
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ ok: true });
    });

    for (const service of ["catalog-service", "order-service"] as const) {
      test(`${service} answers ${SERVICE_HEALTH[service]}`, async ({ request }) => {
        test.skip(!isLocalRun(), "catalog and order services are deployed in Phase 2");
        await expectHealthy(await request.get(SERVICE_HEALTH[service], { maxRedirects: 0 }), service.split("-")[0]);
      });
    }
  });

  test.describe("each zone refuses paths it doesn't own", () => {
    test.beforeEach(() => {
      test.skip(!isLocalRun(), "zone dev ports are only reachable locally");
    });

    for (const zone of ZONE_NAMES) {
      for (const other of ZONE_NAMES.filter((candidate) => candidate !== zone)) {
        const path = ZONES[other].ownedPath;
        test(`${zone} (:${ZONES[zone].devPort}) returns 404 for ${other}'s ${path}`, async ({ request }) => {
          const response = await request.get(zoneOrigin(zone) + path, { maxRedirects: 0 });
          expect(response.status()).toBe(404);
          expect(await response.text()).toContain(notServedBy(zone));
        });
      }
    }

    for (const path of LOOKALIKE_PATHS) {
      test(`checkout (:${ZONES.checkout.devPort}) treats ${path} as the storefront's`, async ({ request }) => {
        const response = await request.get(zoneOrigin("checkout") + path, { maxRedirects: 0 });
        expect(response.status()).toBe(404);
        expect(await response.text()).toContain(notServedBy("checkout"));
      });
    }
  });

  test.describe("prefixes match whole path segments", () => {
    for (const path of LOOKALIKE_PATHS) {
      test(`the gateway sends ${path} to the storefront`, async ({ request }) => {
        const response = await request.get(path, { maxRedirects: 0 });
        // The storefront has no such page, so it renders its 404. Any other zone would refuse it by name.
        expect(response.status()).toBe(404);
        expect(await response.text()).not.toContain("Not served by the");
      });
    }
  });

  test.describe("signed-out visitors are sent to sign in", () => {
    for (const path of CUSTOMER_PROTECTED) {
      test(`${path} redirects to /login?next=${path}`, async ({ request }) => {
        await expectSignInRedirect(await request.get(path, { maxRedirects: 0 }), "/login", path);
      });
    }

    for (const path of ADMIN_PROTECTED) {
      test(`${path} redirects to /admin/login?next=${path}`, async ({ request }) => {
        await expectSignInRedirect(await request.get(path, { maxRedirects: 0 }), "/admin/login", path);
      });
    }

    test("?next= keeps the query string", async ({ request }) => {
      const path = "/account/orders?page=2";
      await expectSignInRedirect(await request.get(path, { maxRedirects: 0 }), "/login", path);
    });
  });

  test.describe("public paths need no session", () => {
    for (const path of PUBLIC_PATHS) {
      test(`${path} answers 200 without cookies`, async ({ request }) => {
        const response = await request.get(path, { maxRedirects: 0 });
        expect(response.status()).toBe(200);
      });
    }
  });

  test.describe("a session cookie alone doesn't move anyone off a sign-in page", () => {
    for (const path of ["/login", "/admin/login"]) {
      test(`${path} answers 200 with a junk session cookie`, async ({ request }) => {
        const response = await request.get(path, { headers: JUNK_SESSION, maxRedirects: 0 });
        expect(response.status()).toBe(200);
      });
    }
  });
});
