import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { BASE_URL, seedCheckoutCookies, setTheme, workspaceRoot, type Theme } from "./helpers";

// Opt-in screenshot pass for comparing the build with design/Ecommerce Prototype v2.dc.html: every route, light and
// dark, at both project widths. It asserts nothing about the UI; it only fails on server errors (5xx).
//
//   E2E_SCREENSHOTS=1 npm run e2e -- tests/screenshots.spec.ts
//
// Images go to e2e/screenshots/<project>/<theme>/<name>.png (gitignored). Signed-in routes need the accounts that
// sessions.spec.ts uses (E2E_CUSTOMER_* and E2E_ADMIN_*); without them those groups skip. docs/screens.md maps each
// route to its design lines.

const enabled = process.env.E2E_SCREENSHOTS === "1";
const THEMES: Theme[] = ["light", "dark"];
const ORIGIN = new URL(BASE_URL).origin;

type Shot = { name: string; path: string };

const PUBLIC: Shot[] = [
  { name: "01-home", path: "/" },
  { name: "02a-all-products", path: "/products" },
  { name: "02b-category", path: "/category/electronics/audio" },
  { name: "02c-search-results", path: "/search?q=headphones" },
  { name: "03-search-landing", path: "/search" },
  { name: "04-product-detail", path: "/products/1" },
  { name: "05-cart", path: "/cart" },
  { name: "06-sign-in", path: "/login" },
  { name: "07-register", path: "/register" },
  { name: "08-forgot-password", path: "/forgot-password" },
  { name: "21-track-order", path: "/track" },
  { name: "22-not-found", path: "/no-such-page" },
  { name: "admin-login", path: "/admin/login" },
];

const CUSTOMER: Shot[] = [
  { name: "09-checkout-shipping", path: "/checkout/shipping" },
  { name: "10-checkout-payment", path: "/checkout/payment" },
  { name: "11-checkout-review", path: "/checkout/review" },
  { name: "12-order-confirmation", path: "/order/1001" },
  { name: "13-account", path: "/account" },
  { name: "14-orders", path: "/account/orders" },
  { name: "15-order-detail", path: "/account/orders/1001" },
  { name: "16-returns", path: "/account/returns" },
  { name: "17-start-return", path: "/account/returns/new" },
  { name: "18-wishlist", path: "/account/wishlist" },
  { name: "19-addresses", path: "/account/addresses" },
  { name: "20-profile", path: "/account/profile" },
];

const ADMIN: Shot[] = [
  { name: "admin-overview", path: "/admin" },
  { name: "admin-products", path: "/admin/products" },
  { name: "admin-orders", path: "/admin/orders" },
  { name: "admin-customers", path: "/admin/customers" },
];

async function signIn(page: Page, email: string, password: string) {
  const response = await page.request.post("/api/auth/sign-in/email", {
    data: { email, password },
    headers: { origin: ORIGIN },
  });
  expect(response.status(), `sign-in for ${email}`).toBe(200);
}

async function capture(page: Page, shots: Shot[], project: string) {
  for (const theme of THEMES) {
    await setTheme(page, theme);
    for (const shot of shots) {
      const response = await page.goto(shot.path);
      expect(response?.status() ?? 0, `${shot.path} (${theme})`).toBeLessThan(500);
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({
        path: join(workspaceRoot(), "e2e", "screenshots", project, theme, `${shot.name}.png`),
        fullPage: true,
      });
    }
  }
}

test.describe("screenshots", () => {
  test.skip(!enabled, "set E2E_SCREENSHOTS=1 to capture screenshots");
  test.describe.configure({ timeout: 300_000 });

  test("public routes", async ({ page }, testInfo) => {
    await capture(page, PUBLIC, testInfo.project.name);
  });

  test("customer routes", async ({ page }, testInfo) => {
    const { E2E_CUSTOMER_EMAIL: email, E2E_CUSTOMER_PASSWORD: password } = process.env;
    test.skip(!email || !password, "set E2E_CUSTOMER_EMAIL and E2E_CUSTOMER_PASSWORD");
    await signIn(page, email!, password!);
    await seedCheckoutCookies(page); // one item in the cart and both steps filled in, so every checkout step renders
    await capture(page, CUSTOMER, testInfo.project.name);
  });

  test("admin routes", async ({ page }, testInfo) => {
    const { E2E_ADMIN_EMAIL: email, E2E_ADMIN_PASSWORD: password } = process.env;
    test.skip(!email || !password, "set E2E_ADMIN_EMAIL and E2E_ADMIN_PASSWORD");
    await signIn(page, email!, password!);
    await capture(page, ADMIN, testInfo.project.name);
  });
});
