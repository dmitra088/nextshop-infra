// Side-by-side screenshots of the Claude Design prototype and the running app, per screen, width and theme.
//
//   node e2e/compare-design.mjs [screenFilter] [--themes=light,dark] [--widths=1440,375] [--out=<dir>]
//
// Needs `npm run dev` (the gateway on http://localhost:3000) and internet access: the prototype
// (design/Ecommerce Prototype v2.dc.html) renders through design/support.js, which loads React and Babel from unpkg.
// Signed-in screens use a local test customer that the script registers on first run. Each screen produces
// <key>-<width>-<theme>.design.png, .app.png and a stitched .png, and the script prints both page heights, which is
// the quickest way to spot drift. Output goes to e2e/design-compare/ (gitignored).
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { chromium } from "@playwright/test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1] ?? fallback;
const filter = args.find((a) => !a.startsWith("--")) ?? "";
const THEMES = option("themes", "light").split(",").filter(Boolean);
const WIDTHS = option("widths", "1440,375").split(",").filter(Boolean).map(Number);
const outDir = resolve(option("out", join(root, "e2e", "design-compare")));

const BASE = process.env.E2E_BASE_URL ?? "http://localhost:3000";
const PROTO = pathToFileURL(join(root, "design", "Ecommerce Prototype v2.dc.html")).href;
const CUSTOMER = { name: "Priya Nair", email: "priya.visual@example.com", password: "VisualCheck123!" };
const DEMO_ADDRESS = {
  name: "Priya Nair",
  line1: "41 Residency Rd",
  city: "Bengaluru",
  postcode: "560025",
  phone: "+91 98450 01234",
};
const EMPTY_ADDRESS = { name: "", line1: "", city: "", postcode: "", phone: "" };
const MAX_HEIGHT = { 1440: 2600, 375: 2400 };
const CART = {
  design: [{ id: "1", colour: "Matte black", qty: 1 }],
  app: [{ productId: "1", qty: 1, colour: "Matte black" }],
};

// [key, prototype route, app path, signed in, extra state]
const SCREENS = [
  ["home", { name: "home" }, "/", false],
  ["products", { name: "products" }, "/products", false],
  ["category", { name: "category", path: ["electronics", "audio"] }, "/category/electronics/audio", false],
  ["search-landing", { name: "search" }, "/search", false],
  ["pdp", { name: "pdp", id: "1" }, "/products/1", false],
  ["cart", { name: "cart" }, "/cart", false, { cart: true }],
  ["cart-empty", { name: "cart" }, "/cart", false],
  ["login", { name: "login" }, "/login", false],
  ["register", { name: "register" }, "/register", false],
  ["forgot", { name: "forgot" }, "/forgot-password", false],
  ["track", { name: "track" }, "/track", false],
  ["not-found", { name: "notFound" }, "/this-page-does-not-exist", false],
  ["shipping", { name: "shipping" }, "/checkout/shipping", true, { cart: true }],
  ["payment", { name: "payment" }, "/checkout/payment", true, { cart: true, address: true }],
  ["review", { name: "review" }, "/checkout/review", true, { cart: true, address: true, payment: true }],
  ["confirmation", { name: "order", id: "1001" }, "/order/1001", true],
  ["account", { name: "account" }, "/account", true],
  ["orders", { name: "orders" }, "/account/orders", true],
  ["order-detail", { name: "orderDetail", id: "1001" }, "/account/orders/1001", true],
  ["returns", { name: "returns" }, "/account/returns", true],
  ["return-new", { name: "returnNew" }, "/account/returns/new", true],
  ["wishlist", { name: "wishlist" }, "/account/wishlist", true, { wish: true }],
  ["addresses", { name: "addresses" }, "/account/addresses", true],
  ["profile", { name: "profile" }, "/account/profile", true],
].filter(([key]) => !filter || key.includes(filter));

mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch();

async function sessionCookies() {
  const context = await browser.newContext();
  const headers = { origin: BASE, "content-type": "application/json" };
  await context.request.post(`${BASE}/api/auth/sign-up/email`, { headers, data: CUSTOMER }); // fails harmlessly if it exists
  const response = await context.request.post(`${BASE}/api/auth/sign-in/email`, {
    headers,
    data: { email: CUSTOMER.email, password: CUSTOMER.password },
  });
  if (!response.ok()) throw new Error(`Test customer sign-in failed: ${response.status()} ${await response.text()}`);
  const cookies = (await context.cookies()).filter((cookie) => cookie.name.includes("session_token"));
  await context.close();
  return cookies;
}

