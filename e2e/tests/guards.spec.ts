import { expect, test, type Page } from "@playwright/test";
import { sessionCookieName } from "./contract";
import { BASE_URL } from "./helpers";

// A session cookie that auth-service doesn't recognise (docs/contracts.md §2 and §6): the proxy lets it through because
// a cookie exists, the page's requireUser()/requireAdmin() finds no session and sends the visitor to sign in, and the
// sign-in page stays put. Run in a browser so client-side redirects count too.

async function addJunkSession(page: Page) {
  await page
    .context()
    .addCookies([{ name: sessionCookieName(BASE_URL), value: "junk.not-a-real-session", url: BASE_URL }]);
}

/** Lands on `pathname` and is still there a moment later (no redirect loop, server- or client-side). */
async function expectToSettleOn(page: Page, pathname: string) {
  const onPath = (url: URL) => url.pathname === pathname;
  await expect(page).toHaveURL(onPath);
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(onPath);
}

test.describe("junk session cookie", () => {
  test("/account ends on /login, without a loop", async ({ page }) => {
    await addJunkSession(page);
    await page.goto("/account");
    await expectToSettleOn(page, "/login");
  });

  test("/admin ends on /admin/login, without a loop", async ({ page }) => {
    await addJunkSession(page);
    await page.goto("/admin");
    await expectToSettleOn(page, "/admin/login");
  });

  for (const path of ["/login", "/admin/login"]) {
    test(`${path} stays put`, async ({ page }) => {
      await addJunkSession(page);
      await page.goto(path);
      await expectToSettleOn(page, path);
    });
  }
});
