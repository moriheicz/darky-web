// Databázové tabulky. Worker je založí sám při prvním spuštění, není potřeba nic spouštět ručně.
export const SCHEMA = `
-- Osoby, které mají svůj seznam přání (vy, manželka, děti…)
CREATE TABLE IF NOT EXISTS people (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  manager_password TEXT,            -- volitelné heslo, se kterým osoba spravuje jen svůj seznam
  sort INTEGER NOT NULL DEFAULT 0
);

-- Role hostů (manžel/manželka, rodina, přátelé…)
CREATE TABLE IF NOT EXISTS roles (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sort INTEGER NOT NULL DEFAULT 0
);

-- Přístupová hesla pro hosty. person_id = komu heslo patří (jeho vlastní seznam se mu nezobrazí).
CREATE TABLE IF NOT EXISTS access (
  id INTEGER PRIMARY KEY,
  label TEXT NOT NULL,
  password TEXT NOT NULL UNIQUE,
  role_id INTEGER NOT NULL REFERENCES roles(id),
  person_id INTEGER REFERENCES people(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS gifts (
  id INTEGER PRIMARY KEY,
  person_id INTEGER NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  link TEXT NOT NULL DEFAULT '',
  discount_code TEXT NOT NULL DEFAULT '',
  price INTEGER,
  image_id TEXT,
  is_group INTEGER NOT NULL DEFAULT 0,  -- 1 = "složíme se"
  sort INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Které role dárek uvidí
CREATE TABLE IF NOT EXISTS gift_roles (
  gift_id INTEGER NOT NULL REFERENCES gifts(id) ON DELETE CASCADE,
  role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
  PRIMARY KEY (gift_id, role_id)
);

-- Rezervace (obyčejný dárek: nejvýš jedna) a příspěvky do sbírky (dárek "složíme se": více)
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY,
  gift_id INTEGER NOT NULL REFERENCES gifts(id) ON DELETE CASCADE,
  token TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  amount INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS claims_gift ON claims(gift_id);

CREATE TABLE IF NOT EXISTS images (
  id TEXT PRIMARY KEY,
  mime TEXT NOT NULL,
  data BLOB NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS login_failures (
  ip TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  first_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

INSERT INTO roles (name, sort)
  SELECT * FROM (VALUES ('Manžel/manželka', 1), ('Rodina', 2), ('Přátelé', 3))
  WHERE NOT EXISTS (SELECT 1 FROM roles);
`;
