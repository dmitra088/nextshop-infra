import { expect, test, type Page } from "@playwright/test";
import { BASE_URL } from "./helpers";

// Signed-in behaviour from docs/contracts.md §2 and §6, using existing accounts so no UI is involved:
//   E2E_CUSTOMER_EMAIL / E2E_CUSTOMER_PASSWORD   an allowlisted customer with a password
//   E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD         an admin made with `npm run admin:create`
// Each test skips itself when its account isn't configured. Sign-in goes straight to Better Auth's endpoint (what
// authClient.signIn.email calls) through page.request, which shares the browser context's cookies.

const customer = { email: process.env.E2E_CUSTOMER_EMAIL, password: process.env.E2E_CUSTOMER_PASSWORD };
const admin = { email: process.env.E2E_ADMIN_EMAIL, password: process.env.E2E_ADMIN_PASSWORD };
const ORIGIN = new URL(BASE_URL).origin;

async function signIn(page: Page, account: { email?: string; password?: string }) {
  const response = await page.request.post("/api/auth/sign-in/email", {
    data: { email: account.email, password: account.password },
    headers: { origin: ORIGIN },
  });
  expect(response.status(), `sign-in for ${account.email}`).toBe(200);
}

async function signOut(page: Page) {
  const response = await page.request.post("/api/auth/sign-out", { data: {}, headers: { origin: ORIGIN } });
  expect(response.status()).toBe(200);
}

test.describe("customer session", () => {
  test.skip(!customer.email || !customer.password, "set E2E_CUSTOMER_EMAIL and E2E_CUSTOMER_PASSWORD");

  test("a signed-in customer reaches /account", async ({ page }) => {
    await signIn(page, customer);
    await page.goto("/account");
    await expect(page).toHaveURL((url) => url.pathname === "/account");
  });

  test("a customer at /admin gets the no-access state, not a loop", async ({ page }) => {
    await signIn(page, customer);
    await page.goto("/admin");
    await expect(page).toHaveURL((url) => url.pathname === "/admin/login");
    await expect(page.getByText("This account doesn't have admin access")).toBeVisible();
    await expect(page.getByRole("button", { name: /sign out/i })).toBeVisible();
  });

  test("after sign-out, /account sends the visitor to sign in again", async ({ page }) => {
    await signIn(page, customer);
    await signOut(page);
    await page.goto("/account");
    await expect(page).toHaveURL((url) => url.pathname === "/login" && url.searchParams.get("next") === "/account");
  });
});

test.describe("admin session", () => {
  test.skip(!admin.email || !admin.password, "set E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD");

  test("a signed-in admin reaches /admin", async ({ page }) => {
    await signIn(page, admin);
    await page.goto("/admin");
    await expect(page).toHaveURL((url) => url.pathname === "/admin");
  });
});
