// Seznam dárků – Cloudflare Worker
// Hesla i viditelnost se kontrolují tady na serveru: host dostane jen dárky, které jeho role smí vidět.
//
// Uspořádání:
// - Hlavní správce (přihlašovací jméno "admin" + ADMIN_PASSWORD) zakládá profily.
// - Profil (např. Petr, Jana) se přihlásí jménem a heslem, při prvním přihlášení si heslo změní
//   a spravuje své dárky, své role a svá hesla pro hosty.
// - Host otevře odkaz profilu (/p/<náhodný řetězec>) a zadá heslo. Když má odkazy od víc lidí,
//   přihlásí se na každém a uvidí všechny seznamy najednou.
import { SCHEMA } from './schema.js';

const GUEST_COOKIE = 'host';
const ADMIN_COOKIE = 'spravce';
const SESSION_DAYS = 60;
const MAX_FAILS = 10;
const FAIL_WINDOW = 15 * 60; // s
const MAX_IMAGE = 1.5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/webp', 'image/png'];
const MAX_GUEST_KEYS = 10;
const PBKDF2_ITER = 100000; // maximum, které Workers dovolí
const DEFAULT_ROLES = ['Manžel/manželka', 'Rodina', 'Přátelé'];

class HttpError extends Error {
  constructor(status, message, extra) { super(message); this.status = status; this.extra = extra; }
}

export default {
  async fetch(req, env) {
    try {
      const url = new URL(req.url);
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/img/')) await prepare(env);
      if (url.pathname.startsWith('/api/')) return await api(req, env, url);
      if (url.pathname.startsWith('/img/')) return await image(req, env, url);
      return env.ASSETS.fetch(req);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message, ...e.extra }, e.status);
      console.error(e);
      return json({ error: 'Něco se pokazilo na serveru.' }, 500);
    }
  },
};

/* ---------- příprava databáze, převod dat a tajný klíč ---------- */

let ready = null;
let secret = null;
function prepare(env) {
  if (!env.DB) throw new HttpError(500, 'Chybí databáze D1 s názvem vazby DB (viz návod).');
  if (!env.ADMIN_PASSWORD) throw new HttpError(500, 'Chybí tajná proměnná ADMIN_PASSWORD (viz návod).');
  return (ready ||= (async () => {
    const has = await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'settings'").first();
    if (!has) {
      const stmts = SCHEMA.split(/;\s*\n/).map((x) => x.replace(/^\s*--.*$/gm, '').trim()).filter(Boolean);
      await env.DB.batch(stmts.map((x) => env.DB.prepare(x)));
    }
    await migrateToProfiles(env);
    await migrateToLinks(env);
    // Klíč k podepisování přihlášení: z proměnné SESSION_SECRET, jinak se jednou vygeneruje a uloží do databáze.
    secret = env.SESSION_SECRET;
    if (!secret) {
      const gen = b64url(crypto.getRandomValues(new Uint8Array(32)));
      await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)").bind(gen).run();
      secret = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first()).value;
    }
  })().catch((e) => { ready = null; throw e; }));
}

// Verze 2: osoby se stávají profily s vlastním přihlášením, rolemi a hesly pro hosty.
// Stávající data se zachovají: role a hesla pro hosty připadnou prvnímu profilu,
// ostatní profily dostanou kopie rolí se stejnými názvy a jejich dárky zůstanou viditelné stejně.
async function migrateToProfiles(env) {
  const cols = (await env.DB.prepare("SELECT name FROM pragma_table_info('people')").all()).results.map((c) => c.name);
  if (cols.includes('username')) return;
  const people = (await env.DB.prepare('SELECT id, name, manager_password FROM people ORDER BY sort, id').all()).results;
  const roles = (await env.DB.prepare('SELECT id, name, sort FROM roles ORDER BY sort, id').all()).results;
  const stmts = [
    // Když to běží dvakrát souběžně, druhé ALTER selže a celá dávka se vrátí – nic se nezdvojí.
    'ALTER TABLE people ADD COLUMN username TEXT',
    'ALTER TABLE people ADD COLUMN password_hash TEXT',
    'ALTER TABLE people ADD COLUMN must_change INTEGER NOT NULL DEFAULT 1',
    'ALTER TABLE roles ADD COLUMN owner_id INTEGER REFERENCES people(id) ON DELETE CASCADE',
    'ALTER TABLE access ADD COLUMN owner_id INTEGER REFERENCES people(id) ON DELETE CASCADE',
    'ALTER TABLE images ADD COLUMN owner_id INTEGER',
    'UPDATE images SET owner_id = (SELECT person_id FROM gifts WHERE gifts.image_id = images.id)',
  ].map((s) => env.DB.prepare(s));
  const used = new Set();
  for (const p of people) {
    let u = (p.name || 'profil').trim().toLowerCase().replace(/\s+/g, '.').slice(0, 40) || 'profil';
    if (u === 'admin' || used.has(u)) u = `${u}${p.id}`;
    used.add(u);
    // Dřívější heslo pro správu seznamu se převede na dočasné heslo profilu (při přihlášení se musí změnit).
    const hash = p.manager_password ? await hashPassword(p.manager_password) : null;
    stmts.push(env.DB.prepare('UPDATE people SET username = ?, password_hash = ?, manager_password = NULL, must_change = 1 WHERE id = ?').bind(u, hash, p.id));
  }
  if (people.length) {
    const first = people[0].id;
    stmts.push(env.DB.prepare('UPDATE roles SET owner_id = ?').bind(first));
    stmts.push(env.DB.prepare('UPDATE access SET owner_id = ?').bind(first));
    for (const p of people.slice(1)) {
      for (const r of roles) {
        // Kopie role pro další profil; jeho dárky se přepojí na kopii.
        stmts.push(env.DB.prepare('INSERT INTO roles (name, sort, owner_id) VALUES (?, ?, ?)').bind(r.name, r.sort, p.id));
        stmts.push(env.DB.prepare(
          `UPDATE gift_roles SET role_id = (SELECT MAX(id) FROM roles WHERE owner_id = ?1)
           WHERE role_id = ?2 AND gift_id IN (SELECT id FROM gifts WHERE person_id = ?1)`).bind(p.id, r.id));
      }
    }
  } else {
    stmts.push(env.DB.prepare('DELETE FROM gift_roles'), env.DB.prepare('DELETE FROM roles'));
  }
  stmts.push(env.DB.prepare('CREATE UNIQUE INDEX IF NOT EXISTS people_username ON people(username COLLATE NOCASE)'));
  stmts.push(env.DB.prepare('CREATE INDEX IF NOT EXISTS roles_owner ON roles(owner_id)'));
  stmts.push(env.DB.prepare('CREATE INDEX IF NOT EXISTS access_owner ON access(owner_id)'));
  await env.DB.batch(stmts);
}

