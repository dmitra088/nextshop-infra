// The parts of docs/contracts.md (§1 ports, §2 route ownership, §5 cookies) the e2e suite checks. Copied rather than
// imported from web-kit on purpose: the suite tests the running system against the contract, so drift in web-kit's
// ZONES table or in the Caddyfiles fails here instead of being silently agreed with.

export type Zone = "storefront" | "checkout" | "account" | "admin";

type ZoneContract = {
  /** `next dev` port (every zone listens on 3000 inside its container). */
  devPort: number;
  /** Health route: `{"ok":true,"service":"<name>","sha":"<GIT_SHA>"}` with `cache-control: no-store`. */
  healthPath: string;
  /** A path this zone owns, used to ask the other zones for it. */
  ownedPath: string;
};

export const ZONES: Record<Zone, ZoneContract> = {
  storefront: { devPort: 3100, healthPath: "/healthz", ownedPath: "/" },
  checkout: { devPort: 3101, healthPath: "/checkout-static/healthz", ownedPath: "/cart" },
  account: { devPort: 3102, healthPath: "/account-static/healthz", ownedPath: "/account" },
  admin: { devPort: 3103, healthPath: "/admin-static/healthz", ownedPath: "/admin/login" },
};

export const ZONE_NAMES = Object.keys(ZONES) as Zone[];

/** Service health through the gateway. auth-service's is Better Auth's built-in `{ ok: true }`. */
export const SERVICE_HEALTH = {
  "auth-service": "/api/auth/ok",
  "catalog-service": "/api/catalog/healthz",
  "order-service": "/api/orders/healthz",
} as const;

/** Signed-out requests get a 307 to `/login?next=<path>`. */
export const CUSTOMER_PROTECTED = [
  "/checkout",
  "/checkout/shipping",
  "/checkout/payment",
  "/checkout/review",
  "/order/NS-E2E-1",
  "/account",
  "/account/orders",
  "/account/returns/new",
  "/account/profile",
] as const;

/** Signed-out requests get a 307 to `/admin/login?next=<path>`. `/admin/login` itself is public. */
export const ADMIN_PROTECTED = ["/admin", "/admin/products", "/admin/orders", "/admin/customers"] as const;

/** Answer 200 with no cookies at all. */
export const PUBLIC_PATHS = ["/", "/cart", "/login", "/admin/login"] as const;

/**
 * Paths that only look like another zone's prefix. Ownership is by path segment, so the gateway sends these to the
 * default zone (storefront) and a non-default zone refuses them on its own port.
 */
export const LOOKALIKE_PATHS = ["/cartoon", "/checkouts", "/orders", "/accounting", "/administrator"] as const;

/** Body of the 404 a zone returns for a path another app owns. */
export const notServedBy = (zone: Zone) => `Not served by the ${zone} zone.`;

/** Better Auth's session cookie: `__Secure-` prefixed over https. Zones only check that it exists. */
export const sessionCookieName = (baseURL: string) =>
  new URL(baseURL).protocol === "https:" ? "__Secure-better-auth.session_token" : "better-auth.session_token";

/** `light` or `dark`; JS-readable, one year. */
export const THEME_COOKIE = "nextshop-theme";

/** Demo-state cookies (JSON, percent-encoded on the wire): `[{ productId, qty (1–10), colour? }]`. */
export const CART_COOKIE = "cart";
/** `{ address?: { name, line1, city, postcode, phone }, payment?: { method: card|upi|netbanking, last4? } }`. */
export const CHECKOUT_COOKIE = "checkout";
