# Frontend integration: web-kit 0.2.0 and the zones

How web-kit and the four zones stop using the mock catalog and the demo cookies and call catalog-service and
order-service instead. This file covers web-kit 0.2.0 file by file, the guest-cart merge in the zone proxy, the
checkout, account, storefront and admin changes, the env changes and what happens to the Phase 1 cookies. The [coverage
table](#coverage-table) at the end maps every Phase 1 data operation to its replacement.

- [api.md](api.md) owns the wire format: paths, request and response schemas, error codes. This file names the endpoints
  and the response fields web-kit relies on. If the two disagree about a field name on the wire, api.md wins and
  web-kit's mapper changes; the web-kit domain types defined here stay as they are.
- The web-kit work is phase B4 and the zone work is B5 in [execution-plan.md](execution-plan.md). The zone PRs merge
  only in the cut-over window described in [deployment.md](deployment.md); the four zones ship together and roll back
  together.
- Paths below are relative to each repo: `src/...` is `packages/web-kit/src/...`, `app/...` and `lib/...` are inside the
  zone named in the same row or heading.

## Principles

### Server-side calls only

Server Components, Server Actions and the zone proxy call the services through web-kit. No browser code calls
`/api/catalog` or `/api/orders`; the browser keeps calling only `/api/auth`, through `authClient`, as today. Calls go
straight to the service's internal URL (`CATALOG_INTERNAL_URL`, `ORDER_INTERNAL_URL`) with the same `/api/<svc>/...`
paths, not through Caddy. Internal routes (`/internal/*`) are for order-service only: no zone calls them, and web-kit
never sends `X-Internal-Token` or holds `INTERNAL_API_TOKEN`.

### Two clients

|  | `catalogFetch` | `serviceFetch` |
|---|---|---|
| Used for | Public catalog GETs: departments, product lists, one product, the batch (wishlist cards), search refine | Everything personal or admin: cart (including guest pricing and the merge), wishlist, addresses, orders, returns, track, every `/admin` call to either service |
| Base URL | `CATALOG_INTERNAL_URL` | `CATALOG_INTERNAL_URL` or `ORDER_INTERNAL_URL` |
| Headers | None: no `Cookie`, `X-Forwarded-For`, `Origin` or `X-Request-Id` | `Cookie` and `X-Forwarded-For` copied from the incoming request, `X-Request-Id` when the incoming request has one, `Origin: PUBLIC_URL`, `Content-Type: application/json` when there is a body |
| Caching | `next: { revalidate: 30 }`, no tags | `cache: "no-store"` |
| Timeout | 5 s | 5 s by default; place order 15 s (longer than order-service's own catalog calls, so it can answer 503 `busy` first); the proxy's cart merge 2 s |

- **Why the catalog client sends nothing.** Next 16.4 puts request headers into the fetch-cache key. A cached read that
  forwarded the cookie or a request id would get one cache entry per session or per request: no hits, and a fetch cache
  that keeps growing. The catalog's public reads need no identity anyway.
- **Why there are no tags.** Each zone is its own Next process with its own cache, so `revalidateTag` in an admin Server
  Action can't reach the storefront. Catalog data in the storefront can be up to 30 s old after an admin edit, and the
  stock shown on the product page up to 30 s old. Place-order is authoritative.
- **Why the service client sends `Origin`.** It is modelled on `authFetch` in `src/auth/server.ts`. service-kit's
  `requireSameOrigin` refuses a cookie-carrying write without a matching `Origin`, and `X-Forwarded-For` lets the
  services (with `trust proxy: uniquelocal`) see the shopper's address instead of the zone container's.
- catalog-service answers its public reads with `Cache-Control: public, max-age=30, stale-while-revalidate=60` and its
  `/admin/*` and `/internal/*` routes with `private, no-store`. CloudFront doesn't cache `/api/*` (CachingDisabled), so
  the header only documents intent; the zones' fetch cache is what caches.

### Base URLs are required in production

web-kit reads `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` when a call is made, never at module load. Under
`NODE_ENV=production` an unset value throws; outside production it falls back to `http://localhost:4001` and
`http://localhost:4002`. The zone env schemas also require both in production
([Environment](#environment-and-contracts)), so a misconfigured zone fails its startup check and `deploy.sh` rolls it
back instead of passing its health check.

### The taxonomy stays static

`src/commerce/taxonomy.ts` stays in web-kit as the single source of truth. The header's department row,
`DepartmentsMenu`, `DepartmentTiles`, `resolveTaxonomy` (category 404s and breadcrumbs), `productTaxonomy` and the admin
category select keep importing it synchronously, on the server and in client components. The catalog seed migration is
generated from it ([database.md](database.md)), and a B6 check asserts that `GET /api/catalog/departments` matches it.
Changing the taxonomy means a web-kit release plus a catalog migration. Only product counts come from the API.

### Product data leaves web-kit's runtime

The 72-product array and the in-memory query (`runCatalogQuery`, `matchesQuery`, `searchCatalog`) leave web-kit in
0.2.0. Every product a page shows comes from catalog-service, or, on order lines, from order-service's snapshot. The
catalog seed migration and the parity fixtures are generated once in B2 from the published web-kit 0.1.0, which still
has the data ([database.md](database.md)), so 0.2.0 doesn't need to keep it.

Pure helpers move to a data-free module, `src/commerce/product.ts`. `src/commerce/catalog.ts` is deleted, so every
remaining import of `products`, `deals`, `getProduct`, `productsUnder` or `departmentOfPath` in a zone fails to compile.
That list is the B5 to-do list; the [coverage table](#coverage-table) names the replacement for each.

### Money is converted at the boundary

- Services send integer cents in fields ending in `Cents` (`priceCents`, `compareAtCents`, `lineTotalCents`,
  `subtotalCents`, `taxCents`, `totalCents`, `unitPriceCents`, `refundCents`), currency USD.
- The mappers in `src/api/*` convert them to the dollar fields web-kit's domain types already have (`price`,
  `compareAt`, `lineTotal`, `subtotal`, `tax`, `total`, `refund`) with `fromCents(n) = n / 100`. `formatPrice` and every
  component in `src/ui/*` keep working unchanged.
- The frontend never computes a subtotal, tax or total; it shows what the service sent. The only amount sent back is
  `expectedTotalCents`, copied unchanged from `Cart.totalCents`.
- Dollar inputs are converted with `toCents(x) = Math.round(x * 100)`: the catalog's `min`/`max` URL filters (still
  dollars in the URL) and the admin price fields.

### Who stores what

| State | Guest | Signed in |
|---|---|---|
| Cart | `cart` cookie, priced by `POST /api/orders/cart/price` | order_db `cart_items` through `/api/orders/cart*`; the proxy merges a leftover guest cookie |
| Wishlist | none: saving needs an account | order_db `wishlist_items` |
| Checkout progress | none: checkout needs an account | `checkout` cookie: address, payment, `checkoutId` |
| Orders, returns, addresses | none (guest tracking uses `POST /api/orders/track`) | order_db |

`getSession()` decides which store a request uses: a session means the API, no session means the cookie. When
`getSession()` throws `AuthUnavailableError`, a cart write returns an error and never falls back to the cookie.

### Errors

`src/api/client.ts` turns every failure into one of two errors:

- `ServiceError`: a 4xx with service-kit's envelope `{ error: { code, message, ...details } }`. It carries `status`,
  `code` (lowercase snake_case, for example `out_of_stock`), `message` and `details`.
- `ServiceUnavailableError`: a network error, a timeout, any 5xx (including 503 `busy`, `db_busy` and
  `auth_unavailable`), or a 2xx body that fails its zod schema.

Code checks them with `isServiceError(error, code?)` and `isServiceUnavailable(error)`, which compare `error.name` the
way the zones' `isAuthUnavailable` does, because `instanceof` fails when two copies of a web-kit module are loaded.
Pages let `ServiceUnavailableError` reach the zone's error boundary unless a section below says otherwise: the shell,
`/cart`, the product page's saved state, the shipping prefill, the order confirmation's "Continue shopping" link and the
admin pages degrade instead. Server Actions catch both errors and answer with a message or an `?error=` redirect.

web-kit never logs cookies, emails, addresses or response bodies. Its warnings name the service, the status or error
class, and nothing else.

### Mutations refresh the page

A Server Action that writes a cookie makes Next re-render the current route; a call to a service doesn't. Every Server
Action that changes service state and doesn't end in `redirect()` calls `refresh()` from `next/cache` (present in Next
16.4.2) after the write succeeds, so the header counts, the cart lines and the saved state update as they do today.

### No service calls at build time

Every page that calls `src/api/*` or `src/server/*` is already dynamic: `StorefrontShell`, `requireUser()` and
`requireAdmin()` read request headers. `next build` in CI never reaches a service, and must not: a page that could
prerender must not call one. Because `serviceBaseUrl()` throws under `NODE_ENV=production` when the URL is unset, an
accidental build-time call fails the build instead of silently baking in data.

### One code path, no new dependencies

There is no cookie/API switch in web-kit; the zones move to 0.2.0 together. zod is already a web-kit peer dependency and
a zone dependency, and `crypto.randomUUID()` is global in Node 24, so 0.2.0 adds no dependency.

## web-kit 0.2.0, file by file

### Package

- `package.json`: `"version": "0.2.0"`, and a new `exports` entry in the existing pattern: `"./api/*"` (types
  `./dist/api/*.d.ts`, default `./dist/api/*.js`).
- Release with the kit flow (tag `v0.2.0`, `release.yml`), then `node scripts/bump-kit.mjs web-kit 0.2.0` pins the four
  zones. The zone PRs stay open until the cut-over window. Locally the workspace links web-kit, so zone work can start
  before the release.

| File | In 0.2.0 |
|---|---|
| `src/api/client.ts` | New: transport, errors, base URLs |
| `src/api/catalog.ts` | New: catalog-service calls, public and admin |
| `src/api/orders.ts` | New: order-service calls, shopper, track and admin |
| `src/commerce/catalog.ts` | Deleted: the product data goes, the helpers move to `src/commerce/product.ts` |
| `src/commerce/product.ts` | New, data-free: product types and helpers |
| `src/commerce/catalog-query.ts` | URL state only; the in-memory query is deleted (catalog-service reproduces it in SQL) |
| `src/commerce/taxonomy.ts` | Same data; adds `departmentOfCategoryPath` and `leafCategories` |
| `src/commerce/cart.ts` | Shape-only cookie parsing, availability, stock messages; pricing removed |
| `src/commerce/checkout.ts` | `checkoutId`, address max lengths, `SavedAddress` |
| `src/commerce/orders.ts` | `Order.id` is the order number, `OrderItem.id`, `cancelled`, admin action labels; seed orders and cookie code removed |
| `src/commerce/returns.ts` | New: reason slugs, status labels, refund methods, admin action labels |
| `src/commerce/wishlist.ts` | Deleted |
| `src/commerce/format.ts` | Adds `fromCents`, `toCents` |
| `src/commerce/guards.ts`, `src/commerce/theme.ts` | Unchanged |
| `src/server/cookie-store.ts` | Unchanged |
| `src/server/cart.ts` | Rewritten: guest cookie or API |
| `src/server/checkout.ts` | Same functions; `checkoutId` flows through `parseCheckout` |
| `src/server/orders.ts`, `src/server/wishlist.ts` | Rewritten: API only |
| `src/server/returns.ts`, `src/server/addresses.ts` | New |
| `src/server/shell.ts` | `commerceUnavailable` |
| `src/proxy.ts` | Guest-cart merge ([section](#guest-cart-merge-in-the-zone-proxy)) |
| `src/ui/active-department.tsx` | New client context for the product page's department |
| `src/ui/department-nav-link.tsx` | Reads the context instead of looking products up |
| `src/ui/storefront-shell.tsx`, `src/ui/site-header.tsx`, `src/ui/tab-bar.tsx` | Context provider; counts hidden when commerce is unavailable |
| `src/ui/order-card.tsx`, `src/ui/order-details.tsx`, `src/ui/order-summary.tsx` | `cancelled`, item ids, stock messages |
| `src/ui/product-card.tsx` | Imports `Product` from `commerce/product` |
| `src/ui/submit-button.tsx` | Optional `disabled` prop |
| `src/ui/departments-menu.tsx`, `src/ui/department-tiles.tsx`, the rest of `src/ui/*` | Unchanged |
| `src/auth/*`, `src/zones.ts`, `src/next-config.ts` | Unchanged |

### `src/api/client.ts`

```ts
import "server-only";
import type { z } from "zod";

export type ServiceName = "catalog" | "order";

// Signatures only. Both constructors set this.name, as AuthUnavailableError does, so the name-based guards work.

/** A 4xx from a service, parsed from service-kit's error envelope. name === "ServiceError". */
export declare class ServiceError extends Error {
  readonly service: ServiceName;
  readonly status: number;
  readonly code: string; // the envelope's code; "http_<status>" when the body isn't an envelope
  readonly details: Record<string, unknown>; // the envelope's other fields, e.g. lines for out_of_stock
  constructor(service: ServiceName, status: number, code: string, message: string, details?: Record<string, unknown>);
}

/** Unreachable, timed out, 5xx, or a 2xx body that fails its schema. name === "ServiceUnavailableError". */
export declare class ServiceUnavailableError extends Error {
  readonly service: ServiceName;
  readonly status?: number; // set for an HTTP answer
  readonly code?: string; // the envelope's code when a 5xx carried one, e.g. busy
  constructor(service: ServiceName, message: string, options?: { status?: number; code?: string; cause?: unknown });
}

export const isServiceError: (error: unknown, code?: string) => error is ServiceError;
export const isServiceUnavailable: (error: unknown) => error is ServiceUnavailableError;

/** CATALOG_INTERNAL_URL / ORDER_INTERNAL_URL; throws in production when unset, localhost:4001/4002 otherwise. */
export function serviceBaseUrl(service: ServiceName): string;

/** Public catalog GETs: no headers, next: { revalidate: 30 }, 5 s timeout. */
export function catalogFetch(path: string): Promise<Response>;

export type ServiceInit = {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  json?: unknown; // serialised as the body, with Content-Type: application/json
  headers?: HeadersInit; // extra headers, e.g. Idempotency-Key
  timeoutMs?: number; // default 5000
};

/** Personal and admin calls from Server Components and Server Actions; reads the incoming request with headers(). */
export function serviceFetch(service: ServiceName, path: string, init?: ServiceInit): Promise<Response>;

/** The same, with the incoming headers passed in: for the proxy, which has a request but no request scope. */
export function serviceFetchWith(
  incoming: Headers,
  service: ServiceName,
  path: string,
  init?: ServiceInit
): Promise<Response>;

/**
 * Runs a request and parses the answer: 2xx → schema.parse(body) (204 → undefined); 4xx → ServiceError;
 * 5xx, network errors, timeouts and schema failures → ServiceUnavailableError.
 */
export function readService<T>(
  service: ServiceName,
  request: () => Promise<Response>,
  schema: z.ZodType<T>
): Promise<T>;
```

Rules for every function built on these:

- Validate any value that goes into a path before the call and pass it through `encodeURIComponent`: product ids and
  order numbers match `^[1-9]\d{0,8}$` (order numbers after stripping a leading `#`), address and return ids are UUIDs.
  A value that fails is "not found" without a call.
- Response schemas use `z.object` (unknown keys are stripped), so an additive API field doesn't break web-kit; a missing
  or retyped field does, and surfaces as `ServiceUnavailableError`. On a schema failure, log the zod issue paths only,
  never the values.
- Order statuses parse with `z.enum(["processing", "in-transit", "delivered", "cancelled"])`. `pending` and `failed`
  are internal to order-service and filtered from every read, so seeing one is a contract failure.

### `src/api/catalog.ts`

| Function | Call | Client | Returns |
|---|---|---|---|
| `getDepartmentCounts()` | `GET /api/catalog/departments` | `catalogFetch` | `DepartmentCounts`: active-product counts keyed by slug path (`electronics`, `electronics/audio`, `electronics/audio/headphones`) |
| `countOf(counts, ...slugs)` | none | — | the count at that path, 0 when absent |
| `listProducts(params)` | `GET /api/catalog/products?...` | `catalogFetch` | `ProductPage` |
| `catalogQueryParams(query, path?)` | none | — | `ProductListParams` from a URL `CatalogQuery`, mapped so a hand-edited URL never becomes a 400: `q` cut to 100 characters; `path` joined with `/`; at most 20 non-empty `type` values; `min`/`max` through `toCents`, dropped below 1 cent; `rating`; `deals=1`; `sort`; `page` |
| `getProduct(id)` | `GET /api/catalog/products/:id` | `catalogFetch` | `Product \| undefined`: 404 and malformed ids give `undefined`; active and archived products come back with `status` and `stock` |
| `getProductsByIds(ids)` | `GET /api/catalog/products/batch?ids=` (1–100 ids) | `catalogFetch` | `{ items: Product[]; missing: string[] }`: active and archived products in the order asked; unknown ids and drafts in `missing` |
| `refineSearch(q)` | `GET /api/catalog/search/refine?q=` | `catalogFetch` | `{ slug: string; count: number }[]` from the response's `departments`: departments with a match, filtered by `q` only |
| `adminListProducts()` | `GET /api/catalog/admin/products?pageSize=200` | `serviceFetch` | `AdminProduct[]` from `items` (all statuses, by id) |
| `adminGetProduct(id)` | `GET /api/catalog/admin/products/:id` | `serviceFetch` | `AdminProduct \| undefined` |
| `adminCreateProduct(input)` | `POST /api/catalog/admin/products` | `serviceFetch` | `AdminProduct` |
| `adminUpdateProduct(id, input)` | `PATCH /api/catalog/admin/products/:id` | `serviceFetch` | `AdminProduct` (never touches stock) |
| `adminAdjustStock(id, delta, note?)` | `POST /api/catalog/admin/products/:id/stock` with `{ delta, note }` | `serviceFetch` | `{ stock: number }`; 409 `out_of_stock` (details carry the current `stock`) when stock would go below zero |
| `getCatalogStats()` | `GET /api/catalog/admin/stats` | `serviceFetch` | `CatalogStats`: product counts by status and the low-stock products |

```ts
export type ProductListParams = {
  q?: string;
  path?: string[]; // ["electronics", "audio"] → path=electronics/audio (prefix match on the leading slugs)
  types?: string[]; // subcategory slugs → repeated type=
  min?: number; // dollars from the URL; sent as cents
  max?: number;
  rating?: number;
  deals?: boolean; // deals=1
  sort?: SortKey | "reviews"; // "reviews" is API-only (home page "Popular right now"), never in the sort select
  page?: number;
  pageSize?: number; // 1–48; omitted means 12
};

export type ProductPage = {
  items: Product[];
  total: number;
  page: number; // clamped by the service to the last page
  pageCount: number; // at least 1
  facets: { types: Record<string, number> }; // subcategory slug → count over the base set; zero counts are left out
};

export type AdminProduct = Product & { status: ProductStatus; stock: number; createdAt: string; updatedAt: string };

export type AdminProductInput = {
  name: string;
  brand: string;
  path: string[]; // a leaf of the taxonomy, e.g. ["electronics", "audio", "headphones"]
  priceCents: number;
  compareAtCents: number | null;
  status: ProductStatus;
  colours: Colour[]; // in display order; hex lowercased
};

export type CatalogStats = {
  products: { total: number; draft: number; active: number; archived: number };
  outOfStock: number;
  lowStock: { id: string; name: string; stock: number }[]; // active, stock 5 or below, lowest first, at most 20
};
```

The batch endpoint is also how order-service prices carts and checks wishlist saves; it calls it directly, not through
web-kit.

### `src/api/orders.ts`

All calls use `serviceFetch` against `ORDER_INTERNAL_URL`. Zones call the shopper functions only through the
`src/server/*` stores; they call the admin functions directly.

| Function | Call | Returns |
|---|---|---|
| `fetchCart()` | `GET /api/orders/cart` | `Cart` |
| `priceCart(lines)` | `POST /api/orders/cart/price` with `{ lines }` (public, at most 50 lines) | `Cart` |
| `addCartItems(lines)` | `POST /api/orders/cart/items` with `{ lines: [{ productId, colour?, qty }] }` (1–50 lines) | `{ cart, added, capped, dropped }`; a one-line call answers 409 `line_max_qty`, `cart_full` or `unavailable` instead |
| `setCartItemQty(line, qty)` | `PUT /api/orders/cart/items` with `{ productId, colour?, qty }`; qty 0 deletes | `Cart`, from the response's `cart` |
| `fetchWishlist()` | `GET /api/orders/wishlist` | `{ ids: string[]; total: number }`: product ids from `items[].productId`, oldest first |
| `putWishlistItem(productId)` | `PUT /api/orders/wishlist/:productId` (idempotent) | `void`; 409 `wishlist_full` at 100, 409 `unavailable` for a product that isn't active, 404 for a malformed id |
| `deleteWishlistItem(productId)` | `DELETE /api/orders/wishlist/:productId` (idempotent) | `void` |
| `fetchAddresses()` | `GET /api/orders/addresses` | `SavedAddress[]` from `items`: default first, then by last use |
| `patchDefaultAddress(id)` | `PATCH /api/orders/addresses/:id` with `{ isDefault: true }` | `SavedAddress`; 404 for an address the caller doesn't have |
| `deleteAddressById(id)` | `DELETE /api/orders/addresses/:id` | `void` (204); 404 as above |
| `createOrder(input, checkoutId)` | `POST /api/orders` with `{ address, payment, expectedTotalCents }` and `Idempotency-Key: <checkoutId>`, 15 s timeout | `Order` (201 placed now, 200 a replay) |
| `fetchOrders(page, pageSize)` | `GET /api/orders?page=&pageSize=` (pageSize 1–48) | `OrderPage` |
| `fetchOrder(orderNumber)` | `GET /api/orders/:orderNumber` | `Order \| undefined` (404 → `undefined`) |
| `fetchReturns()` | `GET /api/orders/returns?pageSize=48` | `Return[]` from `items`, newest first |
| `fetchReturnableItems()` | `GET /api/orders/returns/eligible` | `{ items: ReturnableItem[]; units: number }` |
| `createReturn(input)` | `POST /api/orders/returns` with `{ orderNumber, orderItemId, reason, refundMethod }` | `Return`; 409 `already_returned`, 409 `not_eligible`, 404 |
| `postTrack(orderNumber, email)` | `POST /api/orders/track` with `{ orderNumber, email }` (public) | `TrackedOrder \| undefined` (404 and 400 → `undefined`); 429 `rate_limited` |
| `adminListOrders({ status?, q? })` | `GET /api/orders/admin/orders?pageSize=200`, plus `status` and `q` only when set (the API answers 400 to an empty `status=` or `q=`) | `Page<AdminOrder>`, newest first |
| `adminGetOrder(orderNumber)` | `GET /api/orders/admin/orders/:orderNumber` | `AdminOrderDetail \| undefined` |
| `adminSetOrderStatus(orderNumber, status, note?)` | `POST /api/orders/admin/orders/:orderNumber/status` with `{ status, note }` | `AdminOrderDetail`; 409 `invalid_transition` |
| `adminListReturns({ status? })` | `GET /api/orders/admin/returns?pageSize=200`, plus `status` only when set | `AdminReturn[]` from `items`, newest first |
| `adminSetReturnStatus(id, status, note?)` | `POST /api/orders/admin/returns/:id/status` with `{ status, note }` | `AdminReturn`; 409 `invalid_transition` |
| `getOrderStats()` | `GET /api/orders/admin/stats` | `OrderStats` |

The guest-cart merge (`POST /api/orders/cart/merge`) is called by the proxy with `serviceFetchWith`, not through a
wrapper here; the proxy only needs the status. `POST /api/orders/demo-orders` is for the e2e suites and has no wrapper.

### Domain types

These are what zones and `src/ui/*` see. The comments say which API field each one maps from.

```ts
// src/commerce/product.ts
export type Colour = { name: string; hex: string };
export type ProductStatus = "draft" | "active" | "archived";
export type Product = {
  id: string; // integer identity as a string, "1"–"72" for the seed
  name: string;
  brand: string;
  price: number; // priceCents / 100
  compareAt?: number; // compareAtCents / 100; absent when null
  rating: number;
  reviews: number; // reviewCount
  path: string[]; // [department, category, subcategory?]
  colours?: Colour[]; // absent when the product has none, never [] (the product page tests it for truthiness)
  status: ProductStatus; // public reads give active or archived
  stock: number; // units that can be bought now; only the product page shows it
};

// src/commerce/cart.ts
export type CartLine = { productId: string; qty: number; colour?: string }; // also the cookie and request shape
export type Availability = "in_stock" | "low_stock" | "out_of_stock" | "unavailable";
export type CartProduct = Pick<Product, "id" | "name" | "brand" | "price" | "compareAt" | "colours" | "status">;
export type CartItem = CartLine & {
  product: CartProduct | null; // null: the catalog doesn't know the product (unknown id or draft)
  lineTotal: number; // lineTotalCents / 100
  availability: Availability;
  available: number; // units of the product in stock now (0 when out of stock or unavailable)
  blocked: boolean; // computed by the mapper with api.md's rule; see the stock table
};
export type Cart = {
  lines: CartItem[];
  count: number; // units, from "units"
  subtotal: number; // blocked lines excluded by the service
  tax: number;
  total: number;
  totalCents: number; // posted back unchanged as expectedTotalCents
  canCheckout: boolean;
};

// src/commerce/checkout.ts
export type CheckoutState = { address?: Address; payment?: Payment; checkoutId?: string };
export type SavedAddress = Address & { id: string; isDefault: boolean; lastUsedAt: string };

// src/commerce/orders.ts
export type OrderStatus = "processing" | "in-transit" | "delivered" | "cancelled";
export type OrderItem = { id: string; productId: string; name: string; colour?: string; qty: number; price: number };
export type Order = {
  id: string; // String(orderNumber), digits only, e.g. "1002"; the order's UUID never leaves order-service
  email: string;
  placedAt: string; // ISO timestamp
  status: OrderStatus;
  deliveryDate: string; // deliveredAt once delivered, else estimatedDelivery (placement + 5 days)
  cancelledAt?: string;
  items: OrderItem[]; // price = unitPriceCents / 100; colour "" or null → absent
  subtotal: number;
  tax: number;
  total: number;
  shipTo: Address;
  payment: string; // paymentSummary({ method, last4 }), e.g. "Card ending 4242"
};
export type OrderPage = { items: Order[]; total: number; page: number; pageCount: number };
export type TrackedOrder = Pick<Order, "id" | "status" | "placedAt" | "deliveryDate" | "cancelledAt"> & {
  items: string[]; // item names only
};
export type OrderEvent = { status: OrderStatus; actor: "user" | "admin" | "system"; note?: string; at: string };
export type AdminOrder = Order & { stockReleasePending: boolean }; // admin list rows
export type AdminOrderDetail = AdminOrder & {
  events: OrderEvent[]; // oldest first
  allowedTransitions: OrderStatus[]; // the only actions the detail page offers
  returns: AdminReturn[];
};
export type OrderStats = {
  orders: { total: number; processing: number; inTransit: number; delivered: number; cancelled: number };
  returns: { requested: number; approved: number; rejected: number; received: number; refunded: number };
};

// src/commerce/returns.ts
export type Return = {
  id: string; // the return's UUID, used only by the admin status call
  number: string; // returnNumber, already "R" + n, e.g. "R1001"
  orderNumber: string;
  item: { id: string; productId: string; name: string; colour?: string; qty: number }; // orderItemId, productId, …
  reason: ReturnReason;
  refundMethod: RefundMethod;
  refund: number; // refundCents / 100
  status: ReturnStatus;
  requestedAt: string;
};
export type AdminReturn = Return & {
  email: string; // the order's email
  allowedTransitions: ReturnStatus[]; // the only actions the triage page offers
};
export type ReturnableItem = {
  orderNumber: string;
  deliveredAt: string;
  returnBy: string; // deliveredAt + 30 days
  refund: number; // refundCents / 100: what a return would refund
  item: OrderItem; // from orderItemId, productId, name, colour, qty, unitPriceCents
};
```

The schemas parse only the fields above; the rest of each response (`currency`, `imageUrl`, `userId`, the other
timestamps, `revenueCents` and so on) is stripped.

### `src/commerce/*`

- **`product.ts` (new).** `Colour`, `ProductStatus`, `Product`, `PRODUCT_ID` (`/^[1-9]\d{0,8}$/`), `isProductId`,
  `shortName({ name })` (text before the first comma; it now takes anything with a `name`, so order items use it too),
  `discountPercent(product)`, `productTaxonomy(product)`.
- **`catalog.ts` (deleted).** `products`, `deals`, `getProduct` and `productsUnder` are gone; the coverage table names
  each call site's replacement. `departmentOfPath` is replaced by `departmentOfCategoryPath` plus the product-page
  context.
- **`catalog-query.ts`.** Keeps the URL half the zones use: `SORTS`, `SortKey`, `SearchParams`, `PAGE_SIZE`,
  `CatalogQuery`, `parseCatalogQuery`, `toSearchParams`, `hrefWith`. `runCatalogQuery`, `matchesQuery` and
  `searchCatalog` are deleted: catalog-service reproduces them in SQL, checked by its parity tests. `parseCatalogQuery`
  keeps ignoring `sort=reviews`, which isn't in `SORTS`.
- **`taxonomy.ts`.** Data unchanged. Adds `departmentOfCategoryPath(pathname)` (the first slug of `/category/...`, else
  `undefined`) and `leafCategories()`: every subcategory, plus every category without subcategories, as
  `{ path: string[]; label: string }` in taxonomy order, label `Electronics › Audio › Headphones`.
- **`cart.ts`.** Keeps `CART_COOKIE`, `MAX_QTY` (10), `MAX_CART_LINES` (50), `sameLine`, `clampQty`. Removes `TAX_RATE`,
  `totalsFor` and `buildCart`: pricing is order-service's. Adds the types above, `EMPTY_CART` (zeros,
  `canCheckout: false`), `stockMessage` and `isBlocked`. `parseCartLines` becomes shape-only, since there is no catalog
  to check against:
  - not an array → `[]`; each line must be a record whose `productId` matches `PRODUCT_ID`;
  - `qty` goes through `clampQty`; `colour` is kept when it's a string of 1–40 characters after trimming, else dropped;
  - repeated product + colour lines merge with qty capped at 10; the first 50 lines survive.
  - Unknown products and colours are no longer dropped here: the service flags them `unavailable` when it prices the
    cookie, and drops them when it merges it.

  ```ts
  /** The line's message on /cart and in OrderSummary; the service decides the availability. */
  export function stockMessage(line: Pick<CartItem, "availability" | "available">): string | undefined {
    switch (line.availability) {
      case "unavailable":
        return "No longer available";
      case "out_of_stock":
        return "Out of stock";
      case "low_stock": // stock 1–5, or the product's cart quantity is above its stock
        return `Only ${line.available} left`;
      case "in_stock":
        return undefined;
    }
  }

  /**
   * api.md's blocked-line rule, for styling: a product's colours share one stock count, so a low-stock line is blocked
   * when the quantity over all of the product's lines is above `available`. The mapper sets CartItem.blocked with it;
   * the service's canCheckout is still what disables checkout.
   */
  export function isBlocked(
    line: Pick<CartItem, "productId" | "availability" | "available">,
    lines: readonly Pick<CartItem, "productId" | "qty">[]
  ): boolean {
    if (line.availability === "unavailable" || line.availability === "out_of_stock") return true;
    const cartQty = lines
      .filter((other) => other.productId === line.productId)
      .reduce((sum, other) => sum + other.qty, 0);
    return line.availability === "low_stock" && cartQty > line.available;
  }
  ```

- **`checkout.ts`.** Adds `checkoutId` to `CheckoutState`, `isCheckoutId` (lowercase UUID,
  `/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/`), `SavedAddress`, and
  `ADDRESS_MAX_LENGTHS = { name: 80, line1: 120, city: 60, postcode: 12, phone: 24 }`. `parseAddress` rejects an address
  with any field over its limit, so a hand-edited cookie can't carry what order-service rejects; the checkout zone's
  `SHIPPING_FIELDS` read their `maxLength` from it. `parseCheckout` keeps a valid `checkoutId` and drops anything else.
  `firstIncompleteStep` treats a missing `checkoutId` as payment incomplete ([Checkout](#checkout)).
- **`orders.ts`.** The types above; `STATUSES`, now exported as `ORDER_STATUSES` and used by the order schema, gains
  `cancelled`; `statusLabel`; `itemCount`; `normaliseOrderNumber(value)` (trims, strips one leading `#`, returns the
  digits when they match `^[1-9]\d{0,8}$`, else `undefined`); and the admin button labels. Which transitions an order
  allows comes from the API (`allowedTransitions`, mirroring [database.md](database.md)'s table), so web-kit doesn't
  keep a second copy of the rules.

  ```ts
  export const ORDER_TRANSITION_LABELS: Record<"in-transit" | "delivered" | "cancelled", string> = {
    "in-transit": "Mark shipped",
    delivered: "Mark delivered",
    cancelled: "Cancel order",
  };

  /** "Delivered 6 Sep", "In transit · arrives Thu 17 Sep", "Processing · arrives Sun 20 Sep", "Cancelled 12 Oct" */
  export function statusLabel(order: Pick<Order, "status" | "deliveryDate" | "placedAt" | "cancelledAt">): string {
    switch (order.status) {
      case "delivered":
        return `Delivered ${formatShortDate(order.deliveryDate)}`;
      case "cancelled":
        return `Cancelled ${formatShortDate(order.cancelledAt ?? order.placedAt)}`;
      case "in-transit":
        return `In transit · arrives ${formatWeekdayDate(order.deliveryDate)}`;
      case "processing":
        return `Processing · arrives ${formatWeekdayDate(order.deliveryDate)}`;
    }
  }
  ```

  Removed: `ORDERS_COOKIE`, `MAX_STORED_ORDERS`, `DEMO_ADDRESS`, `SEED_EMAIL`, `SEED_ORDERS`, `seedOrdersFor`,
  `parseOrder`, `parseOrders`, `newestFirst`, `nextOrderId`. Demo history comes from `POST /api/orders/demo-orders` in
  dev and CI.
- **`returns.ts` (new).** Defined once, used by the account and admin zones:

  ```ts
  export const RETURN_REASONS = {
    changed_mind: "Changed my mind",
    damaged: "Arrived damaged or faulty",
    not_as_described: "Not as described",
    wrong_item: "Wrong item sent",
    doesnt_fit: "Doesn't fit",
  } as const;
  export type ReturnReason = keyof typeof RETURN_REASONS;
  export const isReturnReason = (value: unknown): value is ReturnReason =>
    typeof value === "string" && Object.hasOwn(RETURN_REASONS, value);

  export type ReturnStatus = "requested" | "approved" | "rejected" | "received" | "refunded";
  export const RETURN_STATUS_LABELS: Record<ReturnStatus, string> = {
    requested: "Requested",
    approved: "Approved",
    received: "Received",
    refunded: "Refunded",
    rejected: "Rejected",
  };
  export const returnStatusTone: Record<ReturnStatus, string> = {
    requested: "text-deal",
    approved: "text-deal",
    received: "text-deal",
    refunded: "text-success",
    rejected: "text-muted",
  };
  export const RETURN_TRANSITION_LABELS: Record<"approved" | "rejected" | "received" | "refunded", string> = {
    approved: "Approve",
    rejected: "Reject",
    received: "Mark received",
    refunded: "Mark refunded",
  };

  export type RefundMethod = "original" | "credit";
  export const REFUND_METHODS: Record<RefundMethod, string> = {
    original: "Original payment method",
    credit: "NextShop credit",
  };
  export const isRefundMethod = (value: unknown): value is RefundMethod =>
    typeof value === "string" && Object.hasOwn(REFUND_METHODS, value);
  ```

- **`wishlist.ts` (deleted).** `WISHLIST_COOKIE`, `MAX_WISHLIST` and `parseWishlist` go; the 100-item cap is
  order-service's (`wishlist_full`).
- **`format.ts`.** Adds `fromCents(cents)`, which returns `cents / 100`, and `toCents(amount)`, which returns
  `Math.round(amount * 100)`.

### `src/server/*` stores

| Module | Phase 1 function | 0.2.0 |
|---|---|---|
| `server/cart.ts` | `getCartLines()` | `getGuestCartLines()`: the `cart` cookie only, through the shape-only `parseCartLines` |
|  | `getCart()` | `getCart()`, wrapped in React `cache()` so the shell and the page share one call. Session → `fetchCart()`. No session → the cookie's lines → `priceCart(lines)`, or `EMPTY_CART` without a call when the cookie has none. `AuthUnavailableError` propagates |
|  | `writeCartLines(lines)` | Removed; use `addCartLines` or `setCartLineQty` |
|  | `clearCart()` | Removed. order-service deletes the ordered lines when it places an order; the proxy deletes a merged guest cookie |
|  | (new) | `addCartLines(lines: CartLine[]): Promise<AddLinesResult>`. Session → `addCartItems`; guest → the cookie, rules below. `AuthUnavailableError` propagates, so the caller answers with an error and the cookie is never written for a signed-in shopper |
|  | (new) | `setCartLineQty(line: Omit<CartLine, "qty">, qty: number): Promise<void>`. Session → `setCartItemQty` (0 deletes); guest → the cookie (set the line, or remove it at 0). `AuthUnavailableError` propagates |
| `server/wishlist.ts` | `getWishlistIds()` | `getWishlistIds()`, in `cache()`. Signed out → `[]` with no call; signed in → `fetchWishlist().ids`. The shell, the product page and the account overview need only this |
|  | `getWishlist()` | `getWishlist()`: `getWishlistIds()`, then `getProductsByIds(ids)` (`GET /api/catalog/products/batch` through `catalogFetch`); products in saved order, ids the batch reports `missing` left out, archived products kept with their status. `[]` with no call when there are no ids |
|  | `writeWishlistIds(ids)` | Removed; `saveToWishlist(productId)` (`putWishlistItem`) and `removeFromWishlist(productId)` (`deleteWishlistItem`) |
| `server/orders.ts` | `getPlacedOrders()`, `getOrdersFor(email)`, `nextPlacedOrderId()`, `savePlacedOrder(order)` | Removed |
|  | `getOrderFor(id, email)` | `getMyOrder(orderNumber)`, in `cache()`: `normaliseOrderNumber`, then `fetchOrder`. `undefined` for a malformed number (no call) or a 404, which is also what another shopper's order returns |
|  | (new) | `listMyOrders({ page = 1, pageSize = 12 } = {})` → `fetchOrders` |
|  | `findOrderForGuest(id, email)` | `findTrackedOrder(orderNumber, email)` → `postTrack` |
|  | (new) | `submitOrder({ address, payment, expectedTotalCents }, checkoutId)` → `createOrder` |
| `server/returns.ts` (new) | — | `listMyReturns()` → `fetchReturns` (the 48 newest); `listReturnableItems()` → `fetchReturnableItems` (`{ items, units }`); `requestReturn(input)` → `createReturn` |
| `server/addresses.ts` (new) | — | `listAddresses()` → `fetchAddresses`; `setDefaultAddress(id)` → `patchDefaultAddress`; `deleteAddress(id)` → `deleteAddressById` |
| `server/checkout.ts` | `getCheckout()`, `writeCheckout(state)`, `clearCheckout()` | Unchanged signatures. `parseCheckout` now keeps `checkoutId`, so `writeCheckout({ ...(await getCheckout()), address })` preserves it |
| `server/cookie-store.ts` | all | Unchanged; the guest cart and the checkout cookie still use it |
| `server/shell.ts` | `getShellData()` | See [below](#getshelldata) |

```ts
/** Mirrors POST /api/orders/cart/items' answer, for both paths. */
export type AddLinesResult = {
  added: (CartLine & { name: string })[]; // inserted or increased; qty is the line's new quantity
  capped: CartLine[]; // the 10 cap cut the request short (qty 10); a line can be in added and capped
  dropped: (CartLine & { reason: "unavailable" | "cart_full" })[]; // not added; qty as requested
  /** One-line calls only: the API's 409 code (or the same rule on the cookie). Nothing changed. */
  reason?: "line_max_qty" | "cart_full" | "unavailable";
};
```

On the signed-in path the store turns a one-line 409 `line_max_qty`, `cart_full` or `unavailable` into `reason`, and
takes each added line's `name` from the returned cart. The guest path ports today's `addToCart` and `buyAgain` cookie
logic to the same result:

1. Look each product up with `getProduct(id)` from `src/api/catalog.ts` (cached for 30 s). Missing, draft or archived →
   `dropped` with `reason: "unavailable"` (one-line call: `reason: "unavailable"`, nothing written).
2. Colour: the requested colour when the product has it, else the product's first colour, else none.
3. A line already at 10 → `capped` (one-line call: `reason: "line_max_qty"`). A new line when the cookie already has 50
   lines → `dropped` with `reason: "cart_full"` (one-line call: `reason: "cart_full"`). Otherwise
   `qty = min(10, current + qty)` → `added`, and also `capped` when the cap cut it short.
4. Write with the existing byte-budget logic (`MAX_COOKIE_BYTES`, newest lines dropped first). A line that doesn't
   survive the write counts as dropped with `reason: "cart_full"`.

### `getShellData`

```ts
export type ShellData = {
  session: AuthSession | null;
  /** auth-service couldn't be asked, so the chrome renders signed out. Protected pages still fail closed. */
  authUnavailable: boolean;
  /** order-service couldn't be asked, so the header hides the cart and wishlist counts. */
  commerceUnavailable: boolean;
  cartCount: number;
  cartSubtotal: number;
  wishlistCount: number;
};
```

Still wrapped in `cache()`. In order:

1. The session comes from `sessionForChrome()`, unchanged.
2. `authUnavailable` → `commerceUnavailable: true`, zero counts, no service call. A session cookie exists, so the cart
   lives in order_db, and order-service would answer 503 `auth_unavailable` anyway.
3. Otherwise `Promise.all([getCart(), getWishlistIds()])`. A guest's wishlist is `[]` with no call, and an empty guest
   cookie costs no call either.
4. `ServiceUnavailableError` from either → `commerceUnavailable: true`, zero counts. `ServiceError` 401 → zero counts
   and `commerceUnavailable: false`, as for a guest with an empty cart. Anything else propagates.
5. `cartCount = cart.count` (the API's `units`), `cartSubtotal = cart.subtotal`, `wishlistCount = ids.length`.

### `src/ui/*`

- **`active-department.tsx` (new, client).** `ActiveDepartmentProvider` holds an optional department slug.
  `SetActiveDepartment({ slug })` sets it in an effect and clears it on unmount (and when `slug` changes).
  `useActiveDepartment()` reads it.
- **`department-nav-link.tsx`.** Calls `usePathname()` and `useActiveDepartment()` unconditionally at the top, then
  `active = departmentOfCategoryPath(pathname) === slug || (pathname.startsWith("/products/") && productDepartment ===
  slug)`, where `productDepartment` is the context value. The 72 products are no longer in the client bundle. On product
  pages the underline appears after hydration, not in the server HTML; that is accepted.
- **`storefront-shell.tsx`.** Wraps everything it renders in `ActiveDepartmentProvider` (the header reads it, the
  product page inside `main` sets it) and passes `countsHidden={commerceUnavailable}` to `SiteHeader` and `TabBar`.
- **`site-header.tsx`, `tab-bar.tsx`.** New `countsHidden` prop. When true: the desktop cart button reads "Cart" with no
  count or subtotal, the mobile cart square shows `BagIcon` instead of a number (aria-label "Cart"), the wishlist slot
  reads "Wishlist", the tab bar's cart tab reads "Cart", and `PopOnChange` isn't rendered.
- **`departments-menu.tsx`, `department-tiles.tsx`.** Unchanged: static taxonomy, no API call.
- **`order-card.tsx`.** `statusTone` gains `cancelled: "text-muted"`. Actions: delivered → "Buy again" and "Start a
  return" (unchanged); processing and in-transit → "Track parcel" (unchanged); cancelled → only "View order". Links keep
  using `order.id`, now the order number.
- **`order-details.tsx`.** `OrderItems` keys lines by `item.id`.
- **`order-summary.tsx`.** Imports `shortName` from `commerce/product`. Each line shows `stockMessage(line)` under the
  colour and quantity (`text-deal`, 13px); a line whose `product` is `null` reads "Item no longer available". This is
  the checkout steps' side panel, so shipping, payment and review all show it.
- **`product-card.tsx`.** Imports `Product` from `commerce/product`; renders as today.
- **`submit-button.tsx`.** Optional `disabled` prop: `disabled={pending || disabled}`.

### Tests (B4)

- `test/api-client.test.ts` (new): `catalogFetch` sends no `Cookie`, `X-Forwarded-For`, `Origin` or `X-Request-Id` and
  passes `next: { revalidate: 30 }`; `serviceFetch` forwards `Cookie`, `X-Forwarded-For` and `X-Request-Id`, sets
  `Origin` and `cache: "no-store"`; `serviceBaseUrl` throws in production when unset and falls back to localhost
  otherwise; 4xx → `ServiceError` with the envelope's code; 5xx, timeout and network error → `ServiceUnavailableError`;
  a body that fails its schema → `ServiceUnavailableError`.
- `test/proxy.test.ts`: the merge cases in [the proxy section](#tests).
- `test/server-stores.test.ts`: `getCart`, `addCartLines` and `setCartLineQty` use the API with a session and the cookie
  without one; `AuthUnavailableError` never writes the cookie; the wishlist makes no call signed out; `getShellData`
  sets `commerceUnavailable` on outages and treats 401 as a guest.
- `test/cart.test.ts`: shape-only `parseCartLines`; `stockMessage` and `isBlocked` for each row of the
  [stock table](#stock-messages), including two colours of one low-stock product whose quantities add up past its
  stock.
- `test/checkout-wishlist.test.ts` (rename to `test/checkout.test.ts`): `parseCheckout` keeps a valid `checkoutId` and
  drops others; `firstIncompleteStep`; address max lengths.
- `test/orders.test.ts`: `statusLabel` for all four statuses; `normaliseOrderNumber`; the order schema rejects
  `pending` and `failed`. `test/returns.test.ts` (new): reason slugs and labels, status labels, `isReturnReason`,
  `isRefundMethod`.
- `test/catalog-query.test.ts` keeps the URL parsing cases and drops the `runCatalogQuery` ones (catalog-service's
  parity tests cover that behaviour now). A new `test/api-catalog.test.ts` checks `catalogQueryParams`: dollars become
  cents, `path` is joined, `type` repeats, and out-of-range values are dropped rather than sent. `test/catalog.test.ts`
  becomes `test/product.test.ts` for `shortName`, `discountPercent` and `productTaxonomy` with hand-made products.

## Guest-cart merge in the zone proxy

A guest's cart is the `cart` cookie. Once the shopper is signed in, web-kit's `createZoneProxy` moves it into their
account cart on the server, before any page, RSC request, prefetch or Server Action in any zone reads the cart. The
proxy runs on the Node runtime in Next 16 and can rewrite both the forwarded request's cookies and the response's. This
covers email sign-in, Google (whose `callbackURL` loads the destination directly), registration, and the e2e flow that
writes a cart cookie and opens `/checkout/shipping`. The login form, the register form and Google's `callbackURL` don't
change. There is no client-side merger.

### When it runs

`proxy` becomes `async`. The three existing steps are unchanged and run first: the zone's health path passes, another
app's path gets the plain 404, and a protected path without a session cookie gets the 307 to sign-in. The merge runs
only on a request that passed all three and has both:

1. the Better Auth session cookie (`getSessionCookie(request)`), and
2. a `cart` cookie.

```mermaid
flowchart TD
  A[Request reaches createZoneProxy] --> B{Health path?}
  B -- yes --> N[NextResponse.next]
  B -- no --> C{Owned by this zone?}
  C -- no --> X[404 Not served by this zone]
  C -- yes --> D{Protected path without a session cookie?}
  D -- yes --> L[307 to sign-in]
  D -- no --> E{Session cookie and cart cookie?}
  E -- no --> N
  E -- yes --> F{Cookie has valid lines?}
  F -- no --> G[Strip cart from the request and delete the cookie]
  F -- yes --> H[POST /api/orders/cart/merge with a 2 s timeout]
  H -- 2xx --> G
  H -- "401, other 4xx, 5xx, timeout" --> N
```

### Algorithm

1. Parse the cookie: `JSON.parse(request.cookies.get("cart").value)` inside `try`, then the shape-only `parseCartLines`.
   No lines (malformed JSON, not an array, nothing valid) → step 4 with no service call.
2. Call `POST ${ORDER_INTERNAL_URL}/api/orders/cart/merge` with body `{ lines }`, through `serviceFetchWith` with the
   request's headers, `method: "POST"`, `json: { lines }` and `timeoutMs: 2000`. That forwards the whole `Cookie` header
   and `X-Forwarded-For` (and `X-Request-Id` when present), sends `Origin: PUBLIC_URL` and
   `Content-Type: application/json`, and uses `cache: "no-store"`.
3. Only the status matters; the body (`{ cart, dropped[] }`) is ignored. Products that can't be merged come back in
   `dropped[]` and are gone with the cookie.
4. Act on the answer:

| Answer | Proxy returns | Why |
|---|---|---|
| 2xx, or a cookie with no valid lines | `NextResponse.next({ request: { headers } })`, where `headers` is a copy of the request headers with the `cart=...` pair removed from `Cookie` (every other pair left byte for byte; the header is dropped if nothing is left), plus `Set-Cookie` deleting `cart`: `Path=/`, `Max-Age=0`, `HttpOnly`, `SameSite=Lax`, `Secure` in production | The page rendering this very request reads the merged account cart, and the browser forgets the cookie |
| 401 | `NextResponse.next()`; cookie kept | The session cookie is stale, so the shopper is a guest and the cookie is still their cart |
| Timeout, network error, 5xx (including 503 `auth_unavailable`), 429 | `NextResponse.next()`; cookie kept; one `console.warn` with the status or error name | The next request retries |
| Any other 4xx | Same as 5xx | A contract bug must not lose a guest's cart; the warning makes it visible |

```ts
async function mergeGuestCart(request: NextRequest): Promise<NextResponse> {
  let raw: unknown;
  try {
    raw = JSON.parse(request.cookies.get(CART_COOKIE)?.value ?? "");
  } catch {
    raw = undefined;
  }
  const lines = parseCartLines(raw);
  if (lines.length === 0) return dropCartCookie(request);

  try {
    const response = await serviceFetchWith(request.headers, "order", "/api/orders/cart/merge", {
      method: "POST",
      json: { lines },
      timeoutMs: 2000,
    });
    if (response.ok) return dropCartCookie(request);
    if (response.status !== 401) console.warn(`[web-kit] cart merge answered ${response.status}; keeping the cookie.`);
  } catch (error) {
    console.warn(`[web-kit] cart merge failed (${(error as Error).name}); keeping the cookie.`);
  }
  return NextResponse.next();
}

function dropCartCookie(request: NextRequest): NextResponse {
  const headers = new Headers(request.headers);
  const rest = (headers.get("cookie") ?? "")
    .split(";")
    .map((pair) => pair.trim())
    .filter((pair) => pair !== "" && !pair.startsWith(`${CART_COOKIE}=`));
  if (rest.length > 0) headers.set("cookie", rest.join("; "));
  else headers.delete("cookie");

  const response = NextResponse.next({ request: { headers } });
  response.cookies.set(CART_COOKIE, "", {
    path: "/",
    maxAge: 0,
    httpOnly: true,
    sameSite: "lax",
    secure: process.env.NODE_ENV === "production",
  });
  return response;
}
```

### Why repeats are safe

order-service merges with a rule that is idempotent by construction ([api.md](api.md)):

- for each `(productId, colour)`: `qty = min(10, max(account qty, guest qty))`;
- account lines keep their order; guest-only lines are appended until the cart has 50 lines;
- unknown or inactive products come back in `dropped[]`.

Two tabs, a prefetch racing the page, or a retry after a timeout whose merge actually landed all change nothing. The
cost is one extra call on the first request after sign-in; after that the cookie is gone.

The max rule is also why cart writes never fall back to the cookie for a shopper with a session, even when auth-service
is down. An item added to the cookie during an outage would be invisible on the signed-in cart page, and a later merge
would keep the larger of the two quantities, not their sum, so the addition could silently vanish.

### Tests

`test/proxy.test.ts` mocks `fetch` and adds:

- no session cookie, or no cart cookie → no call, request passes unchanged;
- 2xx → the forwarded `cookie` header lacks `cart=` and keeps every other pair unchanged, and the response deletes
  `cart` with `Path=/` and `Max-Age=0`;
- 401, 404, 500 and a rejected fetch (timeout) → passes unchanged with the cookie kept;
- a junk cart cookie → deleted without a call;
- the merge never runs for another zone's path, the health path, or a protected path that gets the 307;
- the request sends `Origin: PUBLIC_URL` and `X-Forwarded-For`, and gives up after 2 s.

## Checkout

### `checkoutId`

`checkoutId` is the `Idempotency-Key` of one checkout attempt. It lives in the `checkout` cookie
([contracts.md §5](../contracts.md#5-cookie-contracts-demo-state-until-phase-2)).

| Moment | What happens to `checkoutId` |
|---|---|
| `savePayment` (a Server Action, so it can write cookies) | Set to `crypto.randomUUID()` when the cookie has none; kept when it has one |
| `saveShipping` | Kept: it spreads the current state |
| `firstIncompleteStep` | Missing → `/checkout/payment`. A Phase 1 cookie with address and payment but no id goes back to payment once |
| `placeOrder` | Sent as `Idempotency-Key`. A retry with the same key returns the placed order, or resumes a pending one |
| Order placed | `clearCheckout()` deletes the cookie, id included |
| Sign-out | `clearCheckoutProgress` (account and admin zones) deletes it |

The review page can't mint the id: it's a Server Component, and Next lets only Server Actions and Route Handlers write
cookies.

```ts
// src/commerce/checkout.ts
export function parseCheckout(value: unknown): CheckoutState {
  if (!isRecord(value)) return {};
  const state: CheckoutState = {};
  const address = parseAddress(value.address);
  const payment = parsePayment(value.payment);
  if (address) state.address = address;
  if (payment) state.payment = payment;
  if (isCheckoutId(value.checkoutId)) state.checkoutId = value.checkoutId;
  return state;
}

export function firstIncompleteStep(state: CheckoutState): CheckoutStep {
  if (!state.address) return CHECKOUT_STEPS[0];
  if (!state.payment || !state.checkoutId) return CHECKOUT_STEPS[1];
  return CHECKOUT_STEPS[2];
}

// zones/checkout/lib/actions.ts, savePayment after validation
const checkout = await getCheckout();
if (!checkout.address) redirect("/checkout/shipping");
await writeCheckout({ ...checkout, payment: result.payment, checkoutId: checkout.checkoutId ?? crypto.randomUUID() });
redirect("/checkout/review");
```

The storefront's `/login` page computes "Returning to checkout · step n of 3" with the same `firstIncompleteStep`
(`lib/checkout-step.ts`), so it follows the new rule with no code change.

### `/checkout` and the step loader

`app/checkout/page.tsx` and `app/checkout/load-step.ts` keep their logic: `requireUser`, then `getCart()` (now
`GET /api/orders/cart`, since the shopper is signed in) and `getCheckout()`. An empty cart goes to `/cart`; a later step
with an earlier one incomplete goes back. A cart whose lines are all blocked still has lines, so it reaches the review
page, where "Place order" is disabled.

### Shipping

`app/checkout/shipping/page.tsx` pre-fills the form in this order: the checkout cookie's address, else the first entry
of `listAddresses()` (the default address, else the most recently used one), else `{ name: user.name }`. A saved address
is used as stored, including its name; only the empty fallback takes the account name. `listAddresses()` failing for any
reason falls back to `{ name: user.name }`. Only the `Address` fields go to the form (not `id`, `isDefault`,
`lastUsedAt`). Addresses are saved by order-service when an order is placed; there is still no add form, and
`saveShipping` only writes the cookie.

### Cart page

`app/cart/page.tsx` (public):

- Reads `getCart()`: `GET /api/orders/cart` signed in, `POST /api/orders/cart/price` for a guest's cookie, no call for
  an empty cookie. It catches `ServiceUnavailableError` and `AuthUnavailableError` from `getCart()` and shows "We
  couldn't load your cart just now. Please try again in a moment." with a link back to `/cart`, inside the normal
  chrome.
- Each line shows `stockMessage(line)` under "price each" (`text-deal`, 13px, `font-medium`). A blocked line
  (`line.blocked`) shows its line total struck through in `text-subtle`; the summary totals come from the service and
  already leave it out.
- A line whose `product` is `null` (a guest cookie naming an unknown or draft product) shows "Item no longer available"
  as its name, with no link, no price, no stepper and no "Save for later": only its message and Remove. Without it the
  shopper couldn't clear a line that blocks checkout.
- When `canCheckout` is false and the cart has lines: "Some items can't be ordered right now. Update or remove them to
  check out." above the Checkout button. The button stays a link; the review page enforces the rule.
- The stepper is unchanged: + is disabled at 10, and stock isn't enforced on it.
- "Save for later" stays on every line. For a signed-out shopper it leads to sign-in and back to `/cart`.
- `?error=busy` (set by `updateCartLine` on an outage) shows "We couldn't update your cart just now. Please try again in
  a moment."

### Review page

`app/checkout/review/page.tsx`:

- The lines and totals come from `loadCheckoutStep("review")`, i.e. `GET /api/orders/cart`.
- The form posts a hidden `expectedTotalCents` with the value `cart.totalCents`.
- `<SubmitButton disabled={!cart.canCheckout} …>Place order · {formatPrice(cart.total)}</SubmitButton>`.
- When `canCheckout` is false: "Some items can't be ordered right now." with a link "Update your cart" to `/cart`, above
  the form.
- The delivery row keeps "Free · arrives by" today + 5 days, matching order-service's `estimated_delivery`.
- `OrderSummary` shows each line's stock message.
- The `?error=` notices in the table below replace `?error=too-large`, which is removed with its copy.

### `placeOrder`

order-service reads the cart itself; the action sends only what the cart doesn't know.

```ts
// zones/checkout/lib/actions.ts
export async function placeOrder(formData: FormData) {
  await requireUser("/checkout/review");
  const { address, payment, checkoutId } = await getCheckout();
  if (!address || !payment || !checkoutId) redirect("/checkout");
  const expectedTotalCents = readExpectedTotal(formData); // lib/checkout-form.ts: /^\d{1,9}$/ → number, else undefined
  if (expectedTotalCents === undefined) redirect("/checkout/review");

  let destination: string;
  try {
    const order = await submitOrder({ address, payment, expectedTotalCents }, checkoutId);
    await clearCheckout();
    destination = `/order/${order.id}`;
  } catch (error) {
    destination = placeOrderFailure(error);
  }
  redirect(destination); // outside try: redirect() works by throwing
}

export function placeOrderFailure(error: unknown): string {
  if (isServiceError(error, "out_of_stock")) return "/checkout/review?error=stock";
  if (isServiceError(error, "unavailable")) return "/checkout/review?error=unavailable";
  if (isServiceError(error, "price_changed")) return "/checkout/review?error=price";
  if (isServiceUnavailable(error)) return "/checkout/review?error=busy";
  if (isServiceError(error, "unauthorized")) return loginHref("/checkout/review");
  if (isServiceError(error)) return "/checkout"; // any other 4xx: /checkout resumes at the right step
  throw error;
}
```

There is no `clearCart()`: order-service removes exactly the ordered lines in the same transaction that moves the order
to `processing`. A double submit or a retry after `busy` reuses the same `checkoutId`, so it can't create a second
order.

### Error and stock messages

| `?error=` | Cause | Copy on the review page |
|---|---|---|
| `stock` | 409 `out_of_stock` | Some items sold out while you were checking out. Check the items marked below, then try again. |
| `unavailable` | 409 `unavailable` | An item in your order is no longer available. Remove it from your cart to continue. |
| `price` | 409 `price_changed` | Prices changed since you opened this page. Check the new total, then place your order again. |
| `busy` | Timeout, network error or 5xx, including 503 `busy` | We couldn't place your order just now. Please try again in a moment. |

The review page re-renders from a fresh `GET /api/orders/cart`, so the marked lines and the new total are already on the
page when the notice shows. An empty cart also answers 409 `unavailable` (`lines: []`, for example after another tab
placed the order); its redirect lands on the review page, whose step loader sends an empty cart to `/cart`.

#### Stock messages

| Line state (from `GET /api/orders/cart` or `POST /api/orders/cart/price`) | Message | Blocks checkout |
|---|---|---|
| `availability: "unavailable"`: unknown, draft or archived product, or a colour the product no longer has | No longer available | Yes |
| `availability: "out_of_stock"` (`available` is 0) | Out of stock | Yes |
| `availability: "low_stock"`, and the product's quantity over all its cart lines is above `available` | Only N left (N = `available`) | Yes |
| `availability: "low_stock"` otherwise (stock 1–5, quantity within it) | Only N left | No |
| `availability: "in_stock"` | none | No |

They show on `/cart` lines and in `OrderSummary` (shipping, payment and review). The rule is api.md's (cart line rules
5 and 6): a product's colours share one stock count. The service's `canCheckout` is what disables "Place order";
`CartItem.blocked` only styles a line.

### Checkout zone Server Actions

- **`updateCartLine`** (public): `readQty` and `readCartTarget` unchanged, then `setCartLineQty(target, qty)` and
  `refresh()`. `AuthUnavailableError` or `ServiceUnavailableError` → `redirect("/cart?error=busy")`.
- **`saveForLater`**: now starts with `requireUser("/cart")`; a signed-out shopper is sent to `/login?next=%2Fcart`.
  Then `saveToWishlist(productId)` first, so a full wishlist leaves the line in the cart, then
  `setCartLineQty(target, 0)`, then `refresh()`. `wishlist_full` → "Your wishlist is full"; 409 `unavailable` →
  "This product is no longer available." and the line stays; a malformed id or a 404 → state unchanged; an outage →
  "We couldn't save that just now. Please try again."
- **`saveShipping`**: unchanged apart from the address limits now living in web-kit.
- **`savePayment`**: mints `checkoutId` (above).
- **`placeOrder`**: above.

Tests: `lib/actions.test.ts` mocks the `server/*` stores and `next/cache`, and covers `placeOrderFailure` for every row,
`savePayment` minting and keeping the id, `saveForLater` order of writes and its sign-in redirect, and
`updateCartLine`'s busy redirect. `lib/checkout-form.test.ts` covers `readExpectedTotal`.

## Account

### Overview, orders and order detail

- **`/account`** (`app/account/page.tsx`): `Promise.all([listMyOrders({ pageSize: 1 }), getWishlistIds(),
  listReturnableItems()])`. The Orders tile shows `total`, "Most recent order" is `items[0]`, Saved items is the ids'
  length, and "Eligible to return" is the eligible list's `units` (units, as today).
- **`/account/orders`** (`app/account/orders/page.tsx`): `listMyOrders({ pageSize: 48 })`, newest first as the service
  sorts them. When `total > 48`, a line under the heading says "Showing your 48 most recent orders." There's no pager.
  `BuyAgainButton` posts `order.id` (the order number).
- **`/account/orders/[id]`** (`app/account/orders/[id]/page.tsx`): `getMyOrder(id)` in the page and in
  `generateMetadata` (which wraps it in `.catch(() => undefined)`); `cache()` makes it one call. `undefined` → 404,
  which is also what another shopper's order number gives. The progress map becomes `Record<OrderStatus, number>` with
  `cancelled: 0`; for a cancelled order the tracking section shows "Cancelled {date}"
  (`formatShortDate(order.cancelledAt)`) instead of the three steps. "Start a return" still shows only for delivered
  orders.

### Returns

`lib/account.ts` keeps `accountCrumb`, `RETURN_STEPS`, `REFUND_OPTIONS` (labels and the "3–5 days" and "Instant" notes,
values typed as web-kit's `RefundMethod`) and `RETURN_REASON_ERROR`. It drops `RETURN_REASONS`, `isReturnReason` and
`isRefundMethod` (now web-kit's), `returnableItems`, `returnableCount`, `shippedAddresses` and `addressKey`. The form
value changes to the order item id, because picking by product id chose the wrong line when an order had two colours of
one product:

```ts
/** "1002:6f1c…": an order number and one of its order item ids. */
export const returnValue = (orderNumber: string, orderItemId: string) => `${orderNumber}:${orderItemId}`;

export function parseReturnValue(value: string): { orderNumber: string; orderItemId: string } | undefined {
  const match = /^([1-9]\d{0,8}):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(value);
  return match ? { orderNumber: match[1], orderItemId: match[2] } : undefined;
}
```

- **`/account/returns`** (`app/account/returns/page.tsx`): `Promise.all([listMyReturns(), listReturnableItems()])`.
  - A new "Your returns" section, shown when there is at least one return, lists the 48 newest: item name (with
    "× qty" when qty is over 1), "Return R1001 · order 1002 · requested 21 Oct", the refund ("$267.84 · Original payment
    method", from `formatPrice(refund)` and `REFUND_METHODS`), and the status from `RETURN_STATUS_LABELS` in
    `returnStatusTone`.
  - "Eligible for return" lists the returnable items: name, "Order 1002 · delivered 20 Oct", and "Return this item" to
    `/account/returns/new?order=<orderNumber>&item=<orderItemId>`. "Start a return" shows when there is at least one.
  - `?started=R1001` is confirmed only when it matches one of the shopper's returns: "Return R1001 requested for order
    1002. We've emailed you a prepaid label — drop the parcel at any courier point within 14 days."
- **`/account/returns/new`** (`app/account/returns/new/page.tsx`): options come from `listReturnableItems()`, with
  `value = returnValue(orderNumber, item.id)`. `?order=` preselects that order's first returnable item and `?item=` (an
  order item id) a specific one; otherwise the first option. The reason select renders
  `<option value={slug}>{label}</option>` from `RETURN_REASONS`, so the form posts the slug. Error notices:

| `?error=` | Copy |
|---|---|
| `reason` | Choose a reason so we can route the return. (unchanged) |
| `already` | A return is already open for this item. |
| `not-eligible` | This item can't be returned. Items can be returned for 30 days after delivery. |
| `busy` | We couldn't submit your return just now. Please try again in a moment. |

- **`startReturn`** (`lib/actions.ts`): `requireUser("/account/returns/new")`; `parseReturnValue(item)` (failure → back
  to the form); reason must pass `isReturnReason` (else `?error=reason`) and refund `isRefundMethod` (else back to the
  form); then `requestReturn({ orderNumber, orderItemId, reason, refundMethod })`. Ownership, delivery status, the
  30-day window from `delivered_at`, one open return per item, the full line quantity and the refund amount are all
  order-service's. Success → `/account/returns?started=<return.number>`. `already_returned` → `?error=already`;
  `not_eligible` or `not_found` → `?error=not-eligible`; `ServiceUnavailableError` → `?error=busy`. Every redirect back
  keeps `order` and `item`, and is computed inside `try` but called after it.

### Wishlist

- **`/account/wishlist`** (`app/account/wishlist/page.tsx`): `getWishlist()`, i.e. `GET /api/orders/wishlist` for the
  ids, then `GET /api/catalog/products/batch` for the cards. `wishlist-items.tsx` imports `Product` from
  `commerce/product`. An archived product keeps its card with "No longer available" under it (13px, `text-subtle`) and
  its Remove button; ids the batch reports `missing` (unknown or draft) aren't shown.
- **`toggleWishlist`** (account): `requireUser("/account/wishlist")`; an id failing `isProductId` → `null`; saved (from
  `getWishlistIds()`) → `removeFromWishlist` → `{ saved: false }`; not saved → `saveToWishlist` → `{ saved: true }`, or
  `{ saved: false }` on `wishlist_full`; then `refresh()`. The result type gains `{ error: string }` for 409
  `unavailable` ("This product is no longer available.") and for an outage ("We couldn't update your wishlist just now.
  Please try again."), which `wishlist-items.tsx` shows as the toast text.

### Addresses

`/account/addresses` (`app/account/addresses/page.tsx`) lists `listAddresses()`: default first, then most recently used.
The checkout cookie's unfinished address is no longer listed. Each card shows a "Default" label on the default address
(replacing "Most recent"), and two buttons: "Set as default" (not on the default) and "Delete". The intro copy stays:
"Addresses you've shipped to. Add a new one during checkout." With none: "No saved addresses yet." Deleting the default
leaves no default until the shopper sets one or the next order saves a new address ([api.md](api.md)); the page then
shows no "Default" label.

New Server Actions in `lib/actions.ts` (names chosen not to clash with the web-kit store functions they call):

- `makeAddressDefault(formData)`: `requireUser("/account/addresses")`; `addressId` must be a UUID;
  `setDefaultAddress(id)`; 404 ignored; `refresh()`. Outage → `redirect("/account/addresses?error=busy")`.
- `removeAddress(formData)`: the same with `deleteAddress(id)`.
- `?error=busy` shows "We couldn't update your addresses just now. Please try again in a moment."

### Buy again, sign-out, profile, layout

- **`buyAgain`**: `requireUser("/account/orders")`; `getMyOrder(orderId)`; not found or not delivered → `null`. Then
  `addCartLines(order.items.map(({ productId, colour, qty }) => ({ productId, colour, qty })))` and `refresh()`. The
  toast, first match wins:
  - something added → "{shortName(last added line)} added to cart";
  - `reason: "line_max_qty"`, or nothing added and something capped → "You already have the maximum of 10 in your
    cart.";
  - `reason: "cart_full"`, or a line dropped with `reason: "cart_full"` → "Your cart is full";
  - otherwise (everything dropped as unavailable) → "These items are no longer available.";
  - an outage → "We couldn't add these to your cart just now. Please try again."

  The buy-again lines go through the additive `POST /api/orders/cart/items`, never the merge. A colour the product no
  longer has becomes its first colour on the server, as `buyAgain` does today.
- **`clearCheckoutProgress`** (account): unchanged; it now also removes `checkoutId`.
- **`/account/profile`**: unchanged (session only).
- **Account layout** (`app/account/layout.tsx`): `getShellData()` for the wishlist count; `AccountNav` gets
  `countsHidden={commerceUnavailable}` and then shows "Wishlist" without "· n".

Tests: `lib/account.test.ts` covers `returnValue`/`parseReturnValue` with UUIDs and rejects product-id values;
`startReturn`, `buyAgain` and the address actions get tests with the stores mocked.

## Storefront

### Catalog pages

All catalog reads use `catalogFetch` through `src/api/catalog.ts`. `CatalogView`'s `result` prop changes from
`ReturnType<typeof runCatalogQuery>` to `ProductPage`; `Pagination`, `SortSelect`, `ActiveFilters`, `FacetForm` and the
URL handling don't change.

- **`/products`** (`app/(shop)/products/page.tsx`): `Promise.all([listProducts(catalogQueryParams(query)),
  getDepartmentCounts()])`. The rail's department list is built per request from the static `departments` with
  `countOf(counts, slug)`.
- **`/category/[...slug]`** (`app/(shop)/category/[...slug]/page.tsx`): `resolveTaxonomy(slug)` first; unknown → 404
  with no call. Then `listProducts(catalogQueryParams(query, slug))` and `getDepartmentCounts()`. The Type facet lists
  every subcategory of the category from the taxonomy, with `count: result.facets.types[type.slug] ?? 0`.
  `generateMetadata` stays static.
- **`/search`** (`app/(shop)/search/page.tsx`): no `q` → the static landing, no call. With `q`:
  `Promise.all([listProducts(catalogQueryParams(query)), refineSearch(query.q)])`. "Refine within" lists the departments
  with a count above 0, in taxonomy order, linking to `/category/<dept>?q=`. With none, "Browse departments" uses
  `getDepartmentCounts()`.
- **Rail** (`components/catalog/rail.tsx`): `CategoryNav` takes a `counts: DepartmentCounts` prop and uses
  `countOf(counts, department, category[, subcategory])` instead of `productsUnder`. `DepartmentList` is unchanged (it
  already takes counts).

### Home

`app/(shop)/page.tsx` becomes async: `Promise.all([listProducts({ deals: true, pageSize: 4 }), listProducts({ sort:
"reviews", pageSize: 8 })])`. "Today's deals" renders the first result's items (id order, as `deals.slice(0, 4)` did);
"Popular right now" the second's (most reviews first, as the old sort did). The "Top rated" link
(`/products?sort=rating`) and `DepartmentTiles` don't change.

### Product page

`app/(shop)/products/[productId]/page.tsx`:

- `getProduct(productId)`; `undefined` (unknown id, draft, malformed id) → `notFound()`. `generateMetadata` calls the
  same function; Next deduplicates the identical fetch within the request.
- `<SetActiveDepartment slug={product.path[0]} />` so the header underlines the department.
- **Archived**: the name, brand, price and rating render as usual, and a "No longer available" notice replaces `BuyBox`
  (no Add to cart, no Save). Order links and wishlist links keep working.
- **Active, `stock === 0`**: `BuyBox` gets `soldOut`: the Add to cart button (and the mobile buy bar's) is disabled and
  reads "Out of stock"; Save still works.
- **Active, `1 <= stock <= 5`**: "Only N left" under the price row.
- Stock on this page can be up to 30 s old (`catalogFetch`); place-order is authoritative.
- Saved state: `product.status === "active" && (await getWishlistIds().catch(() => [])).includes(product.id)`. A guest
  makes no wishlist call; an outage shows "not saved" rather than failing the page.
- The delivery line changes from today + 7 to today + 5 days, matching the order's `estimated_delivery`.
- The Specifications tab's colour row still depends on `product.colours`, which the mapper never sets to `[]`.

### Storefront Server Actions

- **`addToCart`** (public):

  ```ts
  const productId = text(formData, "productId");
  const colour = text(formData, "colour") || undefined;
  const qty = clampQty(formData.get("qty"));
  let result: AddLinesResult;
  try {
    result = await addCartLines([{ productId, colour, qty }]);
  } catch (error) {
    if (isAuthUnavailable(error) || isServiceUnavailable(error)) return { status: "error", at, message: CART_BUSY };
    throw error;
  }
  if (result.reason === "unavailable" || result.dropped.some((line) => line.reason === "unavailable")) {
    return { status: "error", at, message: UNAVAILABLE };
  }
  if (result.reason === "line_max_qty") return { status: "error", at, message: AT_MAXIMUM };
  if (result.reason === "cart_full" || result.added.length === 0) return { status: "error", at, message: CART_FULL };
  refresh();
  return { status: "added", at, name: shortName(result.added[0]), qty };
  ```

  The copy: `UNAVAILABLE` "This product is no longer available.", `AT_MAXIMUM` "You already have the maximum of 10 in
  your cart.", `CART_FULL` "Your cart is full. Remove something to make room for this." (all unchanged), and the new
  `CART_BUSY` "We couldn't update your cart just now. Please try again in a moment." The action no longer picks a
  colour. For accounts order-service keeps a matching colour and turns a missing or unknown one into the product's first
  colour ([api.md](api.md), cart line rule 4); for guests `addCartLines` applies the same rule to the cookie.
- **`toggleWishlist`** (storefront): an id failing `isProductId` → `UNAVAILABLE`. `requireUser("/products/<id>")` as
  today (an auth outage keeps its current message). Then saved (from `getWishlistIds()`) → `removeFromWishlist` →
  `removed`; else `saveToWishlist` → `saved`; `refresh()` in both cases. `wishlist_full` → "Your wishlist is full.
  Remove something to make room for this."; 409 `unavailable` or a 404 → `UNAVAILABLE`; outage → "We couldn't update
  your wishlist just now. Please try again in a moment."
- **`trackOrder`** (public): `normaliseOrderNumber(text(formData, "order", 32))` and the trimmed email; either missing →
  `missing` with no call. `findTrackedOrder(orderNumber, email)`: `undefined` → `missing` (a wrong number and a wrong
  email look the same); found → `{ status: "found", id, label: statusLabel(order), placed: formatDate(order.placedAt),
  items: order.items }`, where items are the item names only (from the response's `items[].name`), without the old
  "× qty", as the plan specifies. `TrackState` gains `{ status: "limited" }`
  for 429 `rate_limited` ("Too many lookups. Please wait a few minutes and try again.") and `{ status: "error" }` for an
  outage ("We couldn't look that up just now. Please try again in a moment."). The form's placeholder becomes
  "e.g. 1002".

### Sign-in pages

`/login` keeps `sessionOrNull()` and `getCheckout()`; only `firstIncompleteStep`'s new rule changes the step hint.
`/register`, `/forgot-password` and `/reset-password` read no commerce data. Signing in needs no merge code: the next
request's proxy does it.

## Admin

Every new page calls `requireAdmin(<its path>)` and every new Server Action calls `requireAdmin` first, as today. The
admin's cookie goes to the services with `serviceFetch`, and each service checks `requireAdmin` again. Admin reads are
`no-store`, so an admin sees their own change at once; the storefront sees catalog edits within 30 s.

A new `components/service-unavailable.tsx`, modelled on `UsersUnavailable` (`bg-deal-soft text-deal` box plus
`RetryButton`), says "The catalog service isn't answering." or "The order service isn't answering." Each admin page that
reads a service renders it in place of its table when the read throws `ServiceUnavailableError`.

### Navigation

`components/admin-nav.tsx`: `ITEMS` becomes Overview, Products, Orders, Returns (`/admin/returns`), Customers. The
"Phase 1 · Read-only. Editing arrives with the catalog and order services." block is deleted.

### Products list

`app/admin/(dash)/products/page.tsx` and `lib/products.ts`:

- `adminListProducts()` (`GET /api/catalog/admin/products?pageSize=200`, every status) mapped by
  `toProductRow(product: AdminProduct)`. The table keeps filtering in the browser (`filterProductRows`, 72 products fit
  one page).
- `ProductRow` gains `status: ProductStatus` and `stock: number`; `price` and `compareAt` are dollars from the mapper.
  The status name joins the filter's search text, so typing "archived" finds archived products.
- Columns: ID, Name (with the category line), Brand, Department, Price, Compare at, Stock (`text-deal` at 5 or below),
  Status, Rating, Reviews, and an "Edit" link to `/admin/products/<id>` instead of "View".
- A "New product" button next to the heading links to `/admin/products/new`. The "Read-only until the catalog service
  ships (Phase 2)" notice is deleted.

### Product form: `/admin/products/new` and `/admin/products/[id]`

New files `app/admin/(dash)/products/new/page.tsx`, `app/admin/(dash)/products/[id]/page.tsx` and a shared client
component `app/admin/(dash)/products/product-form.tsx` (`useActionState`, values kept on error like the shipping form).
The edit page loads `adminGetProduct(id)`; `undefined` → 404.

| Field | Input | Rule (checked in the action, then again by the service) | Sent as |
|---|---|---|---|
| Name | text, required | 1–120 characters after trimming | `name` |
| Brand | text, required | 1–60 characters after trimming | `brand` |
| Category | select from `leafCategories()` | one of the taxonomy's leaves (a category with types, like Audio, isn't one) | `path`, e.g. `["electronics", "audio", "headphones"]` |
| Price | text, `inputMode="decimal"` | dollars with at most 2 decimals, 0.01–10,000.00 | `priceCents = toCents(price)` |
| Compare at | text, optional | empty, or above the price and at most 20,000.00 | `compareAtCents`, `null` when empty |
| Status | select: Draft, Active, Archived | new products default to Draft | `status` |
| Colours | rows of name + hex with Add and Remove, up to 12 | name 1–40 characters, unique ignoring case; hex `#rrggbb` | `colours`, in row order, hex lowercased |
| Rating, reviews | read-only text (edit page only) | never sent | — |
| Stock | read-only number plus the adjust form (edit page only) | changes only through the stock endpoint | — |

- **Create** (`createProduct`): `adminCreateProduct(input)`; a new product starts with stock 0. Success →
  `redirect("/admin/products/<id>?created=1")`, where the edit page says "Product created. Add stock below."
- **Edit** (`updateProduct`): `adminUpdateProduct(id, input)` with every editable field (PATCH accepts any subset;
  never stock, rating or reviews); success → `refresh()` and a "Saved" notice.
- **Errors**: 400 `validation_failed` → the issue's message next to its field; 422 `constraint_violation` → the
  service's message above the form; `not_found` → "This product no longer exists."; an outage → "The catalog service
  isn't answering. Try again in a moment."
- **Stock** (`adjustStock`), on the edit page beside the current stock: an "Adjust by" integer input (−10,000 to
  10,000, not 0) and an optional note (at most 200 characters) → `adminAdjustStock(id, delta, note)` → "Stock is now
  N." A 409 `out_of_stock` (the change would take stock below zero; its `stock` detail is the current value) → "That
  would take stock below zero. Current stock: N." Concurrent reservations can't be overwritten because the edit is a
  delta. The call isn't idempotent, so the form never retries it.
- **What status and colour changes do** (order-service and catalog-service enforce these; the form only explains them in
  a hint line):
  - Lists and search show active products only.
  - An archived product's page still opens and says "No longer available"; order and wishlist links keep working.
    Drafts return 404 on the storefront.
  - Cart lines on archived products, or with a colour that was removed, are flagged `unavailable` and block checkout.
  - There's no description or specifications field; the product page builds its tabs from brand, category, colours and
    id.

### Orders

- **List** (`app/admin/(dash)/orders/page.tsx`): `adminListOrders({ status, q })` from the URL's `?status=` and `?q=`,
  with a GET filter form above the table: a status select (All statuses, Processing, In transit, Delivered, Cancelled)
  and a search box (order number or email). Like `catalogQueryParams`, the page never turns a hand-edited URL into a
  400: `status` is passed only when it is one of the four `ORDER_STATUSES`, and `q` is trimmed, cut to 100 characters
  and left out when empty. Columns stay Order, Customer, Placed, Status, Items, Total; the order number
  links to `/admin/orders/<orderNumber>`. Item names come from the snapshot (`shortName(item)`), with no catalog call.
  When `total` is over 200, a line above the table says "Showing the newest 200 orders." The "Demo data — real orders
  arrive with the order service." notice is deleted.
- **Detail** (new `app/admin/(dash)/orders/[orderNumber]/page.tsx`): `normaliseOrderNumber`, then `adminGetOrder`;
  `undefined` → 404. The page shows "Order 1002" with the status label and tone, the customer email, `OrderItems` and
  `OrderFacts` from web-kit, a history list of `events` (status, actor, time, note), and the order's returns with their
  status labels.
  - Actions come from the response's `allowedTransitions` only, labelled by `ORDER_TRANSITION_LABELS`: processing
    offers "Mark shipped" and "Cancel order"; in transit offers "Mark delivered"; delivered and cancelled offer nothing.
  - A cancelled order with `stockReleasePending: true` shows "Releasing stock: order-service retries this
    automatically." The cancel itself has succeeded.
  - Forward moves are one form with an optional note (at most 500 characters) and a submit button per allowed status.
  - "Cancel order" is its own form with a required checkbox "Cancel this order and put its items back in stock"; the
    action checks `confirm=on` too. Cancelling releases the stock in catalog-service.
  - `setOrderStatus(formData)`: `adminSetOrderStatus(orderNumber, status, note)`, then `refresh()` and "Order updated".
    409 `invalid_transition` → "This order's status has changed. Reload the page to see it."

### Returns

New `app/admin/(dash)/returns/page.tsx`: `adminListReturns({ status })` from `?status=` (All, Requested, Approved,
Received, Refunded, Rejected; default All). A `status` that isn't a `ReturnStatus` is treated as All, so it never
reaches the API.

- Columns: Return (`R1001`), Order (links to `/admin/orders/<n>`), Customer, Item (name × qty), Reason
  (`RETURN_REASONS`), Refund (amount · `REFUND_METHODS`), Requested, Status (label and tone), Actions.
- Actions are buttons from each row's `allowedTransitions` with `RETURN_TRANSITION_LABELS`: requested → Approve,
  Reject; approved → Mark received; received → Mark refunded.
- `setReturnStatus(formData)`: `adminSetReturnStatus(id, status)`, then `refresh()`. 409 `invalid_transition` → "This
  return's status has changed. Reload the page to see it."
- A hint under the table: "Returned items aren't restocked automatically. Adjust stock on the product page if an item
  can be resold." Refunds are simulated, like payments.

### Overview

`app/admin/(dash)/page.tsx` reads `getCatalogStats()`, `getOrderStats()` and `listUsers()` in parallel; each failure
only blanks its own tiles ("—" with the hint "Unavailable"), as Customers already does.

| Tile | Value | Hint | Links to |
|---|---|---|---|
| Products | `products.active` | "N low on stock" (`lowStock.length`: active, stock 5 or below) | `/admin/products` |
| Departments | `departments.length` (static) | "N featured on the home page" (unchanged) | `/admin/products` |
| Orders | `orders.total` (every visible status) | "N to ship" (`orders.processing`) | `/admin/orders` |
| Returns | `returns.requested` | "awaiting review" | `/admin/returns?status=requested` |
| Customers | unchanged (`listUsers`) | unchanged | `/admin/customers` |

Below the tiles, a "Low stock" list shows the first five of `lowStock` (name, stock, link to the edit page), or "Nothing
is low on stock." Then "Recent sign-ups", unchanged. The heading's text becomes "The shop at a glance.";
"Everything here is read-only in Phase 1." and the Demo pill are deleted.

### Unchanged

`/admin/customers`, `/admin/login`, the dash layout and `clearCheckoutProgress` don't change. The Phase 1 limitation
about `admin/list-users` refreshing the session ([architecture.md](../architecture.md)) is outside this work.

## Environment and contracts

### Zone env

Every zone needs both URLs: `ORDER_INTERNAL_URL` because the proxy merge runs in all four, and `CATALOG_INTERNAL_URL`
for catalog reads (the account zone's wishlist and buy-again don't need it today, but one rule for all zones keeps
render-env and the schemas simple).

| Var | Local | Production |
|---|---|---|
| `CATALOG_INTERNAL_URL` | `http://localhost:4001` | `http://catalog-service:4000` |
| `ORDER_INTERNAL_URL` | `http://localhost:4002` | `http://order-service:4000` |

| Zone | Change |
|---|---|
| storefront | `lib/env.ts`: add both to `DEV_DEFAULTS` and to the schema as `httpUrl(...)`. Production validates the raw env, so both become required there |
| checkout | `lib/env.ts` and `instrumentation.ts`: today every URL falls back to a local default even in production and only logs a warning. Switch to the account/admin pattern: in production `PUBLIC_URL`, `AUTH_INTERNAL_URL`, `CATALOG_INTERNAL_URL` and `ORDER_INTERNAL_URL` are required; `defaultedKeys` and the warning go |
| account, admin | `lib/env.ts`: add both to the schema, to the `superRefine` list of keys required in production, to `Env`, and to the local defaults |
| all four | `.env.example` (and developers' `.env.local`): the two lines below |
| all four | env tests (`test/env.test.ts` in storefront, `lib/env.test.ts` elsewhere): production without either URL fails; local defaults fill gaps outside production |

```sh
# Where server code reaches catalog-service directly (catalog pages, admin catalog calls). In production:
# http://catalog-service:4000.
CATALOG_INTERNAL_URL=http://localhost:4001

# Where server code reaches order-service directly (cart, wishlist, orders, returns, the proxy's cart merge). In
# production: http://order-service:4000.
ORDER_INTERNAL_URL=http://localhost:4002
```

In production `deploy/bin/render-env.sh` writes both values into each zone's env file ([deployment.md](deployment.md)).
[env-matrix.md](../env-matrix.md) gets the same two rows.

### Contract updates

[contracts.md](../contracts.md) lives in nextshop-infra. Its rule is that code and contract change together. The §4 and
§5 edits land in an infra PR alongside the web-kit 0.2.0 release (B4). The §3 edits ride with B1b's infra PR, which
writes the same variables into render-env, or with the B4 PR if B1b hasn't merged yet
([execution-plan.md](execution-plan.md#b4-web-kit-020)):

- **§3 Environment variables.** The zones table gains the two rows above. The catalog-service / order-service list gains
  `INTERNAL_API_TOKEN` (both; at least 32 characters; required in production), `CATALOG_INTERNAL_URL` (order-service;
  `http://localhost:4001` locally, `http://catalog-service:4000` in production) and `DEMO_ORDERS_ENABLED`
  (order-service; `true` only in dev and CI).
- **§4 web-kit public API.** A new `api/*` row (`client`, `catalog`, `orders`). `commerce/*` lists
  `product`, `taxonomy`, `catalog-query`, `format`, `cart`, `checkout`, `orders`, `returns` (no `catalog`, no
  `wishlist`, no `SEED_ORDERS`). `server/*` lists `cookie-store`, `cart`, `checkout`, `orders`, `returns`, `addresses`,
  `wishlist`, `shell`. `proxy` adds the guest-cart merge.
- **§5 Cookie contracts.** The heading drops "(demo state until Phase 2)":

| Cookie | Shape | Cap |
|---|---|---|
| `cart` | `[{ productId, qty (1–10), colour? }]`, guests only; once the shopper is signed in, the proxy merges it into their account cart and deletes it | 50 lines |
| `checkout` | `{ address?: {name,line1,city,postcode,phone}, payment?: {method: card\|upi\|netbanking, last4?}, checkoutId?: UUID }` | address fields 80/120/60/12/24 characters |
| `wishlist` | Retired in web-kit 0.2.0: ignored, expires | — |
| `orders` | Retired in web-kit 0.2.0: ignored, expires | — |
| `nextshop-theme` | unchanged | — |

[screens.md](../screens.md) changes in the same PR: its "Not in the design" table gains `/admin/products/new`,
`/admin/products/[id]`, `/admin/orders/[orderNumber]` and `/admin/returns`, and the admin products and orders rows stop
saying "mock catalog" and "seed orders".

### e2e helper

`e2e/tests/helpers.ts` `seedCheckoutCookies` adds `checkoutId: randomUUID()` (from `node:crypto`) to the checkout
cookie, so the review step renders instead of bouncing to payment. Its cart cookie still works: the suite signs in
first, so the first page request's proxy merges product 1 into the account cart. The screenshot suite's `/order/1001`
and `/account/orders/1001` shots switch to the order numbers that `POST /api/orders/demo-orders` returns (B6).

## Phase 1 cookie migration

Nothing needs a migration script.

| Cookie | From web-kit 0.2.0 |
|---|---|
| `cart` | A guest's cart, as before (shape-checked, priced by `POST /api/orders/cart/price`). A signed-in shopper's Phase 1 cookie is merged into their account cart by the proxy on their next request, then deleted |
| `checkout` | Still read and written. A Phase 1 cookie has no `checkoutId`, so `/checkout` resumes at the payment step once, where `savePayment` adds one |
| `wishlist` | Ignored by every zone and not migrated: saving needs an account, and Phase 1 lists were per-browser demo data. It expires 30 days after its last write |
| `orders` | Ignored. Phase 1 orders and the two seed orders aren't migrated; demo history comes from `POST /api/orders/demo-orders` in dev and CI, and from real orders moved along by admin status actions in production. It expires 30 days after its last write |
| `nextshop-theme` | Unchanged |

The ignored cookies still ride along in the `Cookie` header that zones forward to the services until they expire. That
is harmless: the services only pass the header on to auth-service to resolve the session.

## Coverage table

Every Phase 1 data operation and its replacement. "web-kit" functions are in `packages/web-kit/src`; endpoints are
order-service (`/api/orders`) or catalog-service (`/api/catalog`), described in [api.md](api.md). "Public" means no
sign-in needed.

- Each row names the web-kit function the zone calls and the endpoint behind it. "No service call" marks a row that
  stays on the `checkout` cookie, the static taxonomy or auth-service.
- File paths start at the workspace root. A Server Action's row also names the component whose form calls it, because
  that is where its new states render.
- Together the tables list every file in the four zones and web-kit that reads catalog, cart, wishlist, checkout, order
  or session data today, the new data operations, and every remaining import that stops compiling when
  `commerce/catalog.ts`, `commerce/wishlist.ts` and the seed-order code leave web-kit. B5 is accepted only when every
  row is done ([execution-plan.md](execution-plan.md#b5-zones)).

### Server Actions (13)

| Operation | File | Today | After | Auth | Notes |
|---|---|---|---|---|---|
| storefront `addToCart` | `zones/storefront/lib/actions.ts`; form in `app/(shop)/products/[productId]/buy-box.tsx` | `getProduct` (mock catalog), `getCartLines` / `writeCartLines` (`cart` cookie) | `server/cart` `addCartLines([line])`: signed in → `api/orders` `addCartItems` → `POST /api/orders/cart/items`; guest → `api/catalog` `getProduct` (`GET /api/catalog/products/:id`) and the `cart` cookie | Public; `getSession()` picks the store | `line_max_qty`, `cart_full` and `unavailable` keep today's copy; auth or service outage → `CART_BUSY`, never the cookie; `refresh()` |
| storefront `toggleWishlist` | `zones/storefront/lib/actions.ts`; form in `buy-box.tsx` | `getProduct`, `getWishlistIds` / `writeWishlistIds` (`wishlist` cookie) | `server/wishlist` `getWishlistIds()` (`GET /api/orders/wishlist`), then `saveToWishlist` (`PUT /api/orders/wishlist/:productId`) or `removeFromWishlist` (`DELETE /api/orders/wishlist/:productId`) | `requireUser("/products/<id>")` | `wishlist_full` → full copy; 409 `unavailable` or 404 → unavailable copy; `refresh()` |
| storefront `trackOrder` | `zones/storefront/lib/actions.ts`; form in `app/(shop)/track/track-form.tsx` | `findOrderForGuest` (`orders` cookie plus `SEED_ORDERS`) | `server/orders` `findTrackedOrder(orderNumber, email)` → `api/orders` `postTrack` → `POST /api/orders/track` | Public | Same 404 for a wrong number or email; 429 → `limited`; outage → `error`; item names only. `track-form.tsx` renders the two new states and the placeholder "e.g. 1002" |
| checkout `updateCartLine` | `zones/checkout/lib/actions.ts`; form in `app/cart/page.tsx` | `getCartLines` / `writeCartLines` | `server/cart` `setCartLineQty(line, qty)`: signed in → `api/orders` `setCartItemQty` → `PUT /api/orders/cart/items` (qty 0 deletes); guest → `cart` cookie | Public | Outage → `/cart?error=busy`; `refresh()` |
| checkout `saveForLater` | `zones/checkout/lib/actions.ts`; button in `components/cart/save-for-later.tsx` | `getProduct`, `wishlist` cookie, then `cart` cookie | `server/wishlist` `saveToWishlist(productId)` (`PUT /api/orders/wishlist/:productId`), then `server/cart` `setCartLineQty(line, 0)` (`PUT /api/orders/cart/items`) | **Now** `requireUser("/cart")` | Wishlist first so a full wishlist keeps the line; `refresh()` |
| checkout `saveShipping` | `zones/checkout/lib/actions.ts`; form in `app/checkout/shipping/shipping-form.tsx` | `getCheckout` / `writeCheckout` (`checkout` cookie) | `server/checkout` `getCheckout` / `writeCheckout`, unchanged; no service call; keeps `checkoutId` | `requireUser("/checkout/shipping")` | Address limits from web-kit's `ADDRESS_MAX_LENGTHS` |
| checkout `savePayment` | `zones/checkout/lib/actions.ts`; form in `app/checkout/payment/payment-form.tsx` | `getCheckout` / `writeCheckout` | `server/checkout` `getCheckout` / `writeCheckout`; no service call; sets `checkoutId = crypto.randomUUID()` when missing | `requireUser("/checkout/payment")` | The only place `checkoutId` is created |
| checkout `placeOrder` | `zones/checkout/lib/actions.ts`; form in `app/checkout/review/page.tsx` | `getCart`, `getCheckout`, `nextPlacedOrderId`, `savePlacedOrder` (`orders` cookie), `clearCart`, `clearCheckout` | `server/orders` `submitOrder({ address, payment, expectedTotalCents }, checkoutId)` → `api/orders` `createOrder` → `POST /api/orders` with `Idempotency-Key: <checkoutId>`; then `clearCheckout()`; redirect `/order/<orderNumber>` | `requireUser("/checkout/review")` | Now takes `formData` (hidden `expectedTotalCents`); `?error=stock\|unavailable\|price\|busy`; `?error=too-large` removed; no `clearCart` |
| account `startReturn` | `zones/account/lib/actions.ts`; form in `app/account/returns/new/page.tsx` | `getOrderFor` and an item lookup by product id; nothing stored | `server/returns` `requestReturn({ orderNumber, orderItemId, reason, refundMethod })` → `api/orders` `createReturn` → `POST /api/orders/returns` | `requireUser("/account/returns/new")` | Form value `<orderNumber>:<orderItemId>`, reason slug; `?error=already\|not-eligible\|busy`; success → `/account/returns?started=R<n>` |
| account `toggleWishlist` | `zones/account/lib/actions.ts`; called by `app/account/wishlist/wishlist-items.tsx` | `getProduct`, `wishlist` cookie | `server/wishlist` `getWishlistIds()` (`GET /api/orders/wishlist`), then `removeFromWishlist` (`DELETE /api/orders/wishlist/:productId`) or `saveToWishlist` (`PUT /api/orders/wishlist/:productId`) | `requireUser("/account/wishlist")` | Returns `{ saved }`, or `{ error }` for 409 `unavailable` or an outage, which `wishlist-items.tsx` shows as the toast; `refresh()` |
| account `clearCheckoutProgress` | `zones/account/lib/actions.ts`; called by `components/sign-out-button.tsx` | `clearCheckout` | `server/checkout` `clearCheckout()`, unchanged; no service call; also drops `checkoutId` | `requireUser("/account")` | — |
| account `buyAgain` | `zones/account/lib/actions.ts`; form in `components/buy-again-button.tsx` | `getOrderFor`, `getProduct`, `cart` cookie | `server/orders` `getMyOrder(orderNumber)` (`GET /api/orders/:orderNumber`), then `server/cart` `addCartLines(items)` (one `POST /api/orders/cart/items` with every line) | `requireUser("/account/orders")` | Delivered orders only; toast from `added` / `capped` / `dropped`; additive, never the merge; `refresh()` |
| admin `clearCheckoutProgress` | `zones/admin/lib/actions.ts`; called by `components/sign-out-button.tsx` | `clearCheckout` | `server/checkout` `clearCheckout()`, unchanged; no service call | None, by design (the file's comment says why) | — |

### Pages, layouts and loaders

| Operation | File | Today | After | Auth | Notes |
|---|---|---|---|---|---|
| storefront `(shop)` layout | `zones/storefront/app/(shop)/layout.tsx` | `StorefrontShell` → `getShellData()` | Same ([shell rows](#shell-proxy-and-client-components)) | — | Wraps `/`, the catalog pages, the product page, `/track`, the `[...missing]` 404 and `not-found.tsx`; those last two read nothing |
| storefront `/` | `zones/storefront/app/(shop)/page.tsx` | `deals.slice(0, 4)` and top 8 by reviews from `commerce/catalog` | `api/catalog` `listProducts({ deals: true, pageSize: 4 })` and `listProducts({ sort: "reviews", pageSize: 8 })` → `GET /api/catalog/products?deals=1&pageSize=4` and `?sort=reviews&pageSize=8` | Public | The page becomes `async`; `DepartmentTiles` static |
| storefront `/products` | `zones/storefront/app/(shop)/products/page.tsx` | `runCatalogQuery(products)`, `productsUnder` counts | `api/catalog` `listProducts(catalogQueryParams(query))` (`GET /api/catalog/products`) and `getDepartmentCounts()` (`GET /api/catalog/departments`) | Public | URL `min`/`max` dollars → cents; the department list is built per request instead of at module load |
| storefront `/category/[...slug]` | `zones/storefront/app/(shop)/category/[...slug]/page.tsx` | `resolveTaxonomy`, `runCatalogQuery(productsUnder(slug))`, Type counts from `result.base` | `resolveTaxonomy` (static), `api/catalog` `listProducts(catalogQueryParams(query, slug))` (`GET /api/catalog/products?path=…`) with `facets.types`, `getDepartmentCounts()` (`GET /api/catalog/departments`) for `CategoryNav` | Public | Unknown slug → 404 with no call; zero type counts filled from the taxonomy; `generateMetadata` stays static |
| storefront `/search` | `zones/storefront/app/(shop)/search/page.tsx` | `runCatalogQuery(products)`, `searchCatalog(q)` refine counts, `productsUnder` counts | With `q`: `api/catalog` `listProducts(catalogQueryParams(query))` (`GET /api/catalog/products?q=…`) and `refineSearch(q)` (`GET /api/catalog/search/refine`); no refine matches → `getDepartmentCounts()` (`GET /api/catalog/departments`); no `q`: static landing, no call | Public | — |
| storefront `/products/[productId]` | `zones/storefront/app/(shop)/products/[productId]/page.tsx` (and `buy-box.tsx`) | `getProduct`, `productTaxonomy`, `getWishlistIds` (cookie) | `api/catalog` `getProduct(id)` (`GET /api/catalog/products/:id`), `server/wishlist` `getWishlistIds()` (`GET /api/orders/wishlist`, signed in only; failure → not saved); `discountPercent`, `productTaxonomy`, `shortName` from `commerce/product` | Public | Archived → "No longer available"; stock 0 → "Out of stock"; 1–5 → "Only N left"; delivery today + 5; `SetActiveDepartment`; `generateMetadata` shares the fetch |
| storefront `/track` | `zones/storefront/app/(shop)/track/page.tsx` | No read (form only) | No read | Public | The lookup is `trackOrder` above |
| storefront `/login` | `zones/storefront/app/(auth)/login/page.tsx` | `sessionOrNull()`, `getCheckout()` → `checkoutStepFor` | Unchanged: `sessionOrNull()` (auth-service) and `server/checkout` `getCheckout()`; no service call | Public | A cookie without `checkoutId` resumes at step 2 |
| storefront `/register`, `/forgot-password`, `/reset-password`, `(auth)` layout | `zones/storefront/app/(auth)/register/page.tsx`, `forgot-password/page.tsx`, `reset-password/page.tsx`, `layout.tsx` | `/register`: `sessionOrNull()`; the others read nothing | Unchanged; no service call | Public | No merge code at sign-in: the next request's proxy merges the guest cart |
| storefront rail counts | `zones/storefront/components/catalog/rail.tsx` | `productsUnder` counts in `CategoryNav` | `counts: DepartmentCounts` prop from `getDepartmentCounts()` (`GET /api/catalog/departments`), read with `countOf` | — | `DepartmentList` unchanged |
| checkout `/cart` | `zones/checkout/app/cart/page.tsx` | `getCart()` (cookie priced by the mock catalog), `getShellData()` | `server/cart` `getCart()`: signed in → `api/orders` `fetchCart` → `GET /api/orders/cart`; guest → `priceCart` → `POST /api/orders/cart/price` (no call for an empty cookie); `getShellData()` | Public | Stock messages; `canCheckout` notice; outage notice; `?error=busy`; a line with `product: null` reads "Item no longer available" |
| checkout `/checkout` | `zones/checkout/app/checkout/page.tsx` | `getCart()`, `getCheckout()` | `server/cart` `getCart()` (`GET /api/orders/cart`), `server/checkout` `getCheckout()` | `requireUser("/checkout")` | Missing `checkoutId` → payment step |
| checkout step loader | `zones/checkout/app/checkout/load-step.ts` | `getCart()`, `getCheckout()` | `server/cart` `getCart()` (`GET /api/orders/cart`), `server/checkout` `getCheckout()` | `requireUser(path)` | Empty cart → `/cart` |
| checkout steps layout | `zones/checkout/app/checkout/layout.tsx` | No read: `CheckoutHeader`, `SiteFooter`, `SessionKeepAlive`; no `StorefrontShell` | Unchanged; no service call | — | No shell, so `getShellData` never runs on the steps; the proxy merge still runs before them |
| checkout `/checkout/shipping` | `zones/checkout/app/checkout/shipping/page.tsx` | Loader, `getOrdersFor(email)[0].shipTo` | Loader, `server/addresses` `listAddresses()` (`GET /api/orders/addresses`) | `requireUser("/checkout/shipping")` | Prefill: cookie → default → most recent → `{ name }`; `OrderSummary` shows stock messages |
| checkout `/checkout/payment` | `zones/checkout/app/checkout/payment/page.tsx` | Loader | Loader (`GET /api/orders/cart`) | `requireUser("/checkout/payment")` | `OrderSummary` shows stock messages |
| checkout `/checkout/review` | `zones/checkout/app/checkout/review/page.tsx` | Loader, `?error=too-large` | Loader (`GET /api/orders/cart`), hidden `expectedTotalCents`, "Place order" disabled when `!canCheckout` | `requireUser("/checkout/review")` | `?error=stock\|unavailable\|price\|busy` |
| checkout `/order/[orderId]` | `zones/checkout/app/order/[orderId]/page.tsx` | `getOrderFor(id, email)`, `getProduct(first item)` | `server/orders` `getMyOrder(orderNumber)` (`GET /api/orders/:orderNumber`), `api/catalog` `getProduct(first item)` (`GET /api/catalog/products/:id`) for "Continue shopping" | `requireUser("/order/<id>")` | Another shopper's number → 404; catalog failure → link to `/products`; `generateMetadata` reads nothing |
| checkout cart and order layouts | `zones/checkout/app/cart/layout.tsx`, `zones/checkout/app/order/layout.tsx` | `StorefrontShell` → `getShellData()` | Same ([shell rows](#shell-proxy-and-client-components)) | — | `app/order/not-found.tsx` renders inside the order layout and reads nothing |
| account layout | `zones/account/app/account/layout.tsx` | `getShellData()` (wishlist count), `StorefrontShell` | Same; `AccountNav` gets `countsHidden={commerceUnavailable}` | — | Also wraps `[...missing]` (`requireUser` only) and `not-found.tsx`, which read nothing |
| account `/account` | `zones/account/app/account/page.tsx` | `getOrdersFor`, `getWishlistIds`, `returnableCount` | `server/orders` `listMyOrders({ pageSize: 1 })` (`GET /api/orders?pageSize=1`), `server/wishlist` `getWishlistIds()` (`GET /api/orders/wishlist`), `server/returns` `listReturnableItems()` (`GET /api/orders/returns/eligible`) | `requireUser("/account")` | Orders tile = `total`; most recent = `items[0]`; eligible = the list's `units` |
| account `/account/orders` | `zones/account/app/account/orders/page.tsx` | `getOrdersFor` (placed plus seed) | `server/orders` `listMyOrders({ pageSize: 48 })` (`GET /api/orders?pageSize=48`) | `requireUser("/account/orders")` | "Showing your 48 most recent orders." when `total > 48` |
| account `/account/orders/[id]` | `zones/account/app/account/orders/[id]/page.tsx` | `getOrderFor` (page and `generateMetadata`) | `server/orders` `getMyOrder(id)` (`GET /api/orders/:orderNumber`, one call via `cache()`) | `requireUser("/account/orders/<id>")` | Cancelled: no progress steps |
| account `/account/returns` | `zones/account/app/account/returns/page.tsx` | `getOrdersFor` → `returnableItems` | `server/returns` `listMyReturns()` (`GET /api/orders/returns?pageSize=48`) and `listReturnableItems()` (`GET /api/orders/returns/eligible`) | `requireUser("/account/returns")` | Status labels; `?started=R<n>` matched against the shopper's returns |
| account `/account/returns/new` | `zones/account/app/account/returns/new/page.tsx` | `returnableItems(getOrdersFor)` | `server/returns` `listReturnableItems()` (`GET /api/orders/returns/eligible`) | `requireUser("/account/returns/new")`, keeping `?order` and `?item` in `next` | `?item=` is an order item id; reason slugs |
| account `/account/wishlist` | `zones/account/app/account/wishlist/page.tsx` | `getWishlist()` (cookie plus mock catalog) | `server/wishlist` `getWishlist()`: `GET /api/orders/wishlist` (ids), then `api/catalog` `getProductsByIds` (`GET /api/catalog/products/batch`) | `requireUser("/account/wishlist")` | Archived cards say "No longer available"; missing ids hidden |
| account `/account/addresses` | `zones/account/app/account/addresses/page.tsx` | `getOrdersFor` and `getCheckout` → `shippedAddresses` | `server/addresses` `listAddresses()` (`GET /api/orders/addresses`); new `makeAddressDefault` (`PATCH /api/orders/addresses/:id`) and `removeAddress` (`DELETE /api/orders/addresses/:id`) | `requireUser("/account/addresses")` | Cookie address no longer listed |
| account `/account/profile` | `zones/account/app/account/profile/page.tsx` | Session only | Unchanged; no service call | `requireUser("/account/profile")` | — |
| admin dash layout | `zones/admin/app/admin/(dash)/layout.tsx` | `readSession()` | Unchanged; no service call | — | Nav gains Returns; also wraps `[...missing]` (`requireAdmin` only), `not-found.tsx` and `error.tsx`, which read nothing |
| admin `/admin` | `zones/admin/app/admin/(dash)/page.tsx` | `products.length`, `departments`, `featuredDepartments`, `SEED_ORDERS.length`, `listUsers()` | `api/catalog` `getCatalogStats()` (`GET /api/catalog/admin/stats`), `api/orders` `getOrderStats()` (`GET /api/orders/admin/stats`), static `departments` and `featuredDepartments`, `listUsers()` | `requireAdmin("/admin")` | Each failure blanks its tiles; low-stock list |
| admin `/admin/products` | `zones/admin/app/admin/(dash)/products/page.tsx`, `products/products-table.tsx`, `zones/admin/lib/products.ts`, `lib/product-filter.ts` | `productRows()` from the mock catalog | `api/catalog` `adminListProducts()` (`GET /api/catalog/admin/products?pageSize=200`), rows from `toProductRow(product: AdminProduct)` | `requireAdmin("/admin/products")` | Client filter kept; `ProductRow` gains `status` and `stock`; Stock and Status columns; Edit links |
| admin `/admin/orders` | `zones/admin/app/admin/(dash)/orders/page.tsx` | `SEED_ORDERS` sorted with `newestFirst`, `getProduct` for names | `api/orders` `adminListOrders({ status, q })` (`GET /api/orders/admin/orders?pageSize=200`, newest first) | `requireAdmin("/admin/orders")` | Names from snapshots; detail links; URL filters checked before the call |
| admin `/admin/customers` | `zones/admin/app/admin/(dash)/customers/page.tsx` | `listUsers()` (auth-service) | Unchanged; no service call | `requireAdmin("/admin/customers")` | — |
| admin `/admin/login` | `zones/admin/app/admin/login/page.tsx` | `readSession()` | Unchanged; no service call | Public | — |

### Shell, proxy and client components

| Operation | File | Today | After | Auth | Notes |
|---|---|---|---|---|---|
| `getShellData` | `packages/web-kit/src/server/shell.ts` | `getSession()`, `getCart()` (cookie), `getWishlistIds()` (cookie) | `getSession()`, `server/cart` `getCart()` (`GET /api/orders/cart` or `POST /api/orders/cart/price`), `server/wishlist` `getWishlistIds()` (`GET /api/orders/wishlist`, ids only, signed in only) | — | `commerceUnavailable` on outages; 401 → guest counts |
| `StorefrontShell` | `packages/web-kit/src/ui/storefront-shell.tsx` | `getShellData()` | `getShellData()`, `ActiveDepartmentProvider`, `countsHidden` | — | Used by the storefront `(shop)` layout, the checkout cart and order layouts and the account layout |
| `SiteHeader`, `TabBar` (client) | `packages/web-kit/src/ui/site-header.tsx`, `ui/tab-bar.tsx` | Counts as props from the shell; static `featuredDepartments` | New `countsHidden` prop; taxonomy unchanged | — | No API call |
| `DepartmentsMenu` (client) | `packages/web-kit/src/ui/departments-menu.tsx` | Static `departments` | Unchanged: static taxonomy | — | No API call |
| `DepartmentNavLink` (client) | `packages/web-kit/src/ui/department-nav-link.tsx` | `departmentOfPath` (puts the 72 products in the client bundle) | `departmentOfCategoryPath(pathname)` and `useActiveDepartment()`, set by the product page's `SetActiveDepartment` | — | PDP underline after hydration |
| Guest-cart merge (new) | `packages/web-kit/src/proxy.ts` (`createZoneProxy`), used by each zone's `proxy.ts` | Health, owner and protected-path checks; no data | The same checks, then, with a session cookie and a `cart` cookie, `POST /api/orders/cart/merge` through `serviceFetchWith` (2 s) | Session cookie present | 2xx strips and deletes `cart`; anything else keeps it ([section](#guest-cart-merge-in-the-zone-proxy)) |

`DepartmentTiles` and the header's featured-department row use the static taxonomy and don't change.

### Imports that stop compiling

The rows above already cover most imports of symbols that web-kit 0.2.0 removes. These files have no data operation of
their own, but they fail to compile, or their tests fail, until they change:

| File | Import today | Change |
|---|---|---|
| `zones/storefront/app/(shop)/products/[productId]/buy-box.tsx` (client) | `type Colour` from `commerce/catalog` | From `commerce/product`; the new `soldOut` prop ([Product page](#product-page)) |
| `zones/storefront/components/catalog/catalog-view.tsx` | `runCatalogQuery` from `commerce/catalog-query`, as the type of `result` | `result: ProductPage` from `api/catalog` |
| `zones/checkout/app/cart/page.tsx` | `shortName` from `commerce/catalog` | From `commerce/product` (plus the `/cart` row above) |
| `zones/account/app/account/wishlist/wishlist-items.tsx` (client) | `type Product` from `commerce/catalog` | From `commerce/product` ([Wishlist](#wishlist)) |
| `zones/account/lib/account.ts` | Its own `ReturnableItem` type, `returnableItems`, `returnableCount`, `RETURN_REASONS`, `isReturnReason`, `isRefundMethod`, `shippedAddresses`, `addressKey` | Removed. web-kit's `commerce/returns` (`ReturnableItem`, `RETURN_REASONS`, `isReturnReason`, `isRefundMethod`) and `server/returns` replace them; `returnValue` and `parseReturnValue` switch to order item ids ([Returns](#returns)) |
| `zones/checkout/lib/actions.test.ts` | `buildCart` from `commerce/cart`; mocks of `getCartLines`, `writeCartLines`, `clearCart`, `nextPlacedOrderId`, `savePlacedOrder`, `writeWishlistIds` | Rewritten against `setCartLineQty`, `saveToWishlist`, `submitOrder`, the `server/checkout` functions and `next/cache` ([Checkout zone Server Actions](#checkout-zone-server-actions)) |
| `zones/account/lib/account.test.ts` | `DEMO_ADDRESS`, `seedOrdersFor` from `commerce/orders` | Hand-made fixtures; the cases for the removed helpers go |
| `zones/admin/lib/products.test.ts` | `productRows()` over the 72 mock products | `toProductRow` with hand-made `AdminProduct`s |

### New screens and Server Actions

The new admin Server Actions live in `zones/admin/lib/actions.ts`, next to `clearCheckoutProgress`; unlike it, each one
calls `requireAdmin` first, with its page's path (ids validated before they go into the path).

| Screen or action | File | Calls | Auth |
|---|---|---|---|
| `/admin/products/new` | `zones/admin/app/admin/(dash)/products/new/page.tsx`; form `products/product-form.tsx` (client) | No read: the category select comes from the static `leafCategories()`; submits `createProduct` | `requireAdmin("/admin/products/new")` |
| `/admin/products/[id]` | `zones/admin/app/admin/(dash)/products/[id]/page.tsx`; form `products/product-form.tsx` | `api/catalog` `adminGetProduct(id)` (`GET /api/catalog/admin/products/:id`); submits `updateProduct` and `adjustStock` | `requireAdmin("/admin/products/<id>")` |
| `/admin/orders/[orderNumber]` | `zones/admin/app/admin/(dash)/orders/[orderNumber]/page.tsx` | `api/orders` `adminGetOrder(orderNumber)` (`GET /api/orders/admin/orders/:orderNumber`); submits `setOrderStatus` | `requireAdmin("/admin/orders/<orderNumber>")` |
| `/admin/returns` | `zones/admin/app/admin/(dash)/returns/page.tsx` | `api/orders` `adminListReturns({ status })` (`GET /api/orders/admin/returns?pageSize=200`); submits `setReturnStatus` | `requireAdmin("/admin/returns")` |
| admin `createProduct` | `zones/admin/lib/actions.ts` | `api/catalog` `adminCreateProduct(input)` → `POST /api/catalog/admin/products` | `requireAdmin("/admin/products/new")` |
| admin `updateProduct` | `zones/admin/lib/actions.ts` | `api/catalog` `adminUpdateProduct(id, input)` → `PATCH /api/catalog/admin/products/:id` | `requireAdmin("/admin/products/<id>")` |
| admin `adjustStock` | `zones/admin/lib/actions.ts` | `api/catalog` `adminAdjustStock(id, delta, note)` → `POST /api/catalog/admin/products/:id/stock` | `requireAdmin("/admin/products/<id>")` |
| admin `setOrderStatus` | `zones/admin/lib/actions.ts` | `api/orders` `adminSetOrderStatus(orderNumber, status, note)` → `POST /api/orders/admin/orders/:orderNumber/status` | `requireAdmin("/admin/orders/<orderNumber>")` |
| admin `setReturnStatus` | `zones/admin/lib/actions.ts` | `api/orders` `adminSetReturnStatus(id, status)` → `POST /api/orders/admin/returns/:id/status` | `requireAdmin("/admin/returns")` |
| admin navigation | `zones/admin/components/admin-nav.tsx` | No call: adds Returns, deletes the Phase 1 note | — |
| account `makeAddressDefault`, `removeAddress` | `zones/account/lib/actions.ts`; forms in `app/account/addresses/page.tsx` | `server/addresses` `setDefaultAddress(id)` → `PATCH /api/orders/addresses/:id`; `deleteAddress(id)` → `DELETE /api/orders/addresses/:id` | `requireUser("/account/addresses")` |