// Verze 3: každý profil má náhodný odkaz pro hosty (/p/<odkaz>) a hesla pro hosty
// stačí, když jsou jedinečná v rámci profilu. Díky tomu nejde zjistit heslo jiného profilu.
async function migrateToLinks(env) {
  const cols = (await env.DB.prepare("SELECT name FROM pragma_table_info('people')").all()).results.map((c) => c.name);
  if (cols.includes('slug')) return;
  const people = (await env.DB.prepare('SELECT id FROM people').all()).results;
  await env.DB.batch([
    'ALTER TABLE people ADD COLUMN slug TEXT',
    ...people.map((p) => env.DB.prepare('UPDATE people SET slug = ? WHERE id = ?').bind(newSlug(), p.id)),
    'CREATE UNIQUE INDEX people_slug ON people(slug)',
    // Tabulku access je potřeba přestavět, protože původně měla heslo jedinečné napříč celým webem.
    `CREATE TABLE access_v3 (
       id INTEGER PRIMARY KEY,
       label TEXT NOT NULL,
       password TEXT NOT NULL,
       role_id INTEGER NOT NULL REFERENCES roles(id),
       person_id INTEGER,
       owner_id INTEGER REFERENCES people(id) ON DELETE CASCADE)`,
    'INSERT INTO access_v3 (id, label, password, role_id, person_id, owner_id) SELECT id, label, password, role_id, person_id, owner_id FROM access',
    'DROP TABLE access',
    'ALTER TABLE access_v3 RENAME TO access',
    'CREATE UNIQUE INDEX access_owner_password ON access(owner_id, password)',
    'CREATE INDEX IF NOT EXISTS access_owner ON access(owner_id)',
  ].map((x) => (typeof x === 'string' ? env.DB.prepare(x) : x)));
}

// Náhodný odkaz: 16 znaků, 96 bitů náhody – nedá se uhodnout.
const newSlug = () => b64url(crypto.getRandomValues(new Uint8Array(12)));

/* ---------- pomocné funkce ---------- */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

async function safeEqual(a, b) {
  const [x, y] = await Promise.all([hmac('cmp|' + a), hmac('cmp|' + b)]);
  return x === y;
}

async function pbkdf2(password, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  return b64url(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITER }, key, 256));
}
async function hashPassword(password) {
  const salt = b64url(crypto.getRandomValues(new Uint8Array(16)));
  return `pbkdf2$${PBKDF2_ITER}$${salt}$${await pbkdf2(password, salt)}`;
}
async function checkPassword(password, stored) {
  const [kind, , salt, hash] = String(stored || '').split('$');
  if (kind !== 'pbkdf2' || !salt) return false;
  return safeEqual(await pbkdf2(password, salt), hash);
}