const appCookie = (name, value) => ({ name, value: encodeURIComponent(JSON.stringify(value)), url: BASE });

async function capture(page, file, width) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);
  const height = Math.min(await page.evaluate(() => document.documentElement.scrollHeight), MAX_HEIGHT[width] ?? 2400);
  await page.screenshot({ path: file, fullPage: true, clip: { x: 0, y: 0, width, height } });
  return height;
}

const session = SCREENS.some((screen) => screen[3]) ? await sessionCookies() : [];
const results = [];
for (const [key, route, path, signedIn, extra = {}] of SCREENS) {
  for (const width of WIDTHS) {
    for (const theme of THEMES) {
      const tag = `${key}-${width}-${theme}`;
      const viewport = { width, height: width < 768 ? 812 : 900 };

      // The prototype restores its state from localStorage, so any screen can be opened directly.
      const designContext = await browser.newContext({ viewport });
      const state = {
        cart: extra.cart ? CART.design : [],
        wish: extra.wish ? ["1", "6"] : [],
        placed: [],
        signedIn,
        firstName: "Priya",
        theme,
        route,
        ship: extra.address || signedIn ? DEMO_ADDRESS : EMPTY_ADDRESS,
      };
      await designContext.addInitScript(
        (value) => localStorage.setItem("nextshop-proto-v2", value),
        JSON.stringify(state)
      );
      const designPage = await designContext.newPage();
      await designPage.goto(PROTO, { waitUntil: "networkidle" });
      await designPage.waitForSelector("text=NextShop", { timeout: 30_000 }).catch(() => {});
      const designFile = join(outDir, `${tag}.design.png`);
      const designHeight = await capture(designPage, designFile, width);
      await designContext.close();

      const appContext = await browser.newContext({ viewport });
      const cookies = [{ name: "nextshop-theme", value: theme, url: BASE }, ...(signedIn ? session : [])];
      if (extra.cart) cookies.push(appCookie("cart", CART.app));
      if (extra.wish) cookies.push(appCookie("wishlist", ["1", "6"]));
      if (extra.address || extra.payment) {
        cookies.push(
          appCookie("checkout", {
            address: DEMO_ADDRESS,
            ...(extra.payment ? { payment: { method: "card", last4: "4242" } } : {}),
          })
        );
      }
      await appContext.addCookies(cookies);
      const appPage = await appContext.newPage();
      const response = await appPage.goto(`${BASE}${path}`, { waitUntil: "networkidle", timeout: 120_000 });
      const appFile = join(outDir, `${tag}.app.png`);
      const appHeight = await capture(appPage, appFile, width);
      const finalPath = new URL(appPage.url()).pathname;
      await appContext.close();

      const scale = width >= 1000 ? 0.5 : 1;
      const html = `<!doctype html><html><body style="margin:0;background:#888;font:600 14px system-ui">
        <div style="display:flex;gap:12px;padding:8px;align-items:flex-start">
        <figure style="margin:0"><figcaption style="color:#fff;padding:2px 0 6px">DESIGN ${tag}</figcaption>
          <img src="${pathToFileURL(designFile).href}" style="width:${width * scale}px;display:block;background:#fff"></figure>
        <figure style="margin:0"><figcaption style="color:#fff;padding:2px 0 6px">APP ${path} → ${finalPath} (${response?.status()})</figcaption>
          <img src="${pathToFileURL(appFile).href}" style="width:${width * scale}px;display:block;background:#fff"></figure>
        </div></body></html>`;
      const htmlFile = join(outDir, `${tag}.html`);
      writeFileSync(htmlFile, html);
      const sheet = await browser.newContext({ viewport: { width: Math.ceil(width * scale * 2 + 40), height: 600 } });
      const sheetPage = await sheet.newPage();
      await sheetPage.goto(pathToFileURL(htmlFile).href, { waitUntil: "load" });
      await sheetPage.screenshot({ path: join(outDir, `${tag}.png`), fullPage: true });
      await sheet.close();

      results.push({ tag, status: response?.status(), finalPath, designHeight, appHeight });
      const drift = appHeight - designHeight;
      console.log(
        `${tag}: ${response?.status()} ${finalPath}  design ${designHeight}px, app ${appHeight}px (${drift >= 0 ? "+" : ""}${drift})`
      );
    }
  }
}
await browser.close();
writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));
