# Screens

Where every screen lives: its route, the zone that serves it, its markup in the design, and the monolith file it was
ported from.

- **Design:** `design/Ecommerce Prototype v2.dc.html`, a Claude Design Composer file. The `<x-dc>` template holds the
  inline-styled markup with `{{ bindings }}`; the `<script type="text/x-dc">` class at lines 1342–2397 holds the data
  and behaviour. Line numbers below are into that file.
- **Monolith:** `D:\nextjs app backup\nextjs-app`, the Next.js 16 app the prototype was derived from. Paths below are
  relative to it. Its `globals.css` tokens, copy and routes match the prototype.
- **Status:** `ported` means taken from the monolith (Tailwind classes and copy kept), then aligned with v2. `new`
  means built for NextShop: there is no design screen or monolith page for it.

## The 22 design screens

| # | Screen | Route | Zone | Design lines | Monolith source | Status |
|---|---|---|---|---|---|---|
| 1 | Home | `/` | storefront | 266–330 | `app/(shop)/page.tsx` | ported |
| 2 | Catalog: all products, category, search results | `/products`, `/category/[...slug]`, `/search?q=` | storefront | 332–404 | `app/(shop)/products/page.tsx`, `app/(shop)/category/[...slug]/page.tsx`, `app/(shop)/search/page.tsx`; `components/catalog/*` | ported |
| 3 | Search landing (no query) | `/search` | storefront | 406–420 | `app/(shop)/search/page.tsx` (the `!query.q` branch) | ported |
| 4 | Product detail | `/products/[productId]` | storefront | 422–509 | `app/(shop)/products/[productId]/page.tsx`, `buy-box.tsx`, `product-tabs.tsx` | ported |
| 5 | Cart | `/cart` | checkout | 511–573 | `app/(checkout)/cart/page.tsx`, `cart/layout.tsx` | ported |
| 6 | Sign in | `/login` | storefront | 575–621 | `app/(auth)/login/page.tsx`, `app/(auth)/layout.tsx` | ported |
| 7 | Register | `/register` | storefront | 623–649 | `app/(auth)/register/page.tsx` | ported |
| 8 | Forgot password | `/forgot-password` | storefront | 651–672 | `app/(auth)/forgot-password/page.tsx` | ported |
| 9 | Checkout: shipping | `/checkout/shipping` | checkout | 674–718 | `app/(checkout)/checkout/shipping/page.tsx`, `checkout/layout.tsx`, `checkout/load-step.ts` | ported |
| 10 | Checkout: payment | `/checkout/payment` | checkout | 720–783 | `app/(checkout)/checkout/payment/page.tsx`, `payment-form.tsx` | ported |
| 11 | Checkout: review | `/checkout/review` | checkout | 785–831 | `app/(checkout)/checkout/review/page.tsx` | ported |
| 12 | Order confirmation | `/order/[orderId]` | checkout | 833–880 | `app/(checkout)/order/[orderId]/page.tsx`, `order/layout.tsx`, `order/not-found.tsx` | ported |
| 13 | Account overview | `/account` | account | 882–922 | `app/(account)/account/page.tsx`, `app/(account)/layout.tsx` | ported |
| 14 | Orders | `/account/orders` | account | 924–959 | `app/(account)/account/orders/page.tsx` | ported |
| 15 | Order detail | `/account/orders/[id]` | account | 961–1013 | `app/(account)/account/orders/[id]/page.tsx` | ported |
| 16 | Returns | `/account/returns` | account | 1015–1048 | `app/(account)/account/returns/page.tsx` | ported |
| 17 | Start a return | `/account/returns/new` | account | 1050–1106 | `app/(account)/account/returns/new/page.tsx` | ported |
| 18 | Wishlist | `/account/wishlist` | account | 1108–1128 | `app/(account)/account/wishlist/page.tsx` | ported |
| 19 | Addresses | `/account/addresses` | account | 1130–1147 | `app/(account)/account/addresses/page.tsx` | ported |
| 20 | Profile | `/account/profile` | account | 1149–1174 | `app/(account)/account/profile/page.tsx` | ported |
| 21 | Track order | `/track` | storefront | 1176–1216 | `app/(shop)/track/page.tsx`, `track-form.tsx` | ported |
| 22 | 404 | any unmatched path | storefront (each zone has its own not-found) | 1218–1229 | `app/not-found.tsx`, `app/(shop)/not-found.tsx`, `components/not-found-content.tsx` | ported |

Protected routes (`/checkout/**`, `/order/**`, `/account/**`) send signed-out visitors to `/login?next=<path>`
([contracts.md](contracts.md) §2). `/cart` is public.

In the design's logic, the screen flags are set in `renderVals()` (line 1736): `home`, `products`, `category`,
`search`, `pdp`, `cart`, `login`, `register`, `forgot`, `shipping`, `payment`, `review`, `order`, `account`, `orders`,
`orderDetail`, `returns`, `returnNew`, `wishlist`, `addresses`, `profile`, `track`, `notFound`. Their data comes from
`chromeVals()` (1764), `catalogVals()` (1925), `detailVals()` (2037) and `accountVals()` (2231).