function getCookie(req, name) {
  const raw = req.headers.get('cookie') || '';
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function cookieHeader(req, name, value, maxAge) {
  const secure = new URL(req.url).protocol === 'https:' ? '; Secure' : '';
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

// Klíč = druh.id.podpis; podpis závisí i na aktuálním hesle, takže změna hesla odhlásí všechny, kdo ho používali.
async function signKey(kind, id, password) {
  return `${kind}.${id}.${await hmac(`${kind}.${id}|${password}`)}`;
}

async function readAdminSession(req, env) {
  const raw = getCookie(req, ADMIN_COOKIE);
  if (!raw) return null;
  const [kind, idStr, sig] = raw.split('.');
  const id = Number(idStr);
  if (!Number.isInteger(id) || !sig) return null;
  if (kind === 'a' && id === 0) {
    return sig === (await hmac(`a.0|${env.ADMIN_PASSWORD}`)) ? { kind: 'admin' } : null;
  }
  if (kind === 'p') {
    const row = await env.DB.prepare('SELECT id, name, username, password_hash, must_change FROM people WHERE id = ?').bind(id).first();
    if (!row || !row.password_hash) return null;
    if (sig !== (await hmac(`p.${id}|${row.password_hash}`))) return null;
    return { kind: 'profile', profileId: row.id, name: row.name, username: row.username, mustChange: !!row.must_change };
  }
  return null;
}

// Host může mít v cookie víc klíčů (hesel). Vrací ty, které jsou pořád platné.
async function readGuestKeys(req, env) {
  const raw = getCookie(req, GUEST_COOKIE);
  if (!raw) return [];
  const parts = raw.split('~').slice(0, MAX_GUEST_KEYS).map((k) => k.split('.')).filter(([k, id, sig]) => k === 'g' && /^\d+$/.test(id) && sig);
  if (!parts.length) return [];
  const rows = (await env.DB.prepare(
    `SELECT a.id, a.password, a.role_id, a.owner_id FROM access a JOIN roles r ON r.id = a.role_id AND r.owner_id = a.owner_id
     WHERE a.id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(parts.map(([, id]) => Number(id)))).all()).results;
  const keys = [];
  for (const [, id, sig] of parts) {
    const row = rows.find((r) => r.id === Number(id));
    if (row && sig === (await hmac(`g.${row.id}|${row.password}`))) keys.push({ raw: `g.${row.id}.${sig}`, accessId: row.id, roleId: row.role_id, ownerId: row.owner_id });
  }
  return keys;
}

async function body(req) {
  if (!(req.headers.get('content-type') || '').includes('application/json')) throw new HttpError(415, 'Očekávám JSON.');
  try { return await req.json(); } catch { throw new HttpError(400, 'Neplatná data.'); }
}

function checkOrigin(req) {
  if (req.method === 'GET' || req.method === 'HEAD') return;
  const origin = req.headers.get('origin');
  if (origin && origin !== new URL(req.url).origin) throw new HttpError(403, 'Požadavek z cizí stránky.');
}

const str = (v, max, field) => {
  const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
  if (s.length > max) throw new HttpError(400, `${field}: text je moc dlouhý (max ${max} znaků).`);
  return s;
};
const intOrNull = (v, field) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(/\s/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new HttpError(400, `${field}: zadejte číslo.`);
  return Math.round(n);
};
const httpUrl = (v, field) => {
  const s = str(v, 2000, field);
  if (!s) return '';
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.href;
  } catch {}
  throw new HttpError(400, `${field}: zadejte celou adresu začínající https://`);
};
const token = (v) => {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{20,64}$/.test(v)) throw new HttpError(400, 'Chybí identifikace prohlížeče, obnovte stránku.');
  return v;
};
const newProfilePassword = (v) => {
  const pw = typeof v === 'string' ? v : '';
  if (pw.length < 8) throw new HttpError(400, 'Heslo musí mít aspoň 8 znaků.');
  if (pw.length > 200) throw new HttpError(400, 'Heslo je moc dlouhé.');
  return pw;
};
const usernameOf = (v) => {
  const u = str(v, 40, 'Přihlašovací jméno').toLowerCase();
  if (!/^[\p{L}\p{N}._-]{2,40}$/u.test(u)) throw new HttpError(400, 'Přihlašovací jméno: 2–40 znaků, jen písmena, číslice, tečka, pomlčka nebo podtržítko.');
  if (u === 'admin') throw new HttpError(400, 'Jméno „admin“ je vyhrazené pro hlavního správce.');
  return u;
};

/* ---------- přihlášení a ochrana proti hádání hesel ---------- */

async function checkRate(req, env) {
  const ip = req.headers.get('cf-connecting-ip') || 'local';
  const now = Math.floor(Date.now() / 1000);
  const row = await env.DB.prepare('SELECT count, first_at FROM login_failures WHERE ip = ?').bind(ip).first();
  if (row && now - row.first_at < FAIL_WINDOW && row.count >= MAX_FAILS)
    throw new HttpError(429, 'Příliš mnoho pokusů. Zkuste to znovu za 15 minut.');
  return {
    async fail() {
      if (!row || now - row.first_at >= FAIL_WINDOW)
        await env.DB.prepare('INSERT INTO login_failures (ip, count, first_at) VALUES (?, 1, ?) ON CONFLICT(ip) DO UPDATE SET count = 1, first_at = excluded.first_at').bind(ip, now).run();
      else await env.DB.prepare('UPDATE login_failures SET count = count + 1 WHERE ip = ?').bind(ip).run();
    },
    async ok() { if (row) await env.DB.prepare('DELETE FROM login_failures WHERE ip = ?').bind(ip).run(); },
  };
}

// Přihlášení hosta přidá heslo k těm, která už v prohlížeči má.
async function guestLogin(req, env) {
  const { password, profile } = await body(req);
  const rate = await checkRate(req, env);
  const pw = str(password, 200, 'Heslo');
  const slug = typeof profile === 'string' ? profile : '';
  // Heslo platí jen pro profil, jehož odkaz host otevřel.
  const row = pw && slug && (await env.DB.prepare(
    `SELECT a.id, a.password FROM access a JOIN people p ON p.id = a.owner_id JOIN roles r ON r.id = a.role_id AND r.owner_id = a.owner_id
     WHERE p.slug = ? AND a.password = ?`).bind(slug, pw).first());
  if (!row) { await rate.fail(); throw new HttpError(401, 'Neznámé heslo.'); }
  await rate.ok();
  const keys = (await readGuestKeys(req, env)).filter((k) => k.accessId !== row.id).map((k) => k.raw);
  keys.unshift(await signKey('g', row.id, row.password));
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, GUEST_COOKIE, keys.slice(0, MAX_GUEST_KEYS).join('~'), SESSION_DAYS * 86400) });
}

