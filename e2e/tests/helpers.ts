import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Page } from "@playwright/test";
import { CART_COOKIE, CHECKOUT_COOKIE, THEME_COOKIE, ZONES, type Zone } from "./contract";

/** Same default as playwright.config.ts. */
export const BASE_URL = process.env.E2E_BASE_URL ?? "http://localhost:3000";

/** True when the suite targets the local gateway, so zone dev ports and the mail outbox are reachable. */
export function isLocalRun(baseURL: string = BASE_URL) {
  const { hostname } = new URL(baseURL);
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
}

/** A zone's own `next dev` origin, bypassing the gateway. */
export const zoneOrigin = (zone: Zone) => `http://localhost:${ZONES[zone].devPort}`;

// ---------------------------------------------------------------------------------------------------------------------
// Theme

export type Theme = "light" | "dark";

/**
 * Picks the theme through the `nextshop-theme` cookie, which the root document reads before first paint. Call it before
 * `page.goto()`, or pass `{ reload: true }` to apply it to the page that's already open.
 */
export async function setTheme(page: Page, theme: Theme, { reload = false }: { reload?: boolean } = {}) {
  await page.context().addCookies([
    {
      name: THEME_COOKIE,
      value: theme,
      url: BASE_URL,
      sameSite: "Lax",
      expires: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60,
    },
  ]);
  if (reload && /^https?:/.test(page.url())) await page.reload();
}

// ---------------------------------------------------------------------------------------------------------------------
// Demo state

/** The design's demo shopper address. */
export const DEMO_ADDRESS = {
  name: "Priya Nair",
  line1: "41 Residency Rd",
  city: "Bengaluru",
  postcode: "560025",
  phone: "+91 98450 01234",
};

/**
 * Puts product 1 in the cart and fills in the shipping and payment steps, by writing the `cart` and `checkout` cookies
 * in their contract shapes (docs/contracts.md §5). The apps write these with Server Actions and percent-encode the
 * JSON; this writes them the same way, so a test can open any checkout step directly.
 */
export async function seedCheckoutCookies(page: Page) {
  const cart = [{ productId: "1", qty: 1 }];
  const checkout = { address: DEMO_ADDRESS, payment: { method: "card", last4: "4242" } };
  const cookie = (name: string, value: unknown) => ({
    name,
    value: encodeURIComponent(JSON.stringify(value)),
    url: BASE_URL,
    httpOnly: true,
    sameSite: "Lax" as const,
  });
  await page.context().addCookies([cookie(CART_COOKIE, cart), cookie(CHECKOUT_COOKIE, checkout)]);
}

// ---------------------------------------------------------------------------------------------------------------------
// Mail outbox. In local dev auth-service runs with MAIL_TRANSPORT=console and MAIL_OUTBOX_FILE=.mail/outbox.jsonl, so
// each email is logged and appended as one JSON line ({ at, from, kind, to, subject, text, html, url }) to
// services/auth-service/.mail/outbox.jsonl. NEXTSHOP_MAIL_OUTBOX overrides the path.

/** The workspace root: the nearest folder above `from` whose package.json is named "nextshop-workspace". */
export function workspaceRoot(from: string = process.cwd()): string {
  let dir = resolve(from);
  for (;;) {
    const manifest = join(dir, "package.json");
    if (existsSync(manifest)) {
      try {
        if (JSON.parse(readFileSync(manifest, "utf8")).name === "nextshop-workspace") return dir;
      } catch {
        // Not the marker; keep walking up.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return resolve(from);
    dir = parent;
  }
}

export const outboxPath = () =>
  process.env.NEXTSHOP_MAIL_OUTBOX ?? join(workspaceRoot(), "services", "auth-service", ".mail", "outbox.jsonl");

export type OutboxMessage = Record<string, unknown>;

/** Every message in the outbox, oldest first. Lines that aren't JSON objects are skipped. */
export function readOutbox(): OutboxMessage[] {
  const path = outboxPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split(/\r?\n/)
    .flatMap((line) => {
      if (!line.trim()) return [];
      try {
        const parsed: unknown = JSON.parse(line);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? [parsed as OutboxMessage] : [];
      } catch {
        return [];
      }
    });
}

/** How many messages the outbox holds now. Pass it as `after` so only mail sent later counts. */
export const outboxSize = () => readOutbox().length;

const RESET_LINK = /https?:\/\/[^\s"'<>()]*reset-password[^\s"'<>()]*/g;
const PREFERRED_KEYS = ["url", "link", "resetUrl", "resetLink"];
const RECIPIENT_KEYS = ["to", "recipient", "recipients", "email"];

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out));
  else if (value && typeof value === "object") Object.values(value).forEach((item) => collectStrings(item, out));
  return out;
}

function isFor(message: OutboxMessage, email: string) {
  const wanted = email.toLowerCase();
  const fields = RECIPIENT_KEYS.filter((key) => key in message);
  const haystack = fields.length > 0 ? fields.flatMap((key) => collectStrings(message[key])) : collectStrings(message);
  return haystack.some((value) => value.toLowerCase().includes(wanted));
}

function resetLinkIn(message: OutboxMessage): string | undefined {
  const preferred = PREFERRED_KEYS.flatMap((key) => collectStrings(message[key]));
  for (const text of [...preferred, ...collectStrings(message)]) {
    const match = text.match(RESET_LINK)?.[0];
    if (match) return match.replace(/&amp;/g, "&").replace(/[.,;:!?]+$/, "");
  }
  return undefined;
}

/**
 * The newest password-reset link in the local mail outbox, waiting up to `timeoutMs` for one to arrive.
 *
 * - `email`: only messages addressed to this address.
 * - `after`: ignore the first `after` messages (take `outboxSize()` before triggering the reset).
 *
 * The link is Better Auth's `<PUBLIC_URL>/api/auth/reset-password/<token>?callbackURL=%2Freset-password`; opening it
 * redirects to `/reset-password?token=<token>`.
 */
export async function readLatestResetLink({
  email,
  after = 0,
  timeoutMs = 10_000,
}: { email?: string; after?: number; timeoutMs?: number } = {}): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const messages = readOutbox().slice(after).reverse();
    for (const message of messages) {
      if (email && !isFor(message, email)) continue;
      const link = resetLinkIn(message);
      if (link) return link;
    }
    if (Date.now() >= deadline) {
      throw new Error(
        `No password-reset link${email ? ` for ${email}` : ""} in ${outboxPath()} after ${timeoutMs} ms. ` +
          "Is auth-service running locally with MAIL_TRANSPORT=console and MAIL_OUTBOX_FILE=.mail/outbox.jsonl?"
      );
    }
    await new Promise((settle) => setTimeout(settle, 250));
  }
}

/** The reset token from either form of the link (`.../reset-password/<token>?...` or `...?token=<token>`). */
export function resetTokenFromLink(link: string): string | undefined {
  const url = new URL(link);
  return url.searchParams.get("token") ?? url.pathname.match(/\/reset-password\/([^/]+)$/)?.[1];
}