## Not in the design

| Screen | Route | Zone | Design lines | Monolith source | Status |
|---|---|---|---|---|---|
| Reset password (from the emailed link) | `/reset-password?token=…` | storefront | — (styled like Forgot password, 651–672) | — | new |
| Checkout resume | `/checkout` | checkout | — (redirect only) | `app/(checkout)/checkout/page.tsx` | ported |
| Error page | any route that throws | every zone | — | `app/error.tsx`, `app/global-error.tsx`, `components/error-content.tsx` | ported |
| Admin sign-in, incl. "This account doesn't have admin access" | `/admin/login` | admin | — | — | new |
| Admin overview (tiles) | `/admin` | admin | — | — | new |
| Admin products (mock catalog table) | `/admin/products` | admin | — | — | new |
| Admin orders (seed orders, labelled demo data) | `/admin/orders` | admin | — | — | new |
| Admin customers (real users from Better Auth `listUsers`) | `/admin/customers` | admin | — | — | new |

`/checkout` has no UI: it resumes at the first incomplete step, or goes to `/cart` when the cart is empty. The reset
link Better Auth emails is `/api/auth/reset-password/<token>?callbackURL=%2Freset-password`; auth-service checks the
token and redirects to `/reset-password?token=<token>`. The admin screens are built from web-kit primitives (`.card`,
`.btn`, `.input`, `.label-mono`, the tokens) in NextShop's style, with a sidebar and top bar; `/admin/**` except
`/admin/login` needs an admin session.

## Shared chrome

| Part | Design lines | Monolith source | Lives in | Shown on |
|---|---|---|---|---|
| Root document: fonts, theme script, skip link | 52 (`data-theme` root) | `app/layout.tsx`, `app/fonts.ts`, `lib/theme.ts`, `components/inline-script.tsx` | web-kit `ui/root-document`, `ui/inline-script`, `commerce/theme` | every page |
| Page shell (header + content + footer + tab bar, per layout) | 52–263, 1233–1340 | `components/storefront-shell.tsx` | web-kit `ui/storefront-shell` | shop, cart, order, account |
| Utility bar (Track order · Help · Sell on NextShop) | 54–61 | `components/site-header.tsx` | web-kit `ui/site-header` | shop pages |
| Header: logo, departments button, search, saved, cart, theme toggle | 63–102 | `components/site-header.tsx`, `search-box.tsx`, `theme-toggle.tsx`, `auth-header-link.tsx` | web-kit `ui/site-header`, `ui/search-box`, `ui/theme-toggle` | shop, cart, account |
| Department row | 104–111 | `components/site-header.tsx`, `departments-menu.tsx` | web-kit `ui/site-header` | shop pages |
| Departments drawer | 1272–1298 | `components/departments-menu.tsx` | web-kit `ui/departments-menu` | from the header and tab bar |
| Sign-in bar: logo, "Create an account" link, theme toggle | 113–120 | `app/(auth)/layout.tsx`, `components/auth-header-link.tsx` | storefront `(auth)` layout | sign in, register, forgot, reset |
| Checkout header and step meter ("Secure checkout") | 122–138 | `components/checkout/checkout-header.tsx`, `step-meter.tsx` | checkout zone | shipping, payment, review |
| Catalog rail and mobile filter sheet | 142–225 | `components/catalog/rail.tsx`, `facet-form.tsx`, `active-filters.tsx`, `sort-select.tsx`, `pagination.tsx` (sheet is new in v2) | storefront zone | catalog |
| Account nav (desktop sidebar) | 227–241 | `components/account-nav.tsx` | account zone | account pages |
| Account tabs (mobile) | 244–250 | `components/account-nav.tsx` (`compact`) | account zone | account pages |
| Breadcrumbs | 252–263 | `components/breadcrumbs.tsx` | web-kit `ui/breadcrumbs` | most pages |
| Full footer | 1237–1264 | `components/site-footer.tsx` (`variant="full"`) | web-kit `ui/site-footer` | shop, account, order |
| Mini footer | 1266–1270 | `components/site-footer.tsx` (`variant="reduced"`) | web-kit `ui/site-footer` | cart, checkout, sign-in pages |
| Bar spacer (keeps content above the fixed bars) | 1233–1235 | `components/tab-bar.tsx` | web-kit `ui/tab-bar` | mobile |
| Product buy bar (mobile) | 1300–1307 | new in v2 (`buy-box.tsx` is the desktop buy box) | storefront zone | product detail, mobile |
| Mobile tab bar | 1309–1332 | `components/tab-bar.tsx` | web-kit `ui/tab-bar` | mobile |
| Toast ("… added to cart" · View cart) | 1334–1339 | new in v2 | web-kit `ui/toast` | after add to cart / wishlist |
| Product card and grid | inside 266–404 | `components/catalog/product-card.tsx` | web-kit `ui/product-card` | home, catalog, wishlist |
| Department tiles | inside 266–330, 406–420 | `components/department-tiles.tsx` | web-kit `ui/department-tiles` | home, search landing |
| Order card, items, facts, totals | inside 785–1106 | `components/order-card.tsx`, `order-details.tsx`, `order-summary.tsx` | web-kit `ui/order-card`, `ui/order-details`, `ui/order-summary` | review, confirmation, orders, returns |
| Error and not-found content | 1218–1229 | `components/error-content.tsx`, `not-found-content.tsx` | web-kit `ui/error-content`, `ui/not-found-content` | every zone's `error.tsx` / `not-found.tsx` |
| Submit button, icons | throughout | `components/submit-button.tsx`, `icons.tsx` | web-kit `ui/submit-button`, `ui/icons` | forms, chrome |
| Zone-aware links | — | `components/nav-link.tsx` (in-app only) | web-kit `ui/zone-link`, `ui/zone-nav-link` | all chrome links |
| Session keep-alive | — | — | web-kit `ui/session-keepalive` | every zone |

