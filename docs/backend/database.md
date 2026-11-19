# Database design

`catalog_db` and `order_db` are the two databases this backend adds. `auth_db` belongs to Better Auth and doesn't
change. This page is the normative schema: tables, columns, constraints and indexes, the status transitions, what each
step of placing an order writes, stock reservations, money rules, migrations, the seed and the demo data. Endpoint
shapes and error bodies are in [api.md](api.md), the rollout is in [deployment.md](deployment.md), and phases and tests
are in [execution-plan.md](execution-plan.md).

The SQL on this page is hand-formatted. Each service's `src/db/schema.ts` implements it, and drizzle-kit 0.31.11
generates `migrations/0000_init.sql` from that schema. The generated SQL creates the tables in alphabetical order,
quotes every identifier, adds every foreign key (composite ones included) with a separate `ALTER TABLE`, spells out the
identity sequence options, writes `USING btree` and `CREATE VIEW "public"."product_search" AS (…)`, and spells
`timestamptz` as `timestamp with time zone`. The schema it builds is the same as this page's, constraint names
included, except that single-column foreign keys take drizzle-kit's `_fk` names
([catalog_db tables](#catalog_db-tables)). [Changes from the draft schemas](#changes-from-the-draft-schemas) records
what replaced the drafts.

## Overview and ownership

| Database | Owner role | Service | Holds | Replaces (Phase 1) |
|---|---|---|---|---|
| `auth_db` | `auth_user` | auth-service | Better Auth's users, sessions, accounts, verifications | nothing; unchanged |
| `catalog_db` | `catalog_user` | catalog-service | taxonomy, products, colours, stock, stock reservations | the catalog compiled into web-kit (`commerce/catalog.ts`) |
| `order_db` | `order_user` | order-service | carts, wishlists, addresses, orders with items and history, returns | the `cart` cookie of signed-in shoppers, the `wishlist` and `orders` cookies, `SEED_ORDERS` |

- One PostgreSQL 17 cluster (`postgres:17-alpine`): `127.0.0.1:55432` locally, `postgres:5432` in production
  ([contracts.md §3](../contracts.md#3-environment-variables)). Each database is owned by its role and `PUBLIC` has no
  `CONNECT` (`deploy/postgres/ensure.sh`, `dev/postgres/initdb/01-init.sh`), so a service can open only its own
  database. In production the role passwords come from the SSM parameters `catalog-db-password` and
  `order-db-password`, inside each service's `DATABASE_URL`.
- **No foreign keys, joins or queries cross a database.** A service that needs another service's data calls its HTTP
  API: order-service gets prices and stock from catalog-service's batch call and `/internal/*` routes, and only
  auth-service reads `auth_db`. See [Cross-database ids and snapshots](#cross-database-ids-and-snapshots).
- Application objects live in the `public` schema. Drizzle's migrator keeps its bookkeeping in
  `drizzle.__drizzle_migrations`.
- The guest cart stays in the `cart` cookie until the zone proxy merges it ([integration.md](integration.md)), and
  checkout progress stays in the `checkout` cookie. Neither is stored in a database.

**Who writes what.** Short paths such as `POST /cart/items` are relative to the owning service's prefix
(`/api/catalog` or `/api/orders`); `/internal/*` is at catalog-service's root.

| Table | Written by |
|---|---|
| `departments`, `categories` | migrations only: the seed, and later taxonomy migrations |
| `products` | admin create and `PATCH` (never `stock`); `stock` only by reserve, release and the admin stock delta |
| `product_colours` | the seed; admin create and `PATCH` (replace the product's list) |
| `stock_reservations`, `stock_reservation_items` | `PUT /internal/stock/reservations/:orderId` and `POST …/release` |
| `cart_items` | `POST /cart/items`, `PUT /cart/items`, `POST /cart/merge`; place-order deletes the ordered lines |
| `wishlist_items` | `PUT` and `DELETE /wishlist/:productId` |
| `addresses` | place-order (upsert of the ship-to); `PATCH /addresses/:id`, `DELETE /addresses/:id` |
| `orders`, `order_items` | place-order and demo-orders insert; admin status changes and the reconciler update `orders` |
| `order_events` | every order transition, in the same statement or transaction |
| `returns`, `return_events` | `POST /returns`; admin return status changes |

**Conventions for both databases**

- Names are `snake_case` and tables are plural. Every constraint and index has an explicit name, because handlers match
  on constraint names ([Drizzle mapping](#drizzle-mapping)).
- Enumerations are `text` columns with a `CHECK (… IN (…))`, never `pgEnum`
  ([why](#statuses-are-text-with-check-not-pgenum)). The stored values are the API values.
- Instants are `timestamptz`. The one calendar date, `orders.estimated_delivery`, is a `date` computed in UTC.
- Money is `integer` cents in USD ([Money](#money)).
- Every `UPDATE` on a table with an `updated_at` column sets `updated_at = now()`. There are no triggers.
- The application never deletes rows from `products`, `orders`, `order_items`, `order_events`, `returns`,
  `return_events` or `stock_reservations`. Products are archived instead. `cart_items`, `wishlist_items` and
  `addresses` rows are deleted normally.

## catalog_db

### catalog_db ERD

```mermaid
erDiagram
    departments ||--o{ categories : contains
    categories |o--o{ categories : "parent of"
    categories ||--o{ products : "leaf of"
    products ||--o{ product_colours : "comes in"
    products ||--o{ stock_reservation_items : "reserved in"
    stock_reservations ||--o{ stock_reservation_items : holds

    departments {
        integer id PK
        text slug UK
        text name
        integer position
        boolean featured
    }
    categories {
        integer id PK
        integer department_id FK
        integer parent_id FK "NULL for a category"
        text slug
        text name
        integer position
    }
    products {
        integer id PK "identity, seeded 1-72"
        text name
        text brand
        integer price_cents
        integer compare_at_cents "NULL when not on sale"
        numeric rating "numeric(2,1)"
        integer review_count
        integer category_id FK "a leaf"
        integer stock
        text status "draft, active, archived"
        text image_url "NULL for now"
        timestamptz created_at
        timestamptz updated_at
    }
    product_colours {
        integer product_id PK, FK
        text name PK
        smallint position
        text hex
    }
    stock_reservations {
        uuid order_id PK "orders.id in order_db, no FK"
        text status "reserved, released"
        timestamptz created_at
        timestamptz released_at
    }
    stock_reservation_items {
        uuid order_id PK, FK
        integer product_id PK, FK
        integer qty
    }
```

`product_search` is a view over `products`, `categories` and `departments` ([below](#the-product_search-view)).

### catalog_db tables

drizzle-kit names single-column foreign keys `<table>_<column>_<referenced table>_<referenced column>_fk`, for example
`products_category_id_categories_id_fk`. The composite foreign key below has an explicit name.

#### departments

```sql
CREATE TABLE departments (
  id       integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug     text    NOT NULL,
  name     text    NOT NULL,
  position integer NOT NULL,
  featured boolean NOT NULL DEFAULT false,
  CONSTRAINT departments_slug_unique UNIQUE (slug),
  CONSTRAINT departments_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT departments_name_length CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT departments_position_not_negative CHECK (position >= 0)
);
```

- `position` is the order in `commerce/taxonomy.ts`; read with `ORDER BY position, id`.
- `featured` marks the six departments on the home page (`featuredDepartments` in web-kit).

#### categories

```sql
CREATE TABLE categories (
  id            integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  department_id integer NOT NULL REFERENCES departments (id),
  parent_id     integer,
  slug          text    NOT NULL,
  name          text    NOT NULL,
  position      integer NOT NULL,
  CONSTRAINT categories_department_parent_slug_unique UNIQUE NULLS NOT DISTINCT (department_id, parent_id, slug),
  CONSTRAINT categories_id_department_unique UNIQUE (id, department_id),
  CONSTRAINT categories_parent_same_department_fk
    FOREIGN KEY (parent_id, department_id) REFERENCES categories (id, department_id),
  CONSTRAINT categories_not_own_parent CHECK (parent_id <> id),
  CONSTRAINT categories_slug_format CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
  CONSTRAINT categories_name_length CHECK (char_length(name) BETWEEN 1 AND 60),
  CONSTRAINT categories_position_not_negative CHECK (position >= 0)
);
```

- A row with `parent_id IS NULL` is a **category** (level 2); a row with a parent is a **subcategory** (level 3). The
  taxonomy never goes deeper. The DDL doesn't enforce the depth; the seed and later taxonomy migrations do.
- A **leaf** is a row without children: a subcategory, or a category that has none (Cameras, Kitchen, Women …).
  Products point at leaves only.
- `categories_department_parent_slug_unique` is `UNIQUE NULLS NOT DISTINCT` (PostgreSQL 15+). Slugs repeat across
  parents (`accessories` exists under Electronics → Computers and under Apparel). Every top-level category has a NULL
  `parent_id`, and plain `UNIQUE` treats NULLs as distinct, so two categories with the same slug in one department
  would not collide.
- `categories_parent_same_department_fk` forces a subcategory's `department_id` to equal its parent's, which
  `product_search` relies on. With the default `MATCH SIMPLE` it isn't checked for top-level rows (NULL `parent_id`).
  `categories_id_department_unique` exists only as its target.

#### products

```sql
CREATE TABLE products (
  id               integer      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name             text         NOT NULL,
  brand            text         NOT NULL,
  price_cents      integer      NOT NULL,
  compare_at_cents integer,
  rating           numeric(2,1) NOT NULL DEFAULT 0,
  review_count     integer      NOT NULL DEFAULT 0,
  category_id      integer      NOT NULL REFERENCES categories (id),
  stock            integer      NOT NULL DEFAULT 0,
  status           text         NOT NULL DEFAULT 'draft',
  image_url        text,
  created_at       timestamptz  NOT NULL DEFAULT now(),
  updated_at       timestamptz  NOT NULL DEFAULT now(),
  CONSTRAINT products_name_length CHECK (char_length(name) BETWEEN 1 AND 200),
  CONSTRAINT products_brand_length CHECK (char_length(brand) BETWEEN 1 AND 80),
  CONSTRAINT products_price_range CHECK (price_cents BETWEEN 1 AND 1000000),
  CONSTRAINT products_compare_at_above_price CHECK (compare_at_cents IS NULL OR compare_at_cents > price_cents),
  CONSTRAINT products_rating_range CHECK (rating BETWEEN 0 AND 5),
  CONSTRAINT products_review_count_not_negative CHECK (review_count >= 0),
  CONSTRAINT products_stock_not_negative CHECK (stock >= 0),
  CONSTRAINT products_status_check CHECK (status IN ('draft', 'active', 'archived'))
);

CREATE INDEX products_category_idx ON products (category_id);
```

- `id` is an identity. The seed inserts ids 1–72 with `OVERRIDING SYSTEM VALUE` and then moves the sequence past them,
  so `/products/1` keeps meaning the Studio Over-Ear Monitor and the first admin-created product gets id 73. The API
  exposes ids as strings (`"1"`).
- `category_id` must be a leaf. catalog-service resolves and checks the submitted category on admin create and edit;
  there's no trigger.
- `price_cents` is 1 to 1,000,000 ($10,000). The cap keeps every order total inside `integer` ([Money](#money)). The
  most expensive seeded product costs $1,149.
- `compare_at_cents` is the pre-sale price: NULL when the product isn't on sale, otherwise above `price_cents`.
  `deals=1` means `compare_at_cents IS NOT NULL`.
- `rating` and `review_count` come from the seed. Admins can't edit them; new products start at 0.
- `stock` is the number of units on hand, per product and not per colour. Only reserve, release and the admin stock
  delta change it ([Stock reservations](#stock-reservations)); admin `PATCH` never writes it.
- `status`:
  - `draft`: visible to admins only; public reads answer 404. New products default to it.
  - `active`: listed, searchable and buyable.
  - `archived`: not listed or buyable, but `GET /products/:id` still returns it with its status, so the PDP can say
    "No longer available" and links from old orders keep working.
  - Admin create and `PATCH` set it directly. Any status may follow any other (archiving and un-archiving are both
    normal), and it has no timestamps.
- `image_url` stays NULL for now; the UI keeps its placeholders.
- The path and the search text aren't stored. They come from [`product_search`](#the-product_search-view), so a rename
  or a re-categorisation can't leave a stale copy behind.

#### product_colours

```sql
CREATE TABLE product_colours (
  product_id integer  NOT NULL REFERENCES products (id) ON DELETE CASCADE,
  position   smallint NOT NULL,
  name       text     NOT NULL,
  hex        text     NOT NULL,
  CONSTRAINT product_colours_pkey PRIMARY KEY (product_id, name),
  CONSTRAINT product_colours_product_position_unique UNIQUE (product_id, position),
  CONSTRAINT product_colours_name_length CHECK (char_length(name) BETWEEN 1 AND 40),
  CONSTRAINT product_colours_hex_format CHECK (hex ~ '^#[0-9a-f]{6}$'),
  CONSTRAINT product_colours_position_not_negative CHECK (position >= 0)
);
```

- Colour names are unique per product because cart lines and order items refer to a colour by its name.
- `position` orders the swatches. Position 0 is the product's **first colour**, which `POST /cart/items` uses when a
  line arrives without a colour for a product that has colours.
- `hex` is lower-case `#rrggbb`; catalog-service lower-cases admin input before writing.
- An admin edit replaces a product's colours in one transaction (`DELETE`, then `INSERT`). A cart line whose colour
  disappears is flagged unavailable, never rewritten, because rewriting would change the line's primary key.
- 46 of the 72 seeded products have no colours, so they have no rows here and their cart lines use the colour `''`.

#### stock_reservations and stock_reservation_items

```sql
CREATE TABLE stock_reservations (
  order_id    uuid        PRIMARY KEY,
  status      text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  CONSTRAINT stock_reservations_status_check CHECK (status IN ('reserved', 'released')),
  CONSTRAINT stock_reservations_released_at_matches_status CHECK ((released_at IS NOT NULL) = (status = 'released'))
);

CREATE TABLE stock_reservation_items (
  order_id   uuid    NOT NULL REFERENCES stock_reservations (order_id) ON DELETE CASCADE,
  product_id integer NOT NULL REFERENCES products (id),
  qty        integer NOT NULL,
  CONSTRAINT stock_reservation_items_pkey PRIMARY KEY (order_id, product_id),
  CONSTRAINT stock_reservation_items_qty_positive CHECK (qty > 0)
);
```

- `order_id` is order-service's internal order UUID (`orders.id`). It is the reservation's identity and idempotency
  key; there is no foreign key to `order_db`.
- One header per order. A header with status `released` and no items is a **tombstone**: a release arrived before any
  reservation, and a later reserve for that order is refused.
- Items hold one row per product with the quantities summed across colours, because stock is per product.
- How these tables are read and written, and the invariants they keep, are in
  [Stock reservations](#stock-reservations).

### The product_search view

```sql
CREATE VIEW product_search AS
SELECT
  p.id, p.name, p.brand, p.price_cents, p.compare_at_cents, p.rating, p.review_count, p.stock, p.status,
  p.image_url, p.category_id, p.created_at, p.updated_at,
  d.id   AS department_id,
  d.slug AS department_slug,
  d.name AS department_name,
  coalesce(parent.slug, c.slug) AS category_slug,
  coalesce(parent.name, c.name) AS category_name,
  CASE WHEN c.parent_id IS NOT NULL THEN c.slug END AS subcategory_slug,
  CASE WHEN c.parent_id IS NOT NULL THEN c.name END AS subcategory_name,
  concat_ws('/', d.slug, coalesce(parent.slug, c.slug), CASE WHEN c.parent_id IS NOT NULL THEN c.slug END) AS path,
  lower(concat_ws(' ', p.name, p.brand, d.name, coalesce(parent.name, c.name),
    CASE WHEN c.parent_id IS NOT NULL THEN c.name END)) AS search_text
FROM products p
JOIN categories c ON c.id = p.category_id
LEFT JOIN categories parent ON parent.id = c.parent_id
JOIN departments d ON d.id = c.department_id;
```

| Column | Example (product 1) | Use |
|---|---|---|
| `department_slug`, `category_slug`, `subcategory_slug` | `electronics`, `audio`, `headphones` | the `path=` filter, the `type=` facet, counts |
| `department_name`, `category_name`, `subcategory_name` | `Electronics`, `Audio`, `Headphones` | display, search |
| `path` | `electronics/audio/headphones` | the product's taxonomy path; two segments for a product on a category leaf |
| `search_text` | `studio over-ear monitor, matte black aurelis audio electronics audio headphones` | term matching |

- It includes every status; each query adds its own status filter.
- `search_text` is web-kit's `searchText()` in SQL: name, brand, department, category and subcategory names joined by
  single spaces and lower-cased. `concat_ws` skips a NULL subcategory, where web-kit leaves a trailing space; terms
  never contain spaces, so matching is identical.
- It's a plain view, not a materialized one: at 72 products the join costs nothing and can never be stale.
- No `pg_trgm`, trigram index or `ILIKE`. Matching uses `strpos`, which has no wildcards, so `q=_` or `q=%` match only
  those literal characters ([Catalog read queries](#catalog-read-queries)).

### catalog_db indexes

Every catalog table is small (72 products, 59 category rows), and listing, search, facet and count queries read the
whole `product_search` view; an index wouldn't change their plans. The indexes are the primary keys, the unique
constraints that carry rules, and one foreign-key index.

| Index | Columns | Serves |
|---|---|---|
| `departments_pkey` | `id` | the view's join; foreign keys from `categories` |
| `departments_slug_unique` | `slug` | slug uniqueness; resolving a `path` |
| `categories_pkey` | `id` | the view's joins |
| `categories_department_parent_slug_unique` | `(department_id, parent_id, slug)`, nulls not distinct | slug uniqueness per level; resolving a submitted category path to a leaf id on admin writes |
| `categories_id_department_unique` | `(id, department_id)` | target of `categories_parent_same_department_fk` |
| `products_pkey` | `id` | `GET /products/:id`, the batch call, reserve's `FOR UPDATE`, admin edits and stock deltas |
| `products_category_idx` | `category_id` | the view's join; the foreign-key check when a category row is deleted |
| `product_colours_pkey` | `(product_id, name)` | a product's colours; colour checks for cart lines |
| `product_colours_product_position_unique` | `(product_id, position)` | swatch order; the first colour |
| `stock_reservations_pkey` | `order_id` | idempotent reserve and release |
| `stock_reservation_items_pkey` | `(order_id, product_id)` | restocking an order on release; a reserve replay's stored lines |

### Catalog read queries

The query shapes that [api.md](api.md)'s catalog endpoints use. Parameters are always bind parameters, never string
interpolation.

**Public base set.** Every listing, search, facet and count query starts here. Add each condition only when its
parameter is present:

```sql
FROM product_search
WHERE status = 'active'
  AND department_slug = $dept                                  -- path=electronics
  AND category_slug = $cat                                     -- path=electronics/audio
  AND subcategory_slug = $sub                                  -- path=electronics/audio/headphones
  AND (strpos(search_text, $term) > 0 OR strpos(search_text, $termTrimmed) > 0)   -- once per q term
  AND price_cents >= $minCents
  AND price_cents <= $maxCents
  AND rating >= $rating
  AND compare_at_cents IS NOT NULL                             -- deals=1
  AND subcategory_slug = ANY($types)                           -- type=…, left out for facets.types
```

- The terms are web-kit's `matchesQuery` rule: `q.trim().toLowerCase().split(/\s+/).filter(Boolean)`, and for each
  term `$termTrimmed = term.replace(/s$/, "")`. Every term must match. (A term of just `s` trims to `''`;
  `strpos(text, '')` is 1, just as `text.includes("")` is true in JavaScript, so parity holds there too.)
- A product on a category leaf has `subcategory_slug IS NULL`, so it never matches a `type=` filter, as in web-kit.

**Sorts.** The tie-breaks reproduce web-kit's stable sort over the catalog's id order:

| `sort` | `ORDER BY` |
|---|---|
| `relevance` with `q` | `(strpos(lower(name), $q) > 0) DESC, id` (`$q` is the whole trimmed, lower-cased query) |
| `relevance` without `q` | `id` |
| `price-asc` | `price_cents, id` |
| `price-desc` | `price_cents DESC, id` |
| `rating` | `rating DESC, review_count DESC, id` |
| `newest` | `id DESC` |
| `reviews` (API only; the home page's "Popular right now") | `review_count DESC, id` |

**Counts.**

```sql
-- facets.types: counts per subcategory over the base set without the type= condition.
SELECT subcategory_slug AS slug, count(*)::int AS count
FROM product_search
WHERE <base set without type=> AND subcategory_slug IS NOT NULL
GROUP BY subcategory_slug;

-- GET /departments: active products per leaf. The service builds the tree from departments and categories
-- (ORDER BY position, id) and adds the leaf counts up to the category and department levels.
SELECT department_slug, category_slug, subcategory_slug, count(*)::int AS count
FROM product_search
WHERE status = 'active'
GROUP BY department_slug, category_slug, subcategory_slug;

-- GET /search/refine?q=: per-department counts, filtered by q only.
SELECT department_slug, count(*)::int AS count
FROM product_search
WHERE status = 'active' AND <q terms>
GROUP BY department_slug;
```

**Other reads.**

| Read | Query |
|---|---|
| `GET /products/:id` | `SELECT … FROM product_search WHERE id = $1 AND status <> 'draft'`, plus its colours |
| batch (`GET /products/batch?ids=`) | `SELECT … FROM product_search WHERE id = ANY($1::int[])`; every status comes back and api.md says how each is flagged |
| colours for a set of products | `SELECT product_id, name, hex FROM product_colours WHERE product_id = ANY($1::int[]) ORDER BY product_id, position` |
| `GET /admin/products?pageSize=200` | `SELECT … FROM product_search ORDER BY id LIMIT $1 OFFSET $2`, plus colours |
| `GET /admin/stats` | `count(*) FILTER (WHERE …)` over `products`: per status, and active products with `stock <= 5` (low stock) and `stock = 0` |

The page total comes from `count(*) OVER ()` in the page query or from a separate `count(*)` over the same `WHERE`;
page clamping is in [api.md](api.md).

## order_db

### order_db ERD

`user_id` columns hold Better Auth user ids and `product_id` columns hold catalog product ids. Neither has a foreign
key ([Cross-database ids and snapshots](#cross-database-ids-and-snapshots)).

```mermaid
erDiagram
    orders ||--|{ order_items : contains
    orders ||--o{ order_events : "history of"
    orders ||--o{ returns : "returned from"
    order_items ||--o{ returns : "returned as"
    returns ||--o{ return_events : "history of"

    cart_items {
        text user_id PK "Better Auth user id"
        integer product_id PK "catalog product id"
        text colour PK "empty string means no colour"
        integer qty "1-10"
        timestamptz added_at
    }
    wishlist_items {
        text user_id PK
        integer product_id PK
        timestamptz added_at
    }
    addresses {
        uuid id PK
        text user_id
        text name
        text line1
        text city
        text postcode
        text phone
        boolean is_default "at most one per user"
        timestamptz created_at
        timestamptz last_used_at
    }
    orders {
        uuid id PK
        integer order_number UK "order_number_seq, from 1002"
        text user_id
        text email
        text status
        uuid idempotency_key "unique with user_id"
        integer subtotal_cents
        integer tax_cents
        integer delivery_cents
        integer total_cents
        text ship_name
        text ship_line1
        text ship_city
        text ship_postcode
        text ship_phone
        text payment_method
        text payment_last4
        timestamptz placed_at
        date estimated_delivery
        timestamptz shipped_at
        timestamptz delivered_at
        timestamptz cancelled_at
        boolean stock_release_pending
        timestamptz updated_at
    }
    order_items {
        uuid id PK
        uuid order_id FK
        smallint position
        integer product_id "snapshot, no FK"
        text name "snapshot"
        text colour "snapshot"
        integer qty
        integer unit_price_cents "snapshot"
    }
    order_events {
        bigint id PK
        uuid order_id FK
        text status
        text actor "user, admin, system"
        text actor_id
        text note
        timestamptz at
    }
    returns {
        uuid id PK
        integer return_number UK "return_number_seq, from 1001"
        uuid order_id FK
        uuid order_item_id FK
        text user_id
        integer qty
        text reason
        text refund_method
        integer refund_cents
        text status
        timestamptz requested_at
        timestamptz approved_at
        timestamptz rejected_at
        timestamptz received_at
        timestamptz refunded_at
        timestamptz updated_at
    }
    return_events {
        bigint id PK
        uuid return_id FK
        text status
        text actor
        text actor_id
        text note
        timestamptz at
    }
```

### Sequences

```sql
CREATE SEQUENCE order_number_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1002 CACHE 1;
CREATE SEQUENCE return_number_seq INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1001 CACHE 1;
```

- `orders.order_number` and `returns.return_number` default to `nextval(…)` of these. drizzle-kit creates the
  sequences before the tables.
- Order numbers continue Phase 1's numbering, where the sample order was #1001 and the first placed order #1002.
  Return numbers are shown as `"R" + n` (`R1001`).
- Numbers are unique and increase in insertion order, but they **can have gaps**: a rolled-back insert still consumes
  its value, and failed orders keep theirs. Nothing may assume consecutive numbers.
- `MAXVALUE 2147483647` matches the `integer` columns.

### order_db tables

Single-column foreign keys follow the same drizzle-kit naming as in `catalog_db`; the composite one has an explicit
name.

#### cart_items

```sql
CREATE TABLE cart_items (
  user_id    text        NOT NULL,
  product_id integer     NOT NULL,
  colour     text        NOT NULL DEFAULT '',
  qty        integer     NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT cart_items_pkey PRIMARY KEY (user_id, product_id, colour),
  CONSTRAINT cart_items_qty_range CHECK (qty BETWEEN 1 AND 10),
  CONSTRAINT cart_items_colour_length CHECK (char_length(colour) <= 40)
);
```

- There's no `carts` table: a signed-in shopper's cart is the set of rows with their `user_id`.
- A line is identified by `(product_id, colour)`; there are no line ids. `''` means "no colour", and the API maps it to
  an absent `colour` and back. It is `''` rather than NULL because a NULL can't be part of a primary key, and a NULL in
  a unique key would let the same line exist twice and dodge the 10-per-line cap.
- The 10-per-line cap is atomic in the upsert (`LEAST(10, …)`) and backed by `cart_items_qty_range`. The 50-line cap
  is checked by order-service before it adds a new line; a two-tab race can go one line over, which is accepted.
- Lines are read `ORDER BY added_at, product_id, colour`. An upsert keeps `added_at`, so a line keeps its place. A
  request that inserts several lines sets `added_at` per line, `now() + i * interval '1 microsecond'` for the i-th
  line (0-based), so lines added by one request keep the request's order.

#### wishlist_items

```sql
CREATE TABLE wishlist_items (
  user_id    text        NOT NULL,
  product_id integer     NOT NULL,
  added_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT wishlist_items_pkey PRIMARY KEY (user_id, product_id)
);
```

- Read `ORDER BY added_at, product_id`: the order things were saved in, as today.
- At most 100 rows per user. order-service checks the count before inserting a product that isn't saved yet and
  answers 409 `wishlist_full` at 100.

#### addresses

```sql
CREATE TABLE addresses (
  id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      text        NOT NULL,
  name         text        NOT NULL,
  line1        text        NOT NULL,
  city         text        NOT NULL,
  postcode     text        NOT NULL,
  phone        text        NOT NULL,
  is_default   boolean     NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT addresses_name_length CHECK (char_length(name) BETWEEN 1 AND 80),
  CONSTRAINT addresses_line1_length CHECK (char_length(line1) BETWEEN 1 AND 120),
  CONSTRAINT addresses_city_length CHECK (char_length(city) BETWEEN 1 AND 60),
  CONSTRAINT addresses_postcode_length CHECK (char_length(postcode) BETWEEN 1 AND 12),
  CONSTRAINT addresses_phone_length CHECK (char_length(phone) BETWEEN 1 AND 24)
);

CREATE UNIQUE INDEX addresses_dedupe_unique ON addresses (user_id, lower(name), lower(line1), lower(postcode));
CREATE UNIQUE INDEX addresses_one_default_per_user ON addresses (user_id) WHERE is_default;
```

- The length limits are the checkout form's `maxLength` values (`zones/checkout/lib/checkout-form.ts`). Values are
  trimmed before they're written.
- Only place-order adds or updates an address, by upserting the order's ship-to on `addresses_dedupe_unique`
  ([order_db queries](#order_db-read-and-write-queries)). There is no add-address endpoint.
- A new address becomes the default when the user has no default, so a user's first address is their default.
  `addresses_one_default_per_user` allows at most one default per user.
- Deleting the default leaves the user without one until they pick another, or until a placement saves a new address.
  Nothing is promoted automatically; checkout pre-fills from the most recently used address meanwhile.

#### orders

```sql
CREATE TABLE orders (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  order_number          integer     NOT NULL DEFAULT nextval('order_number_seq'),
  user_id               text        NOT NULL,
  email                 text        NOT NULL,
  status                text        NOT NULL DEFAULT 'pending',
  idempotency_key       uuid,
  subtotal_cents        integer     NOT NULL,
  tax_cents             integer     NOT NULL,
  delivery_cents        integer     NOT NULL DEFAULT 0,
  total_cents           integer     NOT NULL,
  ship_name             text        NOT NULL,
  ship_line1            text        NOT NULL,
  ship_city             text        NOT NULL,
  ship_postcode         text        NOT NULL,
  ship_phone            text        NOT NULL,
  payment_method        text        NOT NULL,
  payment_last4         text,
  placed_at             timestamptz NOT NULL DEFAULT now(),
  estimated_delivery    date        NOT NULL,
  shipped_at            timestamptz,
  delivered_at          timestamptz,
  cancelled_at          timestamptz,
  stock_release_pending boolean     NOT NULL DEFAULT false,
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT orders_order_number_unique UNIQUE (order_number),
  CONSTRAINT orders_user_idempotency_key_unique UNIQUE (user_id, idempotency_key),
  CONSTRAINT orders_status_check
    CHECK (status IN ('pending', 'failed', 'processing', 'in-transit', 'delivered', 'cancelled')),
  CONSTRAINT orders_payment_method_check CHECK (payment_method IN ('card', 'upi', 'netbanking')),
  CONSTRAINT orders_payment_last4_format
    CHECK (payment_last4 IS NULL OR (payment_method = 'card' AND payment_last4 ~ '^[0-9]{4}$')),
  CONSTRAINT orders_email_length CHECK (char_length(email) BETWEEN 3 AND 254),
  CONSTRAINT orders_money_not_negative CHECK (subtotal_cents >= 0 AND tax_cents >= 0 AND delivery_cents >= 0),
  CONSTRAINT orders_total_adds_up CHECK (total_cents = subtotal_cents + tax_cents + delivery_cents),
  CONSTRAINT orders_ship_name_length CHECK (char_length(ship_name) BETWEEN 1 AND 80),
  CONSTRAINT orders_ship_line1_length CHECK (char_length(ship_line1) BETWEEN 1 AND 120),
  CONSTRAINT orders_ship_city_length CHECK (char_length(ship_city) BETWEEN 1 AND 60),
  CONSTRAINT orders_ship_postcode_length CHECK (char_length(ship_postcode) BETWEEN 1 AND 12),
  CONSTRAINT orders_ship_phone_length CHECK (char_length(ship_phone) BETWEEN 1 AND 24),
  CONSTRAINT orders_shipped_at_matches_status
    CHECK ((shipped_at IS NOT NULL) = (status IN ('in-transit', 'delivered'))),
  CONSTRAINT orders_delivered_at_matches_status CHECK ((delivered_at IS NOT NULL) = (status = 'delivered')),
  CONSTRAINT orders_cancelled_at_matches_status CHECK ((cancelled_at IS NOT NULL) = (status = 'cancelled')),
  CONSTRAINT orders_timestamps_in_order CHECK (
    (shipped_at IS NULL OR shipped_at >= placed_at)
    AND (delivered_at IS NULL OR delivered_at >= shipped_at)
    AND (cancelled_at IS NULL OR cancelled_at >= placed_at)
  ),
  CONSTRAINT orders_failed_has_no_key CHECK (status <> 'failed' OR idempotency_key IS NULL),
  CONSTRAINT orders_release_pending_status CHECK (NOT stock_release_pending OR status IN ('failed', 'cancelled'))
);

CREATE INDEX orders_user_placed_idx ON orders (user_id, placed_at);
CREATE INDEX orders_status_placed_idx ON orders (status, placed_at);
CREATE INDEX orders_release_pending_idx ON orders (id) WHERE stock_release_pending;
```

- `id` (UUID) is internal. Outside order-service it appears only as the reservation key sent to catalog-service. The
  public order id is `order_number` as a string (`"1002"`), which is web-kit's `Order.id`.
- `user_id` and `email` are copied from the session (`res.locals.user`), never from the request.
- `idempotency_key` is the checkout's `checkoutId`, sent as the `Idempotency-Key` header. In
  `orders_user_idempotency_key_unique` NULLs are distinct, so failed attempts (key set to NULL) and demo orders (no key)
  never collide, while a replay finds the order it placed or is resuming.
- The `ship_*` and `payment_*` columns are snapshots of the checkout. The display text ("Card ending 4242", "UPI",
  "Net banking") is built from them in code, as web-kit's `paymentSummary` does today. No card data is stored.
- `placed_at` is when the order row was inserted. `estimated_delivery` is the UTC date of `placed_at` plus 5 days,
  written at insert; it's the "arrives" date until `delivered_at` is set.
- `stock_release_pending` is true from the moment an order turns `failed` or `cancelled` until catalog-service confirms
  the release ([Placing an order](#placing-an-order)).
- The `*_matches_status` and `orders_timestamps_in_order` checks make impossible rows fail with 23514 instead of being
  stored: a delivered order without a delivery time, a shipped time on a processing order, a delivery before shipping.

#### order_items

```sql
CREATE TABLE order_items (
  id               uuid     PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         uuid     NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  position         smallint NOT NULL,
  product_id       integer  NOT NULL,
  name             text     NOT NULL,
  colour           text     NOT NULL DEFAULT '',
  qty              integer  NOT NULL,
  unit_price_cents integer  NOT NULL,
  CONSTRAINT order_items_order_position_unique UNIQUE (order_id, position),
  CONSTRAINT order_items_order_product_colour_unique UNIQUE (order_id, product_id, colour),
  CONSTRAINT order_items_id_order_unique UNIQUE (id, order_id),
  CONSTRAINT order_items_position_not_negative CHECK (position >= 0),
  CONSTRAINT order_items_name_length CHECK (char_length(name) BETWEEN 1 AND 200),
  CONSTRAINT order_items_colour_length CHECK (char_length(colour) <= 40),
  CONSTRAINT order_items_qty_range CHECK (qty BETWEEN 1 AND 10),
  CONSTRAINT order_items_unit_price_range CHECK (unit_price_cents BETWEEN 1 AND 1000000)
);
```

- `id` is exposed as web-kit's `OrderItem.id`. The return form's value is `<orderNumber>:<orderItemId>`.
- `position` is the line's index in the cart at placement (0-based); items are read `ORDER BY position`.
- `product_id`, `name`, `colour` and `unit_price_cents` are snapshots taken at placement. `colour` follows the cart's
  `''` convention.
- `order_items_order_product_colour_unique` mirrors the cart's primary key: one line per product and colour.
- `order_items_id_order_unique` exists only as the target of `returns_order_item_fk`.

#### order_events

```sql
CREATE TABLE order_events (
  id       bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id uuid        NOT NULL REFERENCES orders (id) ON DELETE CASCADE,
  status   text        NOT NULL,
  actor    text        NOT NULL,
  actor_id text,
  note     text,
  at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT order_events_status_check
    CHECK (status IN ('pending', 'failed', 'processing', 'in-transit', 'delivered', 'cancelled')),
  CONSTRAINT order_events_actor_check CHECK (actor IN ('user', 'admin', 'system')),
  CONSTRAINT order_events_actor_id_matches_actor CHECK ((actor_id IS NULL) = (actor = 'system')),
  CONSTRAINT order_events_note_length CHECK (note IS NULL OR char_length(note) <= 500)
);

CREATE INDEX order_events_order_at_idx ON order_events (order_id, at);
```

- One row per transition: `status` is the status the order moved to, and `at` is when.
- `actor_id` is the Better Auth id of the shopper (`user`) or admin (`admin`) who acted, and NULL for `system`.
- `note` holds the admin's optional note, or the reason for a system transition ([Events](#events)).

#### returns

```sql
CREATE TABLE returns (
  id            uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  return_number integer     NOT NULL DEFAULT nextval('return_number_seq'),
  order_id      uuid        NOT NULL REFERENCES orders (id),
  order_item_id uuid        NOT NULL,
  user_id       text        NOT NULL,
  qty           integer     NOT NULL,
  reason        text        NOT NULL,
  refund_method text        NOT NULL,
  refund_cents  integer     NOT NULL,
  status        text        NOT NULL DEFAULT 'requested',
  requested_at  timestamptz NOT NULL DEFAULT now(),
  approved_at   timestamptz,
  rejected_at   timestamptz,
  received_at   timestamptz,
  refunded_at   timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT returns_return_number_unique UNIQUE (return_number),
  CONSTRAINT returns_order_item_fk FOREIGN KEY (order_item_id, order_id) REFERENCES order_items (id, order_id),
  CONSTRAINT returns_status_check CHECK (status IN ('requested', 'approved', 'rejected', 'received', 'refunded')),
  CONSTRAINT returns_reason_check
    CHECK (reason IN ('changed_mind', 'damaged', 'not_as_described', 'wrong_item', 'doesnt_fit')),
  CONSTRAINT returns_refund_method_check CHECK (refund_method IN ('original', 'credit')),
  CONSTRAINT returns_qty_range CHECK (qty BETWEEN 1 AND 10),
  CONSTRAINT returns_refund_not_negative CHECK (refund_cents >= 0),
  CONSTRAINT returns_approved_at_matches_status
    CHECK ((approved_at IS NOT NULL) = (status IN ('approved', 'received', 'refunded'))),
  CONSTRAINT returns_rejected_at_matches_status CHECK ((rejected_at IS NOT NULL) = (status = 'rejected')),
  CONSTRAINT returns_received_at_matches_status
    CHECK ((received_at IS NOT NULL) = (status IN ('received', 'refunded'))),
  CONSTRAINT returns_refunded_at_matches_status CHECK ((refunded_at IS NOT NULL) = (status = 'refunded')),
  CONSTRAINT returns_timestamps_in_order CHECK (
    (approved_at IS NULL OR approved_at >= requested_at)
    AND (rejected_at IS NULL OR rejected_at >= requested_at)
    AND (received_at IS NULL OR received_at >= approved_at)
    AND (refunded_at IS NULL OR refunded_at >= received_at)
  )
);

CREATE UNIQUE INDEX returns_one_open_per_item ON returns (order_item_id) WHERE status <> 'rejected';
CREATE INDEX returns_user_requested_idx ON returns (user_id, requested_at);
CREATE INDEX returns_status_requested_idx ON returns (status, requested_at);
```

- One return covers one order item at its full quantity, as the return form already assumes. `qty` is copied from the
  item. There's no `return_items` table.
- `returns_order_item_fk` guarantees the item belongs to the order.
- `returns_one_open_per_item` allows one return per item unless earlier ones were rejected. Two concurrent requests for
  the same item can't both succeed: the second gets 23505, which `POST /returns` maps to 409 `already_returned`. A
  rejection frees the item again (still within the 30-day window).
- `user_id` is copied from the order, so "my returns" needs no join for scoping.
- `refund_cents` is fixed when the return is requested ([Money](#money)).
- Returns never restock. If a returned item can be sold again, an admin applies a stock delta in catalog-service.

| `reason` | Form label |
|---|---|
| `changed_mind` | Changed my mind |
| `damaged` | Arrived damaged or faulty |
| `not_as_described` | Not as described |
| `wrong_item` | Wrong item sent |
| `doesnt_fit` | Doesn't fit |

#### return_events

```sql
CREATE TABLE return_events (
  id        bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  return_id uuid        NOT NULL REFERENCES returns (id) ON DELETE CASCADE,
  status    text        NOT NULL,
  actor     text        NOT NULL,
  actor_id  text,
  note      text,
  at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT return_events_status_check
    CHECK (status IN ('requested', 'approved', 'rejected', 'received', 'refunded')),
  CONSTRAINT return_events_actor_check CHECK (actor IN ('user', 'admin', 'system')),
  CONSTRAINT return_events_actor_id_matches_actor CHECK ((actor_id IS NULL) = (actor = 'system')),
  CONSTRAINT return_events_note_length CHECK (note IS NULL OR char_length(note) <= 500)
);

CREATE INDEX return_events_return_at_idx ON return_events (return_id, at);
```

The same shape and rules as `order_events`.

### order_db indexes

The `(…, placed_at)` and `(…, requested_at)` indexes are ascending; PostgreSQL scans them backwards for
`ORDER BY placed_at DESC`. (Declaring them with `.desc()` in Drizzle would make drizzle-kit write `DESC NULLS LAST`,
which doesn't match the `NULLS FIRST` order that a plain `ORDER BY … DESC` asks for.)

| Index | Columns | Serves |
|---|---|---|
| `cart_items_pkey` | `(user_id, product_id, colour)` | every cart read and write (`WHERE user_id = $me`); the upsert target |
| `wishlist_items_pkey` | `(user_id, product_id)` | wishlist reads, the count check, `PUT` and `DELETE` |
| `addresses_pkey` | `id` | `PATCH` and `DELETE /addresses/:id` (with `AND user_id = $me`) |
| `addresses_dedupe_unique` | `(user_id, lower(name), lower(line1), lower(postcode))` | the ship-to upsert target; `GET /addresses` through its leading `user_id` |
| `addresses_one_default_per_user` | `(user_id) WHERE is_default` | one default per user; finding it |
| `orders_pkey` | `id` | the saga, the reconciler and releases, by order UUID |
| `orders_order_number_unique` | `order_number` | `GET /:orderNumber`, admin detail and status changes, `POST /track`, `POST /returns` |
| `orders_user_idempotency_key_unique` | `(user_id, idempotency_key)` | place-order's replay lookup; a concurrent duplicate insert fails here |
| `orders_user_placed_idx` | `(user_id, placed_at)` | `GET /` (mine, newest first) and its total; returns eligibility |
| `orders_status_placed_idx` | `(status, placed_at)` | admin list by status; the reconciler's `pending` scan; stats per status |
| `orders_release_pending_idx` | `(id) WHERE stock_release_pending` | the reconciler's release retries |
| `order_items_pkey` | `id` | `POST /returns` (the item by id) |
| `order_items_order_position_unique` | `(order_id, position)` | an order's items in order (`WHERE order_id = ANY(…) ORDER BY order_id, position`) |
| `order_items_order_product_colour_unique` | `(order_id, product_id, colour)` | one line per product and colour; deleting the ordered cart lines |
| `order_items_id_order_unique` | `(id, order_id)` | target of `returns_order_item_fk` |
| `order_events_order_at_idx` | `(order_id, at)` | an order's history |
| `returns_pkey` | `id` | `POST /admin/returns/:id/status` |
| `returns_return_number_unique` | `return_number` | unique `R` numbers |
| `returns_one_open_per_item` | `(order_item_id) WHERE status <> 'rejected'` | one open return per item; the eligibility `NOT EXISTS` |
| `returns_user_requested_idx` | `(user_id, requested_at)` | `GET /returns` (mine, newest first) |
| `returns_status_requested_idx` | `(status, requested_at)` | admin returns list by status; stats |
| `return_events_return_at_idx` | `(return_id, at)` | a return's history |

### order_db read and write queries

**Visible orders.** `pending` and `failed` are internal. Every read of orders (mine, detail, `POST /track`, the admin
list and detail, stats, returns eligibility) carries `status IN ('processing', 'in-transit', 'delivered', 'cancelled')`
in its `WHERE`, through one shared condition built from `VISIBLE_ORDER_STATUSES` ([Drizzle mapping](#drizzle-mapping)).
Admin transitions start only from visible statuses, so they can't touch `pending` or `failed` orders either.

| Read | Query |
|---|---|
| cart | `SELECT product_id, colour, qty FROM cart_items WHERE user_id = $me ORDER BY added_at, product_id, colour` |
| wishlist | `SELECT product_id, added_at FROM wishlist_items WHERE user_id = $me ORDER BY added_at, product_id` |
| addresses | `SELECT … FROM addresses WHERE user_id = $me ORDER BY is_default DESC, last_used_at DESC, id` |
| my orders | `… WHERE user_id = $me AND <visible> ORDER BY placed_at DESC, order_number DESC LIMIT $1 OFFSET $2`, then the items of those orders |
| order detail | `… WHERE order_number = $n AND user_id = $me AND <visible>` |
| track | `… WHERE order_number = $n AND lower(email) = lower($email) AND <visible>` |
| my returns | `returns` joined to `orders` and `order_items`, `WHERE returns.user_id = $me ORDER BY requested_at DESC, return_number DESC` |
| admin orders | `… WHERE <visible> [AND status = $status] ORDER BY placed_at DESC, order_number DESC`; `q` matches the order number exactly or the email with `strpos(lower(email), lower($q)) > 0` |
| admin returns | `… [WHERE status = $status] ORDER BY requested_at DESC, return_number DESC` |

Returns eligibility, used by `GET /returns/eligible` and repeated inside `POST /returns`:

```sql
SELECT o.order_number, o.delivered_at, i.*
FROM orders o
JOIN order_items i ON i.order_id = o.id
WHERE o.user_id = $me
  AND o.status = 'delivered'
  AND o.delivered_at > now() - interval '30 days'
  AND NOT EXISTS (SELECT 1 FROM returns r WHERE r.order_item_id = i.id AND r.status <> 'rejected')
ORDER BY o.delivered_at DESC, o.order_number DESC, i.position;
```

**Cart writes.**

```sql
-- POST /cart/items (addToCart, buyAgain): add to the line, capped at 10.
INSERT INTO cart_items (user_id, product_id, colour, qty, added_at)
VALUES ($me, $productId, $colour, $qty, now() + $i * interval '1 microsecond'), …
ON CONFLICT (user_id, product_id, colour)
DO UPDATE SET qty = LEAST(10, cart_items.qty + EXCLUDED.qty);

-- POST /cart/merge (the zone proxy's guest-cart merge): max of account and guest, so a repeat changes nothing.
INSERT INTO cart_items (user_id, product_id, colour, qty, added_at)
VALUES ($me, $productId, $colour, $guestQty, now() + $i * interval '1 microsecond'), …
ON CONFLICT (user_id, product_id, colour)
DO UPDATE SET qty = LEAST(10, GREATEST(cart_items.qty, EXCLUDED.qty));

-- PUT /cart/items: set a line's quantity (1-10), or remove it (0). It never creates a line; 0 rows changes nothing.
UPDATE cart_items SET qty = $qty WHERE user_id = $me AND product_id = $productId AND colour = $colour;
DELETE FROM cart_items WHERE user_id = $me AND product_id = $productId AND colour = $colour;
```

The merge runs in one transaction: read the account's lines, apply every guest line that matches one, and append new
lines while the cart has fewer than 50. Lines for products that aren't active (from the catalog batch call) are
reported in `dropped[]` as `unavailable`, and new lines with no room as `cart_full`. Appended lines get later
`added_at` values than the account's existing lines, so they follow them in the guest cookie's order.

**Wishlist writes** are idempotent: `INSERT … ON CONFLICT (user_id, product_id) DO NOTHING` after the 100-item check,
and `DELETE … WHERE user_id = $me AND product_id = $productId`.

**Address writes.**

```sql
-- Inside place-order's promote transaction, in a savepoint (a Drizzle nested transaction).
INSERT INTO addresses (user_id, name, line1, city, postcode, phone, is_default, last_used_at)
VALUES ($me, $name, $line1, $city, $postcode, $phone,
        NOT EXISTS (SELECT 1 FROM addresses WHERE user_id = $me AND is_default), now())
ON CONFLICT (user_id, lower(name), lower(line1), lower(postcode))
DO UPDATE SET city = EXCLUDED.city, phone = EXCLUDED.phone, last_used_at = EXCLUDED.last_used_at;

-- PATCH /addresses/:id {isDefault: true}: one transaction, clear first, then set.
UPDATE addresses SET is_default = false WHERE user_id = $me AND is_default AND id <> $id;
UPDATE addresses SET is_default = true WHERE id = $id AND user_id = $me;     -- 0 rows: roll back, 404

-- DELETE /addresses/:id
DELETE FROM addresses WHERE id = $id AND user_id = $me;                      -- 0 rows: 404
```

- The address book never fails a placement. On any error in the upsert, roll back to the savepoint, log a warning
  (without the address) and commit the rest. The realistic case is two first orders by one user racing for
  `addresses_one_default_per_user` (23505): both orders are placed, and the second one's address isn't saved.
- The upsert matches an existing address case-insensitively on name, line 1 and postcode. It refreshes `city`, `phone`
  and `last_used_at`, keeps the stored spelling of the matched fields, and never changes `is_default`.
- The default is cleared before the new one is set, because unique indexes are checked row by row.

**Return insert.** Eligibility and ownership are checked in the insert itself, so there is no read-then-insert race:

```sql
INSERT INTO returns (order_id, order_item_id, user_id, qty, reason, refund_method, refund_cents)
SELECT o.id, i.id, o.user_id, i.qty, $reason, $refundMethod,
       i.unit_price_cents * i.qty + round(i.unit_price_cents * i.qty * 8 / 100.0)::int
FROM orders o
JOIN order_items i ON i.order_id = o.id
WHERE o.order_number = $orderNumber
  AND o.user_id = $me
  AND i.id = $orderItemId
  AND o.status = 'delivered'
  AND o.delivered_at > now() - interval '30 days'
RETURNING id, return_number;
```

- One row inserted: write the `requested` event in the same transaction.
- No row: the order or item isn't the caller's (404), or it isn't eligible (409 `not_eligible`). A follow-up read
  tells them apart.
- 23505 on `returns_one_open_per_item`: 409 `already_returned`.

## Statuses and transitions

### Status values

| Column | Values | Notes |
|---|---|---|
| `products.status` | `draft`, `active`, `archived` | set directly by admins; no transition table |
| `stock_reservations.status` | `reserved`, `released` | `reserved → released` once |
| `orders.status`, `order_events.status` | `pending`, `failed`, `processing`, `in-transit`, `delivered`, `cancelled` | `pending` and `failed` are internal and filtered out of every read |
| `returns.status`, `return_events.status` | `requested`, `approved`, `rejected`, `received`, `refunded` | |
| `order_events.actor`, `return_events.actor` | `user`, `admin`, `system` | |
| `returns.reason` | `changed_mind`, `damaged`, `not_as_described`, `wrong_item`, `doesnt_fit` | labels in [returns](#returns) |
| `returns.refund_method` | `original`, `credit` | |
| `orders.payment_method` | `card`, `upi`, `netbanking` | |

### Order transitions

Transitions only move forward. Nothing else is allowed: no going back, no cancelling an order once it's in transit, no
customer cancel route.

| From | To | Who | The statement also sets | Event (actor) | Then |
|---|---|---|---|---|---|
| (insert) | `pending` | place-order, for the signed-in shopper | `placed_at`, `estimated_delivery`, `idempotency_key` | none | items inserted in the same transaction |
| `pending` | `processing` | place-order, after catalog-service reserved the stock | — | `processing` (user) | same transaction: ordered cart lines deleted, ship-to address upserted |
| `pending` | `failed` | place-order on a 409 from catalog-service; the reconciler after 5 minutes | `idempotency_key = NULL`, `stock_release_pending = true` | `failed` (system), note = the reason | release, then clear `stock_release_pending` |
| `processing` | `in-transit` | admin | `shipped_at` | `in-transit` (admin) | — |
| `in-transit` | `delivered` | admin | `delivered_at` | `delivered` (admin) | the 30-day return window opens |
| `processing` | `cancelled` | admin only | `cancelled_at`, `stock_release_pending = true` | `cancelled` (admin) | release, then clear `stock_release_pending` |

`pending → failed` sets `stock_release_pending` as cancel does, so a release that fails (catalog-service down) is
retried by the reconciler instead of leaving stock reserved for a dead order.

```mermaid
stateDiagram-v2
    [*] --> pending: place-order inserts
    pending --> processing: stock reserved
    pending --> failed: catalog 409, or pending for 5 min
    processing --> in_transit: admin
    in_transit --> delivered: admin
    processing --> cancelled: admin
```

(`in_transit` in the diagram is the status `in-transit`; Mermaid state names can't contain hyphens.)

### Return transitions

| From | To | Who | The statement also sets | Event (actor) |
|---|---|---|---|---|
| (insert) | `requested` | the shopper, `POST /returns` | `requested_at`, `qty`, `refund_cents` | `requested` (user) |
| `requested` | `approved` | admin | `approved_at` | `approved` (admin) |
| `requested` | `rejected` | admin | `rejected_at` | `rejected` (admin); the item can be returned again |
| `approved` | `received` | admin | `received_at` | `received` (admin) |
| `received` | `refunded` | admin | `refunded_at` | `refunded` (admin) |

### Conditional updates

Every transition is one conditional `UPDATE` plus its event, atomically. A data-modifying CTE makes them a single
statement:

```sql
WITH moved AS (
  UPDATE orders
  SET status = 'in-transit', shipped_at = now(), updated_at = now()
  WHERE order_number = $orderNumber AND status = 'processing'
  RETURNING id
)
INSERT INTO order_events (order_id, status, actor, actor_id, note)
SELECT id, 'in-transit', 'admin', $adminId, $note FROM moved
RETURNING order_id;
```

- The target status comes from the request; the `from` status and the timestamp column come from a fixed map
  (`ORDER_TRANSITIONS`, `RETURN_TRANSITIONS` in [Drizzle mapping](#drizzle-mapping)). A target outside the map fails
  validation (400 `validation_failed`).
- **0 rows:** read the row again. Not found among visible orders (or returns) → 404 `not_found`. Found → 409
  `invalid_transition`; it's in another status, perhaps because a concurrent request moved it first.
- Under `READ COMMITTED` the `WHERE status = $from` is re-checked after any row lock wait, so two admins can't both
  apply the same transition, and no transition can skip a step.
- Return transitions are the same statement against `returns` and `return_events`, keyed by `returns.id`.

### Events

- Every transition writes exactly one event row in the same statement or transaction as the status change, with
  `status` = the new status. The `pending` insert writes no event; an order's history starts with `processing` or
  `failed`.
- `actor` is `user` for the shopper's own actions (placing an order, requesting a return), `admin` for admin actions,
  and `system` for decisions the service made. `actor_id` is the acting user's id, NULL for `system`.
- System `failed` events put the reason in `note`: the catalog's 409 code (`out_of_stock`, `unavailable`,
  `price_changed`, `reservation_released`) or `expired` (the reconciler). Admin events carry the admin's note, if any
  (at most 500 characters).
- Demo orders write `system` events with the note `demo`, dated at the backdated times ([Demo orders](#demo-orders)).
- Events are an audit trail: kept forever, never updated. Events of `pending` and `failed` orders are never returned.

## Placing an order

What each step of the place-order saga reads and writes. The request and response shapes, and the full error list, are
in [api.md](api.md#the-place-order-saga), whose steps have the same numbers. order-service is the only coordinator and
the order row is the source of truth. No `order_db` transaction, and no pooled connection, is held while order-service
waits for catalog-service.

```mermaid
flowchart TD
    A["1. look up user_id + Idempotency-Key"] -->|visible order| R["200: the placed order (replay)"]
    A -->|pending order| C
    A -->|none| B["2-3. price the cart via the catalog batch call;<br/>insert pending order + items"]
    B --> C["4. PUT /internal/stock/reservations/:orderId"]
    C -->|2xx| D["5. promote: processing, event,<br/>delete ordered cart lines, upsert address"]
    C -->|409| F["6. fail: failed, key NULL, release pending;<br/>then release"]
    C -->|timeout or 5xx| P["7. stays pending: 503 busy;<br/>a retry with the same key resumes at 4"]
```

1. **Replay lookup.** `SELECT id, order_number, status FROM orders WHERE user_id = $me AND idempotency_key = $key`.
   A visible order is a replay and gets the placed order back. A `pending` order resumes at step 4. No row continues
   at step 2. Failed attempts have a NULL key, so they never match.
2. **Price.** Read the caller's `cart_items`, price them with the catalog batch call, and compare with
   `expectedTotalCents`. An empty cart, a blocked line (409 `unavailable`) or a different total (409 `price_changed`)
   writes nothing.
3. **Insert**, in one transaction: the order (`status` defaults to `pending`; `placed_at` = now; `estimated_delivery` =
   the UTC date of `placed_at` plus 5 days) and its items in cart order, with the names and prices from the batch
   response. A 23505 on `orders_user_idempotency_key_unique` means a concurrent request with the same key inserted
   first: go back to step 1 and resume. It is never a 409 to the client.
4. **Reserve.** `PUT /internal/stock/reservations/:orderId` with the order's lines, rebuilt from `order_items` on a
   resume ([Stock reservations](#stock-reservations)).
5. **Promote**, on a 2xx, in one transaction:

   ```sql
   UPDATE orders SET status = 'processing', updated_at = now()
   WHERE id = $orderId AND status = 'pending'
   RETURNING id;                                         -- 0 rows: roll back, see below
   INSERT INTO order_events (order_id, status, actor, actor_id) VALUES ($orderId, 'processing', 'user', $me);
   DELETE FROM cart_items c USING order_items i
   WHERE i.order_id = $orderId AND c.user_id = $me AND c.product_id = i.product_id AND c.colour = i.colour;
   -- then the ship-to address upsert, in a savepoint (order_db read and write queries)
   ```

   If the `UPDATE` matches no row, roll back without touching the cart or the address book and read the order again.
   `processing`: a concurrent request with the same key promoted it, so answer as a replay. `failed`: the reconciler
   failed it first and is releasing its stock, so answer 503 `busy`; the shopper's retry finds no order under the key
   and places a new one.
6. **On a 409** from the reserve call:

   ```sql
   WITH failed AS (
     UPDATE orders
     SET status = 'failed', idempotency_key = NULL, stock_release_pending = true, updated_at = now()
     WHERE id = $orderId AND status = 'pending'
     RETURNING id
   )
   INSERT INTO order_events (order_id, status, actor, note)
   SELECT id, 'failed', 'system', $reason FROM failed;
   ```

   Then call `POST /internal/stock/reservations/:orderId/release`, and on a 2xx run
   `UPDATE orders SET stock_release_pending = false, updated_at = now() WHERE id = $orderId AND stock_release_pending`.
   The client gets the matching 409 (`out_of_stock`, `unavailable` or `price_changed`). For 409
   `reservation_released` (the reconciler already failed and released this attempt) it gets 503 `busy`, and its retry
   starts a fresh attempt.
7. **On a timeout or 5xx**, write nothing: the order stays `pending` and the client gets 503 `busy`. A retry with the
   same key resumes at step 4, and the reserve call returns its stored outcome if the first attempt did reserve.

**Reconciler.** order-service runs it once at startup, after migrations, and then every 60 seconds:

```sql
-- Fail abandoned placements.
WITH failed AS (
  UPDATE orders
  SET status = 'failed', idempotency_key = NULL, stock_release_pending = true, updated_at = now()
  WHERE status = 'pending' AND placed_at < now() - interval '5 minutes'
  RETURNING id
)
INSERT INTO order_events (order_id, status, actor, note)
SELECT id, 'failed', 'system', 'expired' FROM failed;

-- Retry releases, oldest first, at most 50 per pass. This covers failed placements and admin cancels alike.
SELECT id FROM orders WHERE stock_release_pending ORDER BY placed_at LIMIT 50;
-- For each: POST ${CATALOG_INTERNAL_URL}/internal/stock/reservations/:id/release; on a 2xx clear the flag as in step 6.
```

Two reconcilers running at once (two containers overlapping) are harmless: every `UPDATE` is conditional and release is
idempotent.

**Admin cancel** is the conditional update from [Conditional updates](#conditional-updates) with
`SET status = 'cancelled', cancelled_at = now(), stock_release_pending = true, updated_at = now()` and
`WHERE … AND status = 'processing'`. After it commits, order-service calls release and clears the flag on a 2xx. If the
release fails, the reconciler retries it.

## Stock reservations

Stock is reserved when the order is placed and stays reserved for good: a `reserved` reservation means the units
belong to a live order. There is no commit step, no expiry and no sweeper. A failed or cancelled order releases its
reservation, which puts the units back once.

```mermaid
stateDiagram-v2
    [*] --> reserved: reserve (stock decremented)
    [*] --> released: release with no reservation (tombstone)
    reserved --> released: release (stock added back once)
```

### Invariants

1. **No oversell.** Every decrement is conditional (`stock >= qty`) on rows locked `FOR UPDATE`, and
   `products_stock_not_negative` backs it up. The admin delta is conditional too (`stock + delta >= 0`).
2. **Reserve is idempotent per order.** There is at most one header per `order_id`. A repeat returns the stored
   outcome and changes no stock.
3. **Release restocks exactly once.** Only the transaction that flips `reserved` to `released` adds quantities back.
   A second release finds nothing to flip and changes nothing.
4. **A release always leaves a header.** With no reservation, release inserts a tombstone (`released`, no items), so a
   late reserve for that order is refused with 409 `reservation_released` and decrements nothing.
5. **One lock order.** Any transaction that changes several products' stock locks them first with
   `SELECT … ORDER BY id FOR UPDATE`, after taking its own reservation header. Reserve and release both do, so
   concurrent reservations and releases can't deadlock each other. The admin delta changes one row.
6. **Conservation** (the test invariant): for every product, `stock` plus the quantities in its `reserved`
   reservations changes only through admin stock deltas. B2's concurrency tests check it after racing reserves and
   releases.

### Reserve

`PUT /internal/stock/reservations/:orderId` with `X-Internal-Token` and `{lines: [{productId, qty, unitPriceCents}]}`.
One transaction:

```sql
INSERT INTO stock_reservations (order_id, status) VALUES ($orderId, 'reserved')
ON CONFLICT (order_id) DO NOTHING
RETURNING order_id;
-- No row: a header already exists (a concurrent reserve for the same order waits here until the first commits).
-- Commit and read it: 'reserved' -> 200 with its stored lines; 'released' -> 409 reservation_released.

SELECT id, status, price_cents, stock FROM products
WHERE id = ANY($productIds)
ORDER BY id
FOR UPDATE;
-- With the quantities summed per product, check every product and collect the problems:
--   missing or status <> 'active'            -> unavailable    {lines: [{productId}]}
--   price_cents <> the line's unitPriceCents -> price_changed  {lines: [{productId, priceCents}]}
--   stock < qty                              -> out_of_stock   {lines: [{productId, available: stock}]}
-- If anything was collected: roll back (the header goes too) and answer 409 with the first code in that order,
-- listing every offending line for it.

UPDATE products SET stock = stock - $qty, updated_at = now()
WHERE id = $productId AND stock >= $qty;    -- per product, in id order; 0 rows -> roll back, 409 out_of_stock

INSERT INTO stock_reservation_items (order_id, product_id, qty)
VALUES ($orderId, $productId, $qty), …;
```

A rolled-back reserve leaves no header, so the order's next step (fail, then release) writes a tombstone.

### Release

`POST /internal/stock/reservations/:orderId/release`. One transaction, answering 200 whatever state the reservation is
in (api.md reports `restocked: true` only when this call put stock back):

```sql
INSERT INTO stock_reservations (order_id, status, released_at) VALUES ($orderId, 'released', now())
ON CONFLICT (order_id) DO NOTHING
RETURNING order_id;
-- A row: there was no reservation; the tombstone is written. Commit.

UPDATE stock_reservations SET status = 'released', released_at = now()
WHERE order_id = $orderId AND status = 'reserved'
RETURNING order_id;
-- No row: already released. Commit.

SELECT p.id FROM products p
JOIN stock_reservation_items i ON i.product_id = p.id
WHERE i.order_id = $orderId
ORDER BY p.id
FOR UPDATE OF p;

UPDATE products p SET stock = p.stock + i.qty, updated_at = now()
FROM stock_reservation_items i
WHERE i.order_id = $orderId AND p.id = i.product_id;
```

The items stay in place after a release, as the record of what was given back.

### Admin stock delta

`POST /admin/products/:id/stock {delta, note}` is the only manual way to change stock, so a restock or a correction
can't overwrite units that reservations took in the meantime:

```sql
UPDATE products SET stock = stock + $delta, updated_at = now()
WHERE id = $id AND stock + $delta >= 0
RETURNING stock;
-- 0 rows: no such product (404), or the result would be negative (409; api.md has the body)
```

There is no stock-movement table. catalog-service logs each adjustment (product id, delta, resulting stock, note,
admin id); reservations and releases are recorded in `stock_reservations`.

## Money

- Every amount is `integer` cents, in columns ending `_cents` (`…Cents` in the API). The currency is always USD, so
  there is no currency column.
- A line total is `unit_price_cents × qty`, and `subtotal_cents` is the sum of the order's line totals.
- `tax_cents = Math.round(subtotal_cents * 8 / 100)`. The exact value never ends in half a cent (8 × n mod 100 is a
  multiple of 4, never 50), so JavaScript's `Math.round` and SQL's `round()` agree, and today's totals come out the
  same: a $266.00 subtotal gives 2,128 cents of tax, as Phase 1's $21.28.
- `delivery_cents` is 0. `total_cents = subtotal_cents + tax_cents + delivery_cents`, enforced by
  `orders_total_adds_up`.
- `refund_cents = unit_price_cents * qty + Math.round(unit_price_cents * qty * 8 / 100)` for the returned line. Tax
  rounded per line can differ from the order's tax by a cent; that's accepted.
- Prices are captured, never looked up again: `order_items.unit_price_cents` is the catalog price at placement, and the
  reservation checks it against `products.price_cents`. A later price change never alters an order.
- Range: a price is at most 1,000,000 cents, a line at most 10 units and a cart at most 50 lines, so a subtotal is at
  most 500,000,000 cents and a total at most 540,000,000, below `integer`'s 2,147,483,647. Sums across orders (admin
  stats) come back from `sum()` as `bigint`, which node-postgres returns as a string; convert with `Number()`.
- `estimated_delivery` is the UTC calendar date of `placed_at` plus 5 days, matching web-kit's `addDays`, which also
  works in UTC.

## Cross-database ids and snapshots

| Id | Defined in | Type | Used in | Rules |
|---|---|---|---|---|
| user id | `auth_db`, Better Auth's `user.id` | `text`; Better Auth's default generator makes 32 characters from `[A-Za-z0-9]` | `user_id` in `cart_items`, `wishlist_items`, `addresses`, `orders`, `returns`; `actor_id` in both event tables | Taken only from `res.locals.user.id`. No foreign key, and no length or format CHECK: the format belongs to Better Auth |
| product id | `catalog_db.products.id` | `integer` | `product_id` in `cart_items`, `wishlist_items`, `order_items` | Exposed as a string. order-service checks existence and status through catalog calls; no foreign key |
| order UUID | `order_db.orders.id` | `uuid` | `catalog_db.stock_reservations.order_id` | Never shown to users; the reservation key |
| order number | `orders.order_number` | `integer` | URLs, `POST /track`, the return form, admin routes | Exposed as a string; web-kit's `Order.id` |
| order item id | `order_items.id` | `uuid` | `returns.order_item_id`; the return form value `<orderNumber>:<orderItemId>` | web-kit's `OrderItem.id` |
| return id and number | `returns.id`, `returns.return_number` | `uuid`, `integer` | admin routes use the id; the UI shows `R` + number | |
| address id | `addresses.id` | `uuid` | `PATCH` and `DELETE /addresses/:id` | |

- **Snapshots.** An order copies the email, the ship-to address and the payment method; each item copies the product's
  name, colour and unit price. Editing or archiving a product, or removing a colour, never changes a past order, and
  order pages render from the snapshot (web-kit's `shortName` works on the item name).
- **Deleted users.** Removing a user in auth-service leaves their `order_db` rows in place. Their orders stay as
  business records (admin views show the snapshotted email); their cart, wishlist and addresses are no longer
  reachable. There is no cleanup job.
- **Ownership.** Every by-id statement carries `AND user_id = $me` in the same SQL statement, and a row the caller
  doesn't own looks exactly like a missing one (404). The rule and its tests are in [api.md](api.md).

## Drizzle mapping

Versions: drizzle-orm 0.45.4, drizzle-kit 0.31.11, pg 8.23.1 (exact pins in each service's `package.json`). Each
service keeps `src/db/client.ts`, writes `src/db/schema.ts` to match this page, and adds `src/db/statuses.ts` for the
value lists that the schema, the zod request schemas and the code share.

```ts
// services/order-service/src/db/statuses.ts
export const ORDER_STATUSES = ["pending", "failed", "processing", "in-transit", "delivered", "cancelled"] as const;
export const VISIBLE_ORDER_STATUSES = ["processing", "in-transit", "delivered", "cancelled"] as const;
export const RETURN_STATUSES = ["requested", "approved", "rejected", "received", "refunded"] as const;
export const RETURN_REASONS = ["changed_mind", "damaged", "not_as_described", "wrong_item", "doesnt_fit"] as const;
export const REFUND_METHODS = ["original", "credit"] as const;
export const PAYMENT_METHODS = ["card", "upi", "netbanking"] as const;
export const EVENT_ACTORS = ["user", "admin", "system"] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];
export type ReturnStatus = (typeof RETURN_STATUSES)[number];

/** Admin order transitions: target status -> the only status it may start from, and the timestamp it sets. */
export const ORDER_TRANSITIONS = {
  "in-transit": { from: "processing", stamp: "shipped_at" },
  delivered: { from: "in-transit", stamp: "delivered_at" },
  cancelled: { from: "processing", stamp: "cancelled_at" },
} as const satisfies Partial<Record<OrderStatus, { from: OrderStatus; stamp: string }>>;

export const RETURN_TRANSITIONS = {
  approved: { from: "requested", stamp: "approved_at" },
  rejected: { from: "requested", stamp: "rejected_at" },
  received: { from: "approved", stamp: "received_at" },
  refunded: { from: "received", stamp: "refunded_at" },
} as const satisfies Partial<Record<ReturnStatus, { from: ReturnStatus; stamp: string }>>;
```

catalog-service's `statuses.ts` holds `PRODUCT_STATUSES = ["draft", "active", "archived"]`,
`RESERVATION_STATUSES = ["reserved", "released"]` and `LOW_STOCK_THRESHOLD = 5`. Request schemas use these arrays
(`z.enum(VISIBLE_ORDER_STATUSES)` for a status filter, so `pending` and `failed` can't even be asked for).

### Statuses are text with CHECK, not pgEnum

- Drizzle's migrator applies every pending migration in **one transaction**, and PostgreSQL won't let a transaction
  use an enum value that the same transaction added (`ALTER TYPE … ADD VALUE`: the value can't be used until the
  transaction commits). A deploy that brings a new status and a migration or seed row using it would fail.
- Enum values can't be removed without recreating the type. A CHECK is dropped and added again; when the value array
  changes, drizzle-kit generates exactly that (`DROP CONSTRAINT` + `ADD CONSTRAINT`), and the new value is usable at
  once.
- `text("status", { enum: ORDER_STATUSES })` only narrows the TypeScript type. `check()` is the database guard:

```ts
import { sql, type SQL } from "drizzle-orm";
import { check, type AnyPgColumn } from "drizzle-orm/pg-core";

/** `<column> IN ('a', 'b')` for a CHECK. The values are compile-time constants, never user input. */
export const inList = (column: AnyPgColumn, values: readonly string[]): SQL =>
  sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(", "))})`;

// in the orders table:
//   status: text("status", { enum: ORDER_STATUSES }).notNull().default("pending"),
//   ...
//   check("orders_status_check", inList(t.status, ORDER_STATUSES)),
```

### Columns, keys and indexes

| Need | Drizzle (0.45.4) | Generated SQL |
|---|---|---|
| identity id | `integer("id").primaryKey().generatedAlwaysAsIdentity()` | `GENERATED ALWAYS AS IDENTITY`; explicit ids need `OVERRIDING SYSTEM VALUE` |
| event id | `bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity()` | `bigint` identity, read as a JS number |
| uuid key | `uuid("id").primaryKey().defaultRandom()` | `DEFAULT gen_random_uuid()` (built in since PostgreSQL 13) |
| sequence default | `pgSequence("order_number_seq", { startWith: 1002, maxValue: 2147483647 })` and ``integer("order_number").notNull().default(sql`nextval('order_number_seq')`)`` | `CREATE SEQUENCE …`, `DEFAULT nextval('order_number_seq')` |
| rating | `numeric("rating", { precision: 2, scale: 1, mode: "number" })` | `numeric(2, 1)`, read as a JS number |
| timestamps | `timestamp("placed_at", { withTimezone: true })` | `timestamp with time zone` |
| calendar date | `date("estimated_delivery", { mode: "string" })` | `date`, read as `"YYYY-MM-DD"` |
| nulls-not-distinct unique | `unique("categories_department_parent_slug_unique").on(t.departmentId, t.parentId, t.slug).nullsNotDistinct()` | `UNIQUE NULLS NOT DISTINCT (…)` |
| composite foreign key | `foreignKey({ name: "returns_order_item_fk", columns: [t.orderItemId, t.orderId], foreignColumns: [orderItems.id, orderItems.orderId] })` | `FOREIGN KEY (…) REFERENCES …` |
| partial unique index | ``uniqueIndex("returns_one_open_per_item").on(t.orderItemId).where(sql`${t.status} <> 'rejected'`)`` | `CREATE UNIQUE INDEX … WHERE …` |
| expression unique index | ``uniqueIndex("addresses_dedupe_unique").on(t.userId, sql`lower(${t.name})`, sql`lower(${t.line1})`, sql`lower(${t.postcode})`)`` | `(… lower("name") …)` |
| `updated_at` | ``timestamp("updated_at", { withTimezone: true }).notNull().defaultNow().$onUpdate(() => sql`now()`)`` | `DEFAULT now()`; builder updates set it, raw SQL sets it explicitly |

- **The view** is declared with its columns and SQL, so drizzle-kit generates it:
  ``pgView("product_search", { id: integer("id").notNull(), … }).as(sql`SELECT …`)``. A change to the definition makes
  drizzle-kit emit `DROP VIEW` and `CREATE VIEW`. A migration that alters the type of, or drops, a column the view
  reads fails ("cannot alter type of a column used by a view or rule"); edit that generated migration to drop the view
  first and create it again at the end, with the definition copied from the schema.
- **Upserts on an expression index.** `onConflictDoUpdate({ target })` accepts columns only (`IndexColumn` is
  `PgColumn` in 0.45.4), so the address upsert is written with ``tx.execute(sql`…`)``. The cart and wishlist upserts
  use the builder.
- **Locks and transactions.** `db.select().from(products).where(…).orderBy(products.id).for("update")` for row locks.
  `db.transaction(async (tx) => …)` opens a transaction, and `tx.transaction(…)` inside it is a savepoint. Everything
  runs at the default `READ COMMITTED`; correctness comes from conditional updates, row locks and unique constraints,
  never from `SERIALIZABLE`.
- **Relations.** Keep `relations()` for `db.query.orders.findMany({ with: { items: true } })` and add the new tables'
  relations the same way.

### Errors: DrizzleQueryError and constraint names

drizzle-orm 0.45 wraps every driver error in `DrizzleQueryError`. Its message is `Failed query: <sql>` followed by
`params: <bound values>` (emails, addresses and phone numbers), and the pg `DatabaseError` is on `err.cause`, with the
SQLSTATE in `cause.code` and the constraint in `cause.constraint`. `err.code` itself is undefined, so code that reads
`err.code` never matches.

service-kit 0.2.0's `toAppError` unwraps `.cause` and maps by SQLSTATE and constraint name; its logger's `err`
serializer drops `params` and keeps only the `Failed query: <sql>` line ([api.md](api.md)). Never log or echo `params`,
`cause.detail` or the full message. Handlers catch their own named conflicts before the generic mapping:

| Constraint or SQLSTATE | Where it can happen | Answer |
|---|---|---|
| `orders_user_idempotency_key_unique` (23505) | place-order insert, two requests with one key | not an error: read again and resume |
| `returns_one_open_per_item` (23505) | `POST /returns`, concurrent duplicates | 409 `already_returned` |
| `addresses_one_default_per_user` (23505) | the promote upsert, two first orders racing | roll back to the savepoint; the order is placed without saving that address |
| `addresses_one_default_per_user` (23505) | `PATCH /addresses/:id`, two set-defaults racing | 409 `conflict` (the generic mapping) |
| `cart_items_pkey`, `wishlist_items_pkey`, `addresses_dedupe_unique`, `stock_reservations_pkey` | never raised: each is an `ON CONFLICT` target | — |
| any other 23505 | | 409 `conflict` |
| 23503, 23514 | a stale reference, or a CHECK on this page rejecting a row (a bug upstream) | 422 `constraint_violation` |
| 40P01, 40001, 55P03, 57014 | deadlock, serialization failure, lock not available, statement timeout | 503 `db_busy`; a handler may retry once |

## Migrations

### Generating a migration

```sh
# After editing src/db/schema.ts (name the change):
npm run db:generate -w services/order-service -- --name=add-order-notes

# A hand-written migration (data changes, view rebuilds, anything drizzle-kit can't express):
npm run db:generate -w services/order-service -- --custom --name=backfill-ship-street
```

- drizzle-kit writes `migrations/NNNN_<name>.sql` and `migrations/meta/NNNN_snapshot.json` and appends to
  `migrations/meta/_journal.json`. Commit all three and review the SQL. `--custom` writes an empty SQL file (it starts
  with `-- Custom SQL migration file, put your code below! --`) plus a snapshot equal to the previous one.
- Separate statements with `--> statement-breakpoint` lines, as generated files do.
- Each service's first migration is `0000_init.sql`. catalog-service's second is `0001_seed-catalog.sql`
  ([Seed data](#seed-data)). Delete `migrations/.gitkeep` with the first one.
- **Never edit a migration once it's merged to `main`**; write a new one. Never run `drizzle-kit push` or `migrate`
  against production; production applies migrations only at service startup.
- Locally, `npm run db:migrate` at the workspace root applies both services' pending migrations to the dev container
  (each service's `db:migrate` is `drizzle-kit migrate`, which records them in the same `drizzle.__drizzle_migrations`
  table as the startup migrator). It has no [out-of-order guard](#out-of-order-guard): an unapplied migration whose
  journal `when` is older than the newest applied one (say, on a branch you switch back to after applying another
  branch's newer migration) is skipped, and it still prints `migrations applied successfully!`. Reset that database
  ([README](README.md#local-setup-for-backend-work)) and run it again.

### Shipping migrations in the image

- Add `COPY migrations ./migrations` to the runtime stage of each service's Dockerfile, which brings
  `meta/_journal.json` with it. `.dockerignore` doesn't exclude `migrations/` today; keep it that way.
- Find the folder with `fileURLToPath(new URL("../migrations", import.meta.url))`. `dist/index.js` in the image and
  `src/index.ts` under `tsx` both sit one level below the repo root, so the same expression gives `/app/migrations` in
  the image and `<repo>/migrations` in development.

### Running migrations at startup

service-kit 0.2.0 exports `migrate(fn, options)` and `migrateOrExit(fn, options)`, generalised from auth-service's
`src/db/migrate.ts` ([execution-plan.md](execution-plan.md), B1). service-kit has no Drizzle dependency: the caller
passes Drizzle's migrator as `fn`.

```ts
// @dmitra088/nextshop-service-kit 0.2.0
export type MigrateOptions = {
  pool: Pool;
  logger: Logger;
  /** The drizzle-kit output folder: <tag>.sql files and meta/_journal.json. */
  migrationsFolder: string;
  /** "nextshop:catalog-service:migrations" or "nextshop:order-service:migrations". */
  lockName: string;
  /** How long to wait for Postgres to accept connections. Default 30 000 ms. */
  connectTimeoutMs?: number;
  /** How long to wait for another instance's lock. Default 60 000 ms. */
  lockTimeoutMs?: number;
};
export function migrate(fn: () => Promise<void>, options: MigrateOptions): Promise<void>;
/** migrate(), or log `fatal` and exit 1, so the container restarts instead of serving an unmigrated schema. */
export function migrateOrExit(fn: () => Promise<void>, options: MigrateOptions): Promise<void>;
```

```ts
// services/catalog-service/src/index.ts (order-service is the same with its own lock name)
import { fileURLToPath } from "node:url";
import { migrate as runDrizzleMigrations } from "drizzle-orm/node-postgres/migrator";

const migrationsFolder = fileURLToPath(new URL("../migrations", import.meta.url));
const pool = createPool(env.DATABASE_URL, { logger, applicationName: "catalog-service" });
const db = createDb(pool);
await migrateOrExit(() => runDrizzleMigrations(db, { migrationsFolder }), {
  pool,
  logger,
  migrationsFolder,
  lockName: "nextshop:catalog-service:migrations",
});
// then createApp, listen; order-service starts its reconciler after listen succeeds
```

`migrate()` does this, in order:

1. **Waits for Postgres:** `SELECT 1`, retried every second for up to `connectTimeoutMs` while the error is transient
   (connection refused or reset, DNS, `ETIMEDOUT`, 57P03 "starting up", 08001, 08006). Wrong credentials or a missing
   database fail at once. This is auth-service's `waitForDatabase`, moved into service-kit.
2. **Takes the lock** on a dedicated client from the pool:
   `SELECT pg_try_advisory_lock(hashtextextended($lockName, 0))`, polled every 500 ms for up to `lockTimeoutMs`.
   auth-service already uses the same pattern with `nextshop:auth-service:migrations`.
3. **Runs the [out-of-order guard](#out-of-order-guard)** on that client.
4. **Calls `fn()`.** Drizzle's migrator runs through the service's Drizzle instance on another pooled connection, while
   the dedicated client keeps holding the lock, so a second instance waits at step 2. The migrator creates
   `drizzle.__drizzle_migrations` if needed and applies every pending migration in one transaction.
5. **Unlocks** with `pg_advisory_unlock(…)` and destroys the dedicated client (`client.release(true)`), so a session
   lock can never leak into the pool.

The service starts listening only after `migrate()` returns, and Docker's healthcheck (`/readyz`) passes only after
that. If the container never turns healthy, `deploy.sh` puts the previous image back, which then runs against the
migrated schema; that's why [expand and contract](#expand-and-contract) is a rule. Locally, a service whose database is
unreachable now exits after 30 s instead of starting lazily as the skeletons do; `npm run dev` starts Postgres anyway
(`predev` runs `gateway:up`).

### Out-of-order guard

Drizzle's migrator reads only the newest row of `drizzle.__drizzle_migrations` (by `created_at`, which stores the
journal entry's `when`) and runs the journal entries whose `when` is later. A migration generated on a branch and
merged after a newer one was deployed has an older `when`, so it would be **skipped silently**. Before calling `fn`,
`migrate()` refuses to start in that case, naming every such tag:

```ts
const journal = JSON.parse(await readFile(join(migrationsFolder, "meta", "_journal.json"), "utf8")) as {
  entries: { tag: string; when: number }[];
};
const { rows: [table] } = await client.query<{ present: boolean }>(
  "SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present"
);
const applied = table?.present
  ? (await client.query<{ created_at: string }>("SELECT created_at FROM drizzle.__drizzle_migrations")).rows.map(
      (row) => Number(row.created_at)
    )
  : [];
const newest = Math.max(0, ...applied);
const skipped = journal.entries.filter((entry) => entry.when <= newest && !applied.includes(entry.when));
if (skipped.length > 0) {
  throw new Error(
    `migrations ${skipped.map((entry) => entry.tag).join(", ")} are older than the newest applied migration and ` +
      "were never applied; regenerate them on top of main"
  );
}
```

- Applied rows with no journal entry are fine: an older image is running after a rollback.
- To fix a refusal: on the branch, delete the offending migration's SQL file, its snapshot and its journal entry,
  rebase onto `main`, run `db:generate` again (new index, new `when`) and commit. Reset your local database if it
  already applied the old file.

### CI checks

Each service's `ci.yml` gets a Postgres 17 service container for the tests (migrations, including the seed, run before
the suites) and this step; the whole file is in [execution-plan.md](execution-plan.md#ci-for-the-services):

```yaml
      - name: Migrations match the schema
        run: |
          npx drizzle-kit check
          out=$(npx drizzle-kit generate 2>&1) || { printf '%s\n' "$out"; exit 1; }
          printf '%s\n' "$out"
          if ! grep -q "No schema changes, nothing to migrate" <<<"$out" || [ -n "$(git status --porcelain -- migrations)" ]; then
            git status --porcelain -- migrations
            echo "::error::the migrations don't match src/db/schema.ts: run npm run db:generate in a terminal (it may ask about renames) and commit the migration"
            exit 1
          fi
```

- `drizzle-kit check` validates the migrations folder, including snapshot collisions from two branches generating from
  the same parent.
- `drizzle-kit generate` prints `No schema changes, nothing to migrate` and writes nothing when the schema and the
  migrations agree. It also writes nothing, and still exits 0, when it fails: on a rename question it can't ask without
  a terminal (CI has none), or on a schema that doesn't load. So the step requires that line as well as an unchanged
  `migrations/`. Neither command connects to a database.
- Migration tests: migrating an empty database twice (the second run is a no-op), the seed's counts, and the identity
  sequence after the seed (the next product id is 73). Locally: `npm run db:check -w services/<service>` (the new
  `"db:check": "drizzle-kit check"` script).

### Expand and contract

The image before a release must keep working on the schema after it, because a failed deploy rolls back the image,
never the schema. So every migration is backward compatible with the previous image:

- **Expand steps** may ship with the code that uses them: new tables, new nullable columns or columns with a default,
  new indexes, a CHECK with an extra allowed value, relaxing `NOT NULL`.
- **Contract steps** wait for a later release, once no deployed image needs the old shape: dropping or renaming a
  column or table, `SET NOT NULL` on a column the old image doesn't write, changing a type, a CHECK that allows less.
- A new status value is an expand step (the CHECK grows) released before or with the code that writes it. Removing
  one is a contract step after every row has moved off it.

Example: renaming `orders.ship_line1` to `ship_street`.

| Release | Migration | Code |
|---|---|---|
| 1 (expand) | `ADD COLUMN ship_street text`; custom backfill `UPDATE orders SET ship_street = ship_line1`; `ALTER COLUMN ship_line1 DROP NOT NULL` | writes both columns; reads `ship_street`, falling back to `ship_line1` |
| 2 | backfill again (`WHERE ship_street IS NULL`, for rows an older image wrote meanwhile); `ALTER COLUMN ship_street SET NOT NULL`; add `orders_ship_street_length` | writes and reads only `ship_street` |
| 3 (contract) | `DROP COLUMN ship_line1`, with its CHECK | — (run `backup.sh` before deploying) |

Rolling back from release 2 to 1 works (release 1 writes both columns), and so does 3 to 2 (release 2 never touches
`ship_line1`).

### Destructive migrations

There are no per-deploy dumps. The nightly `pg_dumpall` is the backstop, and before deploying a release that contains a
contract step, take a backup by hand on the host ([runbooks.md](../runbooks.md#restore-a-backup)):

```sh
sudo /opt/nextshop/bin/backup.sh
```

- It writes today's key, `backups/<YYYY-MM-DD>.sql.gz`; S3 versioning keeps the earlier upload of the same day.
- It takes the host lock, so don't start it while a deploy or a sync is running; it would wait for up to 15 minutes.
- `restore.sh` replays a whole cluster dump: it rewinds `auth_db`, `catalog_db` and `order_db` together and loses
  orders and sign-ups made since the dump. Use it only as a last resort, after rolling the image back.

### Resetting a local database

To reset one service's database without losing `auth_db` and your local accounts, drop and recreate it, then restart
the service so it migrates (and, for catalog-service, seeds) again. The commands are in
[README.md](README.md#local-setup-for-backend-work). `docker compose -f dev/compose.yml down -v` wipes all three
databases.

## Seed data

### The catalog seed migration

Production, CI, e2e and every fresh local volume get the same catalog from one committed custom migration,
`services/catalog-service/migrations/0001_seed-catalog.sql`, which runs under `migrate()`'s lock like any other
migration. web-kit isn't a runtime dependency of catalog-service, and nobody runs a seed process by hand.

**Generating it (once, in B2).** `services/catalog-service/scripts/generate-seed.mjs` is plain Node ESM, not compiled,
with no dependencies, and kept out of the image (`scripts` goes into `.dockerignore`). It loads `commerce/taxonomy.js`
and `commerce/catalog.js` (the data, and `productsUnder`), plus `commerce/catalog-query.js` (`runCatalogQuery` and
`searchCatalog`, for the parity fixture), from the **published** web-kit 0.1.0 (`WEB_KIT_DIR`), never from the workspace
copy, which loses its product data in B4. Besides the seed SQL it writes `test/fixtures/catalog-parity.json`, the
parity test's expected results, computed with those web-kit 0.1.0 functions
([execution-plan.md](execution-plan.md#b2-catalog-service)). Run it once from the workspace root (Git Bash,
`NODE_AUTH_TOKEN` set) and commit both outputs and the script:

```sh
npm exec -w services/catalog-service -- drizzle-kit generate --custom --name=seed-catalog
tmp=$(mktemp -d)
npm install --prefix "$tmp" --userconfig=.npmrc --no-save --no-package-lock --omit=peer --ignore-scripts \
  @dmitra088/nextshop-web-kit@0.1.0
WEB_KIT_DIR="$tmp/node_modules/@dmitra088/nextshop-web-kit" node services/catalog-service/scripts/generate-seed.mjs
```

The `drizzle-kit generate --custom` line is for the first run only, while `migrations/` has no `*_seed-catalog`
migration: `--custom` always appends a new, empty one. `0001_seed-catalog.sql` is committed, so a later run (the one
that adds the parity fixture) runs only the other three lines. The script then leaves an identical seed file alone, and
refuses to overwrite one that differs or to run while the journal holds two seed migrations.

Nothing regenerates the seed later: the committed SQL is the source of the seeded data from then on.

**What it writes:**

| Table | Rows | Rules |
|---|---|---|
| `departments` | 12 | `id` 1–12 in `taxonomy.ts` order; `position` = index (0-based); `featured` from the fixture (6 featured) |
| `categories` | 59: 49 categories, 10 subcategories | `id` 1–59, depth-first in `taxonomy.ts` order (each category followed by its subcategories); `position` = index within its list; `parent_id` NULL for categories |
| `products` | 72 | `id` = the fixture id (catalog.ts row order); `price_cents` = price × 100; `compare_at_cents` = compareAt × 100 or NULL; `rating`; `review_count` = reviews; `category_id` = the leaf for `path` (the script throws if a path isn't a leaf); `status` `active`; `image_url` NULL |
| `products.stock` | | 100 each, except four low-stock demo items: product 3 → 3, 13 → 2, 21 → 4, 44 → 5 |
| `product_colours` | 61, for 26 products | one row per fixture colour; `position` = index; hex lower-cased |

The low-stock items avoid the products that the e2e suite and the demo orders use (1, 6 and 15), so the golden path
never runs short. Tests that need particular stock levels set them with the admin stock delta, never by relying on the
seeded numbers.

Every insert lists its columns, string literals double their single quotes (`'Kids'' Rain Jacket'`,
`'Children''s'`), and statements are separated by breakpoints. The fixed-id tables are inserted with
`OVERRIDING SYSTEM VALUE`, and each identity sequence is then moved past the highest id:

```sql
-- Generated once by scripts/generate-seed.mjs from @dmitra088/nextshop-web-kit 0.1.0
-- (commerce/taxonomy.js, commerce/catalog.js). Don't edit after merge; write a new migration instead.
INSERT INTO "departments" ("id", "slug", "name", "position", "featured") OVERRIDING SYSTEM VALUE VALUES
  (1, 'electronics', 'Electronics', 0, true),
  (2, 'home', 'Home', 1, true),
  …
  (12, 'office', 'Office', 11, false);
--> statement-breakpoint
INSERT INTO "categories" ("id", "department_id", "parent_id", "slug", "name", "position") OVERRIDING SYSTEM VALUE VALUES
  (1, 1, NULL, 'audio', 'Audio', 0),
  (2, 1, 1, 'headphones', 'Headphones', 0),
  …
  (59, 12, NULL, 'printers', 'Printers & ink', 2);
--> statement-breakpoint
INSERT INTO "products" ("id", "name", "brand", "price_cents", "compare_at_cents", "rating", "review_count",
  "category_id", "stock", "status") OVERRIDING SYSTEM VALUE VALUES
  (1, 'Studio Over-Ear Monitor, matte black', 'Aurelis Audio', 24800, 29900, 4.4, 1284, 2, 100, 'active'),
  …
  (72, 'Compact Wireless Printer', 'Vertex', 14900, NULL, 4.0, 520, 59, 100, 'active');
--> statement-breakpoint
INSERT INTO "product_colours" ("product_id", "position", "name", "hex") VALUES
  (1, 0, 'Matte black', '#171717'),
  (1, 1, 'Sand', '#c9c5bd'),
  (1, 2, 'Slate', '#5c6470'),
  …;
--> statement-breakpoint
SELECT setval(pg_get_serial_sequence('departments', 'id'), (SELECT max("id") FROM "departments"));
--> statement-breakpoint
SELECT setval(pg_get_serial_sequence('categories', 'id'), (SELECT max("id") FROM "categories"));
--> statement-breakpoint
SELECT setval(pg_get_serial_sequence('products', 'id'), (SELECT max("id") FROM "products"));
```

`pg_get_serial_sequence` works for identity columns too. Without the `setval` calls the sequences would still start at
1, and the first admin-created product would fail on duplicate id 1.

**Changing seeded data later.** Product edits go through the admin UI or a new custom migration. The taxonomy stays
defined by web-kit's `commerce/taxonomy.ts`: changing it means a web-kit release plus a catalog migration that inserts
or updates `categories` (new rows take ids from the advanced sequences, and parents are found by slug). B6's check
asserts that `GET /api/catalog/departments` matches `taxonomy.ts`.

### Demo orders

Phase 1's `SEED_ORDERS` go away. Demo history comes from `POST /api/orders/demo-orders`:

- `requireUser`, and mounted only when `DEMO_ORDERS_ENABLED=true`, which dev and CI set and render-env never writes,
  so production doesn't have the route.
- For the caller it creates two orders through the real order-insert code, skipping the reservation (stock doesn't
  change) and the address book:

  | Order | `placed_at` | `shipped_at` | `delivered_at` | `estimated_delivery` | Items (as Phase 1's samples) | Payment |
  |---|---|---|---|---|---|---|
  | delivered | now − 6 days | now − 5 days | now − 2 days | placed date + 5 days | product 1 in Matte black, product 15; one each | card, last4 4242 |
  | in-transit | now − 1 day | now − 12 hours | NULL | placed date + 5 days | product 6 in Slate; one | upi |

- Names and prices come from the catalog batch call, totals follow [Money](#money), and the ship-to is Phase 1's demo
  address (Priya Nair, 41 Residency Rd, Bengaluru 560025, +91 98450 01234). `idempotency_key` is NULL.
- The `shipped_at` values are needed by the status-timestamp CHECKs. Events are written with `actor` `system`, note
  `demo`, and `at` set to the backdated times: `processing` at `placed_at`, `in-transit` at `shipped_at`, `delivered`
  at `delivered_at`.
- If any of the three products isn't active, it answers 409 `unavailable` and writes nothing.
- It returns both order numbers. The delivered order is inside the 30-day return window, so it serves the returns
  tests; e2e and the screenshot suite use these numbers instead of 1001.
- Each call creates two new orders; call it once per test user.
- In production, demo history comes from real orders moved along by admin status actions.

### Local mock data

`npm run db:mock` (nextshop-infra's `scripts/mock-data.mjs`) fills the local `order_db` with realistic data, so the
admin and account screens have something to show before real orders exist. It's for the dev container only: it refuses
any database that isn't on this machine, and production never runs it. Run `npm run db:migrate` first.

| Writes | What |
|---|---|
| `orders`, `order_items`, `order_events` | 42 orders over the last four months for ten mock shoppers, numbered from #1002: 27 delivered, 5 in transit, 4 processing, 4 cancelled and 2 failed (hidden), with an event for every transition by the shopper, the admin or the system |
| `returns`, `return_events` | 7 returns: one each requested, approved, rejected and received, and three refunded |
| `addresses` | what place-order's upsert would have saved: each shopper's ship-to addresses, the first one the default |
| `cart_items`, `wishlist_items` | 5 carts (one with a low-stock product, one with an out-of-stock one, one with an archived one) and 6 wishlists |
| `stock_reservations`, `stock_reservation_items` (catalog_db) | one per order: `reserved` for live orders (stock taken), `released` for cancelled ones, a tombstone for failed ones |
| `products` (catalog_db) | product 12 at stock 0, plus a draft and an archived product (ids 73 and 74 on a fresh database) |

- The mock shoppers (`mockuser…` ids, `@example.com` emails) exist only in `order_db`, so nobody can sign in as them.
  Admin events carry the id of the local admin account in `auth_db`, or a mock id when there's none.
- `npm run db:mock -- --reset --user <email>` also gives that local customer account (it must exist in `auth_db`) an
  address, a cart, a wishlist and four orders: two with the items, payments and dates of [Demo orders](#demo-orders),
  a processing order, and an older delivered order with a refunded return. Unlike the endpoint's demo orders, all four
  are ordinary placed orders: they ship to the account's own mock address, hold stock reservations and have `user` and
  `admin` events. `--user` repeats for more accounts, and needs `--reset` once `order_db` has data. Use it only on an
  account you signed up yourself, never on the e2e accounts or `e2e/compare-design.mjs`'s: once the zones read from
  order-service, the extra history would change what those tests see.
- A second run refuses while `order_db` has data. `-- --reset` empties `order_db` (`TRUNCATE`, numbers back to #1002
  and R1001), removes every stock reservation and gives back the stock they held, then writes everything again; a run
  that fails changes nothing. Runs with the same options write the same data (a fixed random seed), and the dates are
  relative to now.
- It keeps this page's rules: totals and tax follow [Money](#money), timestamps match the statuses, the
  [conservation invariant](#invariants) holds, and each order's items match its reservation.

## Retention and backups

| Data | Kept | Notes |
|---|---|---|
| products, taxonomy, colours | forever | products are archived, never deleted |
| `stock_reservations`, items | forever | one header per order plus its lines; tombstones included |
| cart lines, wishlist items | until the shopper removes them or places the order | no expiry; guest carts live in the `cart` cookie (30 days) |
| addresses | until the shopper deletes them | |
| orders, items, events, returns | forever | business records; `pending` orders turn `failed` within about 6 minutes |
| failed orders | forever | hidden from every read, kept for diagnosis; there is no purge job |

- **Backups.** Every night at 20:30 UTC (02:00 IST) `deploy/bin/backup.sh` streams `pg_dumpall --clean --if-exists` to
  `s3://<bucket>/backups/<YYYY-MM-DD>.sql.gz`. One dump covers the whole cluster: `auth_db`, `catalog_db`, `order_db`
  and the roles. The bucket is versioned, expires backups after 30 days (non-current versions after another 30), and
  the instance can write backups but not delete them.
- **Restores** go through `restore.sh` and rewind all three databases together
  ([runbooks.md](../runbooks.md#restore-a-backup)). There's no per-database restore; recovering one table means
  restoring a dump into a scratch database by hand.
- The dumps contain personal data (names, addresses, phone numbers, emails). Keep downloaded copies off shared
  machines and delete them after use.

## Connection budget

Production Postgres runs with `max_connections=40` (`deploy/compose.yml`). service-kit's `createPool` defaults to at
most 5 connections, a 10 s `statement_timeout`, a 30 s idle timeout and a 5 s connect timeout.

| Client | Connections at most |
|---|---|
| auth-service pool | 5 |
| catalog-service pool (`migrate()` uses two of these at startup: the lock and the migrator) | 5 |
| order-service pool (the reconciler and `/readyz` share it) | 5 |
| nightly backup (`pg_dumpall`, one database at a time) | 1 |
| a `psql` or `restore.sh` session on the host | 1–2 |
| PostgreSQL's `superuser_reserved_connections` (default) | 3 |
| **Total** | **about 21 of 40** |

- `deploy.sh` stops a service's old container before starting the new one, so pools never double up during a deploy.
  Even if they did, a service would briefly hold 10.
- Never hold a pooled client across an HTTP call. Place-order commits before calling catalog-service and opens a new
  transaction after.
- Keep transactions short: reserve and release lock at most 50 product rows, in id order, for a few milliseconds.
- `/readyz` runs `SELECT 1` with a 2 s timeout through the pool every 10 s (the compose healthcheck), and checks only
  the service's own database.
- Migration statements are subject to the 10 s `statement_timeout` too. That's ample at this data size; a long
  statement would fail with 57014 and roll back the whole batch.

## Changes from the draft schemas

The drafts that B2 and B3 replaced in `services/catalog-service/src/db/schema.ts` and
`services/order-service/src/db/schema.ts` had no migrations, so each service's `0000_init.sql` replaced them outright;
nothing needed migrating from them.

**catalog-service**

| Draft | Design |
|---|---|
| `products.id text` (`"1"` … `"72"`) | `integer` identity, seeded 1–72 with `OVERRIDING SYSTEM VALUE` and `setval`; the API still exposes strings |
| `products.path text[]` and its GIN index `products_path_idx` | gone; `category_id` references a leaf in the new `categories` table, and the path comes from `product_search` |
| `products.colours jsonb` | the `product_colours` table: names unique per product, ordered by `position` |
| no taxonomy tables | `departments`, `categories` (UNIQUE NULLS NOT DISTINCT, same-department parent FK) |
| no status or image | `status` (`draft`, `active`, `archived`, default `draft`) and `image_url` (NULL for now) |
| `stock` with no CHECK | `products_stock_not_negative`; changed only by reserve, release and the admin delta |
| `products_price_not_negative` (`>= 0`) | `products_price_range` (1–1,000,000) |
| `products_compare_at_above_price`, `products_rating_range` | kept |
| `products_price_idx` | dropped; `products_category_idx` added |
| no reservations | `stock_reservations`, `stock_reservation_items` |
| no search support | the `product_search` view |

The draft query in `products.repository.ts` changed with it: `ilike` on name and brand became per-term `strpos` on
`product_search.search_text`; the `path` array slice became slug equality; `arrayOverlaps(path, types)` became
`subcategory_slug = ANY($types)`; `relevance` sorts by "name contains q" then id, not by `review_count`; and `newest`
sorts by `id DESC`, not `created_at`. B2's reads slice does the rest with api.md's request schema: `min` and `max`
arrive in cents (no `* 100`), and `PAGE_SIZE` becomes the `pageSize` parameter (default 12, at most 48, admin 200).

**order-service**

| Draft | Design |
|---|---|
| `pgEnum("order_status", [processing, in-transit, delivered])` | gone: `orders.status text` with `orders_status_check` and six values; no enum type is created |
| `orders.id text` (the order number) | `id uuid` plus `order_number integer` from `order_number_seq` (from 1002, `UNIQUE`) |
| `delivery_date date` (actual or estimated) | `estimated_delivery date NOT NULL`, plus `shipped_at`, `delivered_at`, `cancelled_at` |
| `ship_to jsonb` | `ship_name`, `ship_line1`, `ship_city`, `ship_postcode`, `ship_phone` with length CHECKs |
| `payment text` ("Card ending 4242") | `payment_method` + `payment_last4`; the summary is built in code |
| `created_at`, `updated_at` | `placed_at` is the creation time; `updated_at` kept |
| no idempotency or release state | `idempotency_key` (unique with `user_id`), `stock_release_pending` |
| `orders_user_placed_idx (user_id, placed_at DESC)` | `(user_id, placed_at)` ascending, plus the status and release-pending indexes |
| `orders_total_adds_up` | kept, plus the money, status-timestamp and ordering CHECKs |
| `order_items.id integer` identity | `uuid` (`OrderItem.id`, used by returns) |
| `order_items.order_id text`, `product_id text` | `uuid` and `integer` |
| `order_items.colour` nullable | `NOT NULL DEFAULT ''`, as in the cart |
| `order_items_price_not_negative` (`>= 0`) | `order_items_unit_price_range` (1–1,000,000); `position` column and the uniques added |
| `order_items_order_idx (order_id)` | dropped: `order_items_order_position_unique` leads with `order_id` |
| — | new: `cart_items`, `wishlist_items`, `addresses`, `order_events`, `returns`, `return_events`, `return_number_seq` |

The draft code that reads the schema changed with it: `orders.schema.ts`'s draft status filter takes
`z.enum(VISIBLE_ORDER_STATUSES)` from `src/db/statuses.ts`, `orders.repository.ts`'s draft history query has the
visible-status condition and the `placed_at DESC, order_number DESC` order, and `relations()` covers the new tables.
In B3, `GET /api/orders` takes only `page` and `pageSize` ([api.md](api.md)), and the status filter belongs to the
admin list.
