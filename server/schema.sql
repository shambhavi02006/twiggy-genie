CREATE TABLE IF NOT EXISTS users (
  id            text PRIMARY KEY,
  email         text UNIQUE,
  name          text NOT NULL,
  password_hash text,
  diet          text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens     text[] NOT NULL DEFAULT '{}',
  budget        int CHECK (budget > 0),
  city          text NOT NULL,
  address       text NOT NULL,
  lat           float8 NOT NULL,
  lng           float8 NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- Only the SHA-256 of a token is stored; the raw value is shown once.
CREATE TABLE IF NOT EXISTS tokens (
  token_hash text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind       text NOT NULL CHECK (kind IN ('session','mcp','eval')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_user ON tokens(user_id);

CREATE TABLE IF NOT EXISTS restaurants (
  id text PRIMARY KEY, name text NOT NULL, city text NOT NULL, cuisine text NOT NULL,
  description text NOT NULL, lat float8 NOT NULL, lng float8 NOT NULL, rating float8 NOT NULL,
  open_hours text NOT NULL, is_open boolean NOT NULL, price_band int NOT NULL
);

CREATE TABLE IF NOT EXISTS dishes (
  id text PRIMARY KEY, restaurant_id text NOT NULL REFERENCES restaurants(id),
  name text NOT NULL, veg_type text NOT NULL CHECK (veg_type IN ('veg','egg','nonveg')),
  jain_friendly boolean NOT NULL, spice_level int NOT NULL, allergens text[] NOT NULL,
  price int NOT NULL CHECK (price > 0), prep_minutes int NOT NULL, rating float8 NOT NULL
);

-- added_by is '' for the owner, or a friend's name in a group order.
CREATE TABLE IF NOT EXISTS cart_items (
  user_id  text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dish_id  text NOT NULL REFERENCES dishes(id),
  added_by text NOT NULL DEFAULT '',
  quantity int NOT NULL CHECK (quantity > 0),
  added_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, dish_id, added_by)
);

CREATE TABLE IF NOT EXISTS orders (
  id            text PRIMARY KEY,
  user_id       text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL REFERENCES restaurants(id),
  items         jsonb NOT NULL,
  total         int NOT NULL,
  address       text NOT NULL,
  eta_minutes   int NOT NULL,
  status        text NOT NULL CHECK (status IN
    ('PLACED','ACCEPTED','PREPARING','OUT_FOR_DELIVERY','DELIVERED','CANCELLED')),
  next_at       timestamptz,
  placed_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS orders_due ON orders(next_at) WHERE next_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS order_events (
  order_id text NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  status   text NOT NULL,
  at       timestamptz NOT NULL,
  PRIMARY KEY (order_id, status)
);

CREATE TABLE IF NOT EXISTS confirmations (
  id         text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash  text NOT NULL,
  total      int NOT NULL,
  -- 1 = issued by preview_order, 2 = issued by the high-value re-check
  stage      int NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  order_id   text REFERENCES orders(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS confirmations_user ON confirmations(user_id);

CREATE TABLE IF NOT EXISTS chats (
  user_id  text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  messages jsonb NOT NULL DEFAULT '[]',
  state    jsonb NOT NULL DEFAULT '{}'
);

CREATE TABLE IF NOT EXISTS group_links (
  code       text PRIMARY KEY,
  user_id    text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);