Links in the chrome go through `ZoneLink` / `ZoneNavLink` (web-kit), because the same header renders in all four
zones and most of its links cross zones.

## v2 changes applied on top of the monolith

- The add-to-cart and wishlist **toast** with a "View cart" action, and the cart badge pulse.
- The **mobile buy bar** on product detail, and the **filter sheet** for the catalog rail on narrow screens.
- The sign-in card's **"Create an account"** link.
- Any other copy or layout differences found when diffing each screen against the design, in light and dark at 375 px
  and 1440 px.

## Comparing a screen with the design

**Automated:** with `npm run dev` up, `node e2e/compare-design.mjs [screen] [--themes=light,dark] [--widths=1440,375]`
renders the prototype and the app side by side for every screen in the table above (or those whose key contains
`screen`), writes `<screen>-<width>-<theme>.png` composites to `e2e/design-compare/` and prints both page heights.
It renders the prototype locally through `design/support.js` (the Claude Design runtime, which loads React and Babel
from unpkg, so it needs internet access) and opens each screen directly by seeding the prototype's `localStorage`
state. Signed-in screens use a local test customer the script registers.

At the end of Phase 1 every screen matches the design's page height exactly in both themes at 375 px and 1440 px, except
the three checkout steps at 375 px (+19 px, the theme toggle row below).

**By hand:**

1. Open the `.dc.html` in Claude Design, or straight from disk in a browser (`design/support.js` sits next to it). Its
   props pick the theme (`Light` / `Dark`), the start route (`Home`, `All products`, `Category`, `Product`, `Cart`,
   `Sign in`, `Orders`, `Track order`) and whether to start signed in. It's responsive: below 900 px wide it switches
   to the narrow layout.
2. Open the same route on http://localhost:3000. Switch the theme with the header toggle, or set the
   `nextshop-theme` cookie to `dark` (the e2e helper `setTheme()` does that).
3. Compare at 1440 × 900 and 375 × 812, the two e2e projects' viewports. To capture every route at once, in both
   themes and both widths, run `E2E_SCREENSHOTS=1 npm run e2e -- tests/screenshots.spec.ts` (with `npm run dev` up);
   the images land in `e2e/screenshots/<project>/<theme>/`, named after the numbers in the table above. Signed-in
   routes need `E2E_CUSTOMER_EMAIL`/`E2E_CUSTOMER_PASSWORD` and `E2E_ADMIN_EMAIL`/`E2E_ADMIN_PASSWORD`
   ([e2e/README.md](../e2e/README.md)).

### Deliberate differences from the design

- **Theme toggle** in the checkout and sign-in headers, where the design has none. It's the only theme switch on those
  pages. On the checkout steps at 375 px it adds a 19 px row.
- **Breakpoint:** the app switches to the narrow layout at 768 px (`md`); the design at 900 px. 375 px and 1440 px are
  identical; 768–899 px shows the desktop chrome.
- **Mobile footer spacer:** the 76 px spacer for the fixed tab bar sits after the footer, not before it as in the
  design, so the footer's legal row isn't hidden under the tab bar.
- **Real data:** delivery estimates use today's date (the prototype uses a fixed demo date), and the session's name and
  email replace the prototype's.
- **Link underlines** use the design's own `a { text-underline-offset: 3px }`; the prototype's underlined links are
  buttons, which that rule doesn't reach, so its underlines sit about 2 px higher.
- Kept from the monolith: native checkbox and radio filters, decorative product-page thumbnails, the higher-contrast
  colour swatch edge (40% ink, for 3:1).

### Typography rule

The design never sets a base line-height, so text uses the browser's `normal` (about 1.33 for Geist). web-kit's
`theme.css` sets `html { line-height: normal }` to match. Tailwind's named sizes (`text-xs`, `text-sm`, `text-base`,
`text-lg`, `text-xl`, `text-2xl` …) also set their own line-heights (16, 20, 24 … px), so use pixel sizes such as
`text-[14px]` unless the design sets a line-height, and then add it explicitly (`leading-[1.45]`).

When a screen changes route, zone or source, update this file in the same change.