async function adminLogin(req, env) {
  const b = await body(req);
  const rate = await checkRate(req, env);
  const username = str(b.username, 60, 'Jméno').toLowerCase();
  const pw = typeof b.password === 'string' ? b.password : '';
  let value = null;
  if (username === 'admin') {
    if (pw && (await safeEqual(pw, env.ADMIN_PASSWORD))) value = await signKey('a', 0, env.ADMIN_PASSWORD);
  } else if (username && pw) {
    const row = await env.DB.prepare('SELECT id, password_hash FROM people WHERE username = ? COLLATE NOCASE').bind(username).first();
    if (row && row.password_hash && (await checkPassword(pw, row.password_hash))) value = await signKey('p', row.id, row.password_hash);
  }
  if (!value) { await rate.fail(); throw new HttpError(401, 'Špatné jméno nebo heslo.'); }
  await rate.ok();
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, ADMIN_COOKIE, value, SESSION_DAYS * 86400) });
}

/* ---------- směrování ---------- */

async function api(req, env, url) {
  checkOrigin(req);
  const p = url.pathname.slice(4); // bez "/api"
  const m = req.method;
  let mt;

  if (p === '/login' && m === 'POST') return guestLogin(req, env);
  if (p === '/who' && m === 'GET') {
    // Jméno profilu podle odkazu, aby přihlašovací stránka věděla, čí seznam to je.
    const row = await env.DB.prepare('SELECT id, name FROM people WHERE slug = ?').bind(url.searchParams.get('p') || '').first();
    if (!row) throw new HttpError(404, 'Tento odkaz neplatí. Požádejte o nový.');
    return json({ id: row.id, name: row.name });
  }
  if (p === '/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, GUEST_COOKIE, '', 0) });
  if (p === '/admin/login' && m === 'POST') return adminLogin(req, env);
  if (p === '/admin/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, ADMIN_COOKIE, '', 0) });

  if (p.startsWith('/admin/')) {
    const s = await readAdminSession(req, env);
    if (!s) throw new HttpError(401, 'Přihlaste se.');
    const sub = p.slice(6);
    if (s.kind === 'admin') return superApi(req, env, sub, m);
    return profileApi(req, env, url, sub, m, s);
  }

  const keys = await readGuestKeys(req, env);
  if (!keys.length) throw new HttpError(401, 'Přihlaste se heslem.');
  if (p === '/lists' && m === 'GET') return json(await guestLists(env, keys, req.headers.get('x-token') || ''));
  if ((mt = p.match(/^\/gifts\/(\d+)\/(reserve|unreserve|join|remove)$/)) && m === 'POST')
    return claimAction(req, env, keys, Number(mt[1]), mt[2]);
  throw new HttpError(404, 'Nenalezeno.');
}

/* ---------- hosté ---------- */

// Dárek je pro hosta viditelný, když má zaškrtnutou některou z rolí, ke kterým host zadal heslo.
// Role patří vždy jednomu profilu, takže heslo od Petra neodkryje nic z Janina seznamu.
const VISIBLE_SQL = `
  FROM gifts g JOIN people p ON p.id = g.person_id
  WHERE EXISTS (SELECT 1 FROM gift_roles gr JOIN roles r ON r.id = gr.role_id AND r.owner_id = g.person_id
                WHERE gr.gift_id = g.id AND gr.role_id IN (SELECT value FROM json_each(?1)))`;
const roleIds = (keys) => JSON.stringify([...new Set(keys.map((k) => k.roleId))]);

async function guestLists(env, keys, myToken) {
  const roleNames = (await env.DB.prepare('SELECT r.name, p.name AS pname FROM roles r JOIN people p ON p.id = r.owner_id WHERE r.id IN (SELECT value FROM json_each(?))')
    .bind(roleIds(keys)).all()).results;
  const gifts = (await env.DB.prepare(
    `SELECT g.id, g.person_id, p.name AS person_name, g.title, g.description, g.link, g.discount_code, g.price, g.image_id, g.is_group
     ${VISIBLE_SQL} ORDER BY p.sort, p.id, g.sort, g.id`).bind(roleIds(keys)).all()).results;
  const ids = gifts.map((g) => g.id);
  const claims = ids.length
    ? (await env.DB.prepare(`SELECT id, gift_id, token, name, contact, amount FROM claims WHERE gift_id IN (SELECT value FROM json_each(?)) ORDER BY created_at, id`)
        .bind(JSON.stringify(ids)).all()).results
    : [];
  const byGift = new Map();
  for (const c of claims) (byGift.get(c.gift_id) || byGift.set(c.gift_id, []).get(c.gift_id)).push(c);

  const lists = [];
  for (const g of gifts) {
    let list = lists.find((l) => l.person.id === g.person_id);
    if (!list) lists.push((list = { person: { id: g.person_id, name: g.person_name }, gifts: [] }));
    const cs = byGift.get(g.id) || [];
    const mine = !!myToken && cs.some((c) => c.token === myToken);
    const item = {
      id: g.id, title: g.title, description: g.description, link: g.link, discountCode: g.discount_code,
      price: g.price, image: g.image_id ? `/img/${g.image_id}` : null, isGroup: !!g.is_group,
    };
    if (!g.is_group) item.status = { reserved: cs.length > 0, mine };
    else {
      const total = cs.reduce((a, c) => a + (c.amount || 0), 0);
      item.status = { count: cs.length, total, mine, full: g.price != null && total >= g.price };
      // Účastníky (jméno, částku) vidí každý, kdo dárek vidí, aby šel příspěvek upravit odkudkoli.
      // Kontakt na zakladatele vidí jen ti, kdo se do sbírky zapojili.
      item.status.members = cs.map((c) => ({ id: c.id, name: c.name, amount: c.amount, mine: !!myToken && c.token === myToken }));
      if (mine) item.status.organizer = cs[0] ? { name: cs[0].name, contact: cs[0].contact } : null;
    }
    list.gifts.push(item);
  }
  return { access: roleNames.map((r) => `${r.pname}: ${r.name}`), lists };
}

async function claimAction(req, env, keys, giftId, action) {
  const b = await body(req);
  const t = token(b.token);
  const g = await env.DB.prepare(`SELECT g.id, g.is_group, g.price ${VISIBLE_SQL} AND g.id = ?2`).bind(roleIds(keys), giftId).first();
  if (!g) throw new HttpError(404, 'Dárek nebyl nalezen.');

  if (action === 'reserve') {
    if (g.is_group) throw new HttpError(400, 'Na tento dárek se skládá více lidí, použijte „Přidat se“.');
    // Jediný příkaz = atomické: když dva klepnou naráz, projde jen první.
    const r = await env.DB.prepare('INSERT INTO claims (gift_id, token) SELECT ?1, ?2 WHERE NOT EXISTS (SELECT 1 FROM claims WHERE gift_id = ?1)').bind(g.id, t).run();
    if (!r.meta.changes) throw new HttpError(409, 'Dárek už mezitím někdo zarezervoval.');
  } else if (action === 'unreserve') {
    // Rezervaci může zrušit kdokoli, kdo je přihlášený a dárek vidí (třeba ten, kdo ji udělal, na jiném zařízení).
    const r = await env.DB.prepare('DELETE FROM claims WHERE gift_id = ?').bind(g.id).run();
    if (!r.meta.changes) throw new HttpError(404, 'Dárek už rezervovaný není.');
  } else if (action === 'remove') {
    const claimId = Number(b.claimId);
    const r = Number.isInteger(claimId) && (await env.DB.prepare('DELETE FROM claims WHERE gift_id = ? AND id = ?').bind(g.id, claimId).run());
    if (!r || !r.meta.changes) throw new HttpError(404, 'Příspěvek už ve sbírce není.');
  } else if (action === 'join') {
    if (!g.is_group) throw new HttpError(400, 'Tento dárek se jen rezervuje.');
    const name = str(b.name, 80, 'Jméno');
    const contact = str(b.contact, 120, 'Kontakt');
    const amount = intOrNull(b.amount, 'Částka');
    if (!name) throw new HttpError(400, 'Napište prosím své jméno, ať o sobě ostatní ve sbírce vědí.');
    const r = await env.DB.prepare(
      `INSERT INTO claims (gift_id, token, name, contact, amount)
       SELECT ?1, ?2, ?3, ?4, ?5 WHERE NOT EXISTS (SELECT 1 FROM claims WHERE gift_id = ?1 AND token = ?2)`).bind(g.id, t, name, contact, amount).run();
    if (!r.meta.changes) throw new HttpError(409, 'Do této sbírky už jste zapojeni.');
  }
  return json({ ok: true });
}

async function image(req, env, url) {
  const id = url.pathname.slice(5);
  if (!/^[a-f0-9]{32}$/.test(id)) return new Response('Nenalezeno', { status: 404 });
  let allowed = false;
  const keys = await readGuestKeys(req, env);
  if (keys.length) allowed = !!(await env.DB.prepare(`SELECT 1 ${VISIBLE_SQL} AND g.image_id = ?2`).bind(roleIds(keys), id).first());
  if (!allowed) {
    const a = await readAdminSession(req, env);
    if (a && a.kind === 'profile') {
      const row = await env.DB.prepare('SELECT owner_id FROM images WHERE id = ?').bind(id).first();
      allowed = !!row && row.owner_id === a.profileId;
    }
  }
  if (!allowed) return new Response('Nenalezeno', { status: 404 });
  const row = await env.DB.prepare('SELECT mime, data FROM images WHERE id = ?').bind(id).first();
  if (!row) return new Response('Nenalezeno', { status: 404 });
  return new Response(new Uint8Array(row.data), { headers: { 'content-type': row.mime, 'cache-control': 'private, max-age=604800, immutable' } });
}

/* ---------- hlavní správce: jen profily ---------- */

async function superApi(req, env, p, m) {
  let mt;
  if (p === '/me' && m === 'GET') return json({ kind: 'admin' });
  if (p === '/profiles' && m === 'GET') {
    const rows = (await env.DB.prepare(
      `SELECT id, name, username, must_change, password_hash IS NOT NULL AS has_pw,
              (SELECT COUNT(*) FROM gifts WHERE person_id = people.id) AS gifts
       FROM people ORDER BY sort, id`).all()).results;
    return json({ profiles: rows.map((r) => ({ id: r.id, name: r.name, username: r.username, mustChange: !!r.must_change, hasPassword: !!r.has_pw, gifts: r.gifts })) });
  }
  if (p === '/profiles' && m === 'POST') {
    const b = await body(req);
    const name = str(b.name, 60, 'Jméno');
    if (!name) throw new HttpError(400, 'Zadejte jméno, které uvidí hosté.');
    const username = usernameOf(b.username);
    const hash = await hashPassword(newProfilePassword(b.password));
    if (await env.DB.prepare('SELECT 1 FROM people WHERE username = ? COLLATE NOCASE').bind(username).first()) throw new HttpError(400, 'Toto přihlašovací jméno už existuje.');
    const r = await env.DB.prepare(
      'INSERT INTO people (name, username, password_hash, must_change, slug, sort) VALUES (?, ?, ?, 1, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM people))')
      .bind(name, username, hash, newSlug()).run();
    const id = r.meta.last_row_id;
    await env.DB.batch(DEFAULT_ROLES.map((n, i) => env.DB.prepare('INSERT INTO roles (name, sort, owner_id) VALUES (?, ?, ?)').bind(n, i + 1, id)));
    return json({ ok: true, id });
  }
  if ((mt = p.match(/^\/profiles\/(\d+)$/))) {
    const id = Number(mt[1]);
    const prof = await env.DB.prepare('SELECT id FROM people WHERE id = ?').bind(id).first();
    if (!prof) throw new HttpError(404, 'Profil nebyl nalezen.');
    if (m === 'PUT') {
      const b = await body(req);
      const name = str(b.name, 60, 'Jméno');
      if (!name) throw new HttpError(400, 'Zadejte jméno, které uvidí hosté.');
      const username = usernameOf(b.username);
      if (await env.DB.prepare('SELECT 1 FROM people WHERE username = ? COLLATE NOCASE AND id <> ?').bind(username, id).first()) throw new HttpError(400, 'Toto přihlašovací jméno už existuje.');
      const stmts = [env.DB.prepare('UPDATE people SET name = ?, username = ? WHERE id = ?').bind(name, username, id)];
      // Nové heslo od správce je jen dočasné – profil si ho musí při přihlášení změnit.
      if (b.password) stmts.push(env.DB.prepare('UPDATE people SET password_hash = ?, must_change = 1 WHERE id = ?').bind(await hashPassword(newProfilePassword(b.password)), id));
      await env.DB.batch(stmts);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM claims WHERE gift_id IN (SELECT id FROM gifts WHERE person_id = ?)').bind(id),
        env.DB.prepare('DELETE FROM gift_roles WHERE gift_id IN (SELECT id FROM gifts WHERE person_id = ?)').bind(id),
        env.DB.prepare('DELETE FROM images WHERE owner_id = ? OR id IN (SELECT image_id FROM gifts WHERE person_id = ?)').bind(id, id),
        env.DB.prepare('DELETE FROM gifts WHERE person_id = ?').bind(id),
        env.DB.prepare('DELETE FROM access WHERE owner_id = ? OR person_id = ?').bind(id, id),
        env.DB.prepare('DELETE FROM roles WHERE owner_id = ?').bind(id),
        env.DB.prepare('DELETE FROM people WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }
  if (p === '/profiles/order' && m === 'POST') {
    const { ids } = await body(req);
    if (!Array.isArray(ids) || ids.length > 200) throw new HttpError(400, 'Neplatné pořadí.');
    await env.DB.batch(ids.map((id, i) => env.DB.prepare('UPDATE people SET sort = ? WHERE id = ?').bind(i + 1, Number(id))));
    return json({ ok: true });
  }
  throw new HttpError(404, 'Nenalezeno.');
}

/* ---------- profil: vlastní dárky, role a hesla pro hosty ---------- */

async function profileApi(req, env, url, p, m, s) {
  const me = s.profileId;
  let mt;

  if (p === '/me' && m === 'GET') return json({ kind: 'profile', name: s.name, username: s.username, mustChange: s.mustChange });
  if (p === '/password' && m === 'POST') {
    const b = await body(req);
    const row = await env.DB.prepare('SELECT password_hash FROM people WHERE id = ?').bind(me).first();
    if (!(await checkPassword(typeof b.current === 'string' ? b.current : '', row.password_hash))) throw new HttpError(400, 'Současné heslo nesouhlasí.');
    const pw = newProfilePassword(b.password);
    if (pw === b.current) throw new HttpError(400, 'Nové heslo musí být jiné než současné.');
    const hash = await hashPassword(pw);
    await env.DB.prepare('UPDATE people SET password_hash = ?, must_change = 0 WHERE id = ?').bind(hash, me).run();
    // Změna hesla zneplatní staré přihlášení, proto rovnou vydáme nové.
    return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, ADMIN_COOKIE, await signKey('p', me, hash), SESSION_DAYS * 86400) });
  }
  if (s.mustChange) throw new HttpError(403, 'Nejdřív si změňte heslo.', { mustChange: true });

  const ownGift = async (id) => {
    const g = await env.DB.prepare('SELECT * FROM gifts WHERE id = ? AND person_id = ?').bind(id, me).first();
    if (!g) throw new HttpError(404, 'Dárek nebyl nalezen.');
    return g;
  };
  const ownRole = async (id) => {
    const r = await env.DB.prepare('SELECT id FROM roles WHERE id = ? AND owner_id = ?').bind(Number(id), me).first();
    if (!r) throw new HttpError(400, 'Vyberte roli.');
    return r.id;
  };

  if (p === '/data' && m === 'GET') {
    const roles = (await env.DB.prepare('SELECT id, name FROM roles WHERE owner_id = ? ORDER BY sort, id').bind(me).all()).results;
    const access = (await env.DB.prepare('SELECT id, label, password, role_id AS roleId FROM access WHERE owner_id = ? ORDER BY id').bind(me).all()).results;
    const gifts = (await env.DB.prepare(
      `SELECT g.*, (SELECT json_group_array(role_id) FROM gift_roles WHERE gift_id = g.id) AS role_ids
       FROM gifts g WHERE g.person_id = ? ORDER BY g.sort, g.id`).bind(me).all()).results
      // Záměrně bez informace o rezervacích – má to být překvapení.
      .map((g) => ({
        id: g.id, title: g.title, description: g.description, link: g.link, discountCode: g.discount_code,
        price: g.price, imageId: g.image_id, isGroup: !!g.is_group, roles: JSON.parse(g.role_ids || '[]'),
      }));
    const slug = (await env.DB.prepare('SELECT slug FROM people WHERE id = ?').bind(me).first()).slug;
    return json({ kind: 'profile', name: s.name, username: s.username, slug, roles, access, gifts });
  }
  if (p === '/link' && m === 'POST') {
    // Nový odkaz: starý přestane fungovat, už přihlášení hosté zůstanou přihlášení.
    const slug = newSlug();
    await env.DB.prepare('UPDATE people SET slug = ? WHERE id = ?').bind(slug, me).run();
    return json({ ok: true, slug });
  }

  // --- dárky
  if (p === '/gifts' && m === 'POST') {
    const f = await giftFields(env, await body(req), me);
    const r = await env.DB.prepare(
      `INSERT INTO gifts (person_id, title, description, link, discount_code, price, image_id, is_group, sort)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, (SELECT COALESCE(MAX(sort), 0) + 1 FROM gifts WHERE person_id = ?1))`)
      .bind(me, f.title, f.description, f.link, f.discountCode, f.price, f.imageId, f.isGroup).run();
    await setGiftRoles(env, r.meta.last_row_id, f.roles, me);
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/gifts\/(\d+)$/))) {
    const g = await ownGift(Number(mt[1]));
    const claims = (await env.DB.prepare('SELECT COUNT(*) AS n FROM claims WHERE gift_id = ?').bind(g.id).first()).n;
    if (m === 'PUT') {
      const b = await body(req);
      const f = await giftFields(env, b, me, g.image_id);
      if (claims && f.isGroup !== g.is_group && !b.force)
        throw new HttpError(409, 'Pozor, tento dárek už někdo rezervoval nebo se na něj skládá. Změnou typu se rezervace zruší.', { reserved: true });
      const stmts = [env.DB.prepare(
        'UPDATE gifts SET title = ?, description = ?, link = ?, discount_code = ?, price = ?, image_id = ?, is_group = ? WHERE id = ?')
        .bind(f.title, f.description, f.link, f.discountCode, f.price, f.imageId, f.isGroup, g.id)];
      if (claims && f.isGroup !== g.is_group) stmts.push(env.DB.prepare('DELETE FROM claims WHERE gift_id = ?').bind(g.id));
      if (g.image_id && g.image_id !== f.imageId) stmts.push(env.DB.prepare('DELETE FROM images WHERE id = ?').bind(g.image_id));
      await env.DB.batch(stmts);
      await setGiftRoles(env, g.id, f.roles, me);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      if (claims && url.searchParams.get('force') !== '1')
        throw new HttpError(409, 'Pozor, tento dárek už někdo rezervoval nebo se na něj skládá. Opravdu ho smazat?', { reserved: true });
      const stmts = [
        env.DB.prepare('DELETE FROM claims WHERE gift_id = ?').bind(g.id),
        env.DB.prepare('DELETE FROM gift_roles WHERE gift_id = ?').bind(g.id),
        env.DB.prepare('DELETE FROM gifts WHERE id = ?').bind(g.id),
      ];
      if (g.image_id) stmts.push(env.DB.prepare('DELETE FROM images WHERE id = ?').bind(g.image_id));
      await env.DB.batch(stmts);
      return json({ ok: true });
    }
  }
  if (p === '/gifts/order' && m === 'POST') {
    const { ids } = await body(req);
    if (!Array.isArray(ids) || ids.length > 1000) throw new HttpError(400, 'Neplatné pořadí.');
    for (const id of ids) await ownGift(Number(id));
    await env.DB.batch(ids.map((id, i) => env.DB.prepare('UPDATE gifts SET sort = ? WHERE id = ?').bind(i + 1, Number(id))));
    return json({ ok: true });
  }

  // --- fotky (prohlížeč je předem zmenší)
  if (p === '/images' && m === 'POST') {
    const type = (req.headers.get('content-type') || '').split(';')[0];
    if (!IMAGE_TYPES.includes(type)) throw new HttpError(415, 'Fotka musí být JPEG, WebP nebo PNG.');
    const buf = await req.arrayBuffer();
    if (!buf.byteLength || buf.byteLength > MAX_IMAGE) throw new HttpError(413, 'Fotka je moc velká (max 1,5 MB).');
    const id = [...crypto.getRandomValues(new Uint8Array(16))].map((x) => x.toString(16).padStart(2, '0')).join('');
    await env.DB.prepare('INSERT INTO images (id, mime, data, owner_id) VALUES (?, ?, ?, ?)').bind(id, type, buf, me).run();
    return json({ ok: true, id });
  }

  // --- role
  if (p === '/roles' && m === 'POST') {
    const name = str((await body(req)).name, 40, 'Název role');
    if (!name) throw new HttpError(400, 'Zadejte název role.');
    const r = await env.DB.prepare('INSERT INTO roles (name, sort, owner_id) VALUES (?1, (SELECT COALESCE(MAX(sort), 0) + 1 FROM roles WHERE owner_id = ?2), ?2)').bind(name, me).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/roles\/(\d+)$/))) {
    const id = await ownRole(mt[1]);
    if (m === 'PUT') {
      const name = str((await body(req)).name, 40, 'Název role');
      if (!name) throw new HttpError(400, 'Zadejte název role.');
      await env.DB.prepare('UPDATE roles SET name = ? WHERE id = ?').bind(name, id).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      if (await env.DB.prepare('SELECT 1 FROM access WHERE role_id = ?').bind(id).first())
        throw new HttpError(409, 'Roli používá některé heslo. Nejdřív heslo smažte nebo mu dejte jinou roli.');
      await env.DB.batch([
        env.DB.prepare('DELETE FROM gift_roles WHERE role_id = ?').bind(id),
        env.DB.prepare('DELETE FROM roles WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }

  // --- hesla pro hosty
  if (p === '/access' && m === 'POST') {
    const f = await accessFields(env, await body(req), null, ownRole, me);
    const r = await env.DB.prepare('INSERT INTO access (label, password, role_id, owner_id) VALUES (?, ?, ?, ?)').bind(f.label, f.password, f.roleId, me).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/access\/(\d+)$/))) {
    const id = Number(mt[1]);
    if (!(await env.DB.prepare('SELECT 1 FROM access WHERE id = ? AND owner_id = ?').bind(id, me).first())) throw new HttpError(404, 'Heslo nebylo nalezeno.');
    if (m === 'PUT') {
      const f = await accessFields(env, await body(req), id, ownRole, me);
      await env.DB.prepare('UPDATE access SET label = ?, password = ?, role_id = ? WHERE id = ?').bind(f.label, f.password, f.roleId, id).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      await env.DB.prepare('DELETE FROM access WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }

  throw new HttpError(404, 'Nenalezeno.');
}

async function giftFields(env, b, me, currentImage = null) {
  const title = str(b.title, 120, 'Název');
  if (!title) throw new HttpError(400, 'Zadejte název dárku.');
  const imageId = b.imageId ? String(b.imageId) : null;
  if (imageId && imageId !== currentImage && !(await env.DB.prepare('SELECT 1 FROM images WHERE id = ? AND owner_id = ?').bind(imageId, me).first()))
    throw new HttpError(400, 'Fotka nebyla nalezena, nahrajte ji znovu.');
  const roles = Array.isArray(b.roles) ? [...new Set(b.roles.map(Number).filter(Number.isInteger))] : [];
  return {
    title,
    description: str(b.description, 2000, 'Popis'),
    link: httpUrl(b.link, 'Odkaz'),
    discountCode: str(b.discountCode, 80, 'Slevový kód'),
    price: intOrNull(b.price, 'Cena'),
    imageId,
    isGroup: b.isGroup ? 1 : 0,
    roles,
  };
}

async function setGiftRoles(env, giftId, roles, me) {
  const valid = roles.length
    ? (await env.DB.prepare('SELECT id FROM roles WHERE owner_id = ? AND id IN (SELECT value FROM json_each(?))').bind(me, JSON.stringify(roles)).all()).results.map((r) => r.id)
    : [];
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gift_roles WHERE gift_id = ?').bind(giftId),
    ...valid.map((r) => env.DB.prepare('INSERT INTO gift_roles (gift_id, role_id) VALUES (?, ?)').bind(giftId, r)),
  ]);
}

async function accessFields(env, b, selfId, ownRole, me) {
  const label = str(b.label, 60, 'Popisek');
  const password = str(b.password, 200, 'Heslo');
  if (!label) throw new HttpError(400, 'Zadejte, pro koho heslo je, třeba „Rodina“.');
  if (password.length < 6) throw new HttpError(400, 'Heslo pro hosty musí mít aspoň 6 znaků.');
  const roleId = await ownRole(b.roleId);
  // Kontrola jen mezi hesly tohoto profilu – o heslech jiných profilů se nic nedozví.
  if (await env.DB.prepare('SELECT 1 FROM access WHERE owner_id = ? AND password = ? AND id <> ?').bind(me, password, selfId ?? -1).first())
    throw new HttpError(400, 'Toto heslo už máte u jiné role, zvolte jiné.');
  return { label, password, roleId };
}
