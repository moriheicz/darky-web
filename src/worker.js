// Seznam dárků – Cloudflare Worker
// Hesla i viditelnost se kontrolují tady na serveru: host dostane jen dárky, které jeho role smí vidět.
import { SCHEMA } from './schema.js';

const GUEST_COOKIE = 'host';
const ADMIN_COOKIE = 'spravce';
const SESSION_DAYS = 60;
const MAX_FAILS = 10;
const FAIL_WINDOW = 15 * 60; // s
const MAX_IMAGE = 1.5 * 1024 * 1024;
const IMAGE_TYPES = ['image/jpeg', 'image/webp', 'image/png'];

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

/* ---------- příprava databáze a tajného klíče ---------- */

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
    // Klíč k podepisování přihlášení: z proměnné SESSION_SECRET, jinak se jednou vygeneruje a uloží do databáze.
    secret = env.SESSION_SECRET;
    if (!secret) {
      const gen = b64url(crypto.getRandomValues(new Uint8Array(32)));
      await env.DB.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES ('session_secret', ?)").bind(gen).run();
      secret = (await env.DB.prepare("SELECT value FROM settings WHERE key = 'session_secret'").first()).value;
    }
  })().catch((e) => { ready = null; throw e; }));
}

/* ---------- pomocné funkce ---------- */

const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });

const enc = new TextEncoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

async function hmac(env, text) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

async function safeEqual(env, a, b) {
  const [x, y] = await Promise.all([hmac(env, 'cmp|' + a), hmac(env, 'cmp|' + b)]);
  return x === y;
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

// Cookie = druh.id.podpis; podpis závisí i na aktuálním hesle, takže změna hesla odhlásí všechny, kdo ho používali.
async function makeSession(env, kind, id, password) {
  const body = `${kind}.${id}`;
  return `${body}.${await hmac(env, body + '|' + password)}`;
}

async function readSession(req, env, cookieName) {
  const raw = getCookie(req, cookieName);
  if (!raw) return null;
  const [kind, idStr, sig] = raw.split('.');
  const id = Number(idStr);
  if (!kind || !Number.isInteger(id) || !sig) return null;
  let password = null, session = null;
  if (kind === 'g') {
    const row = await env.DB.prepare('SELECT id, password, role_id, person_id FROM access WHERE id = ?').bind(id).first();
    if (row) { password = row.password; session = { kind, accessId: row.id, roleId: row.role_id, personId: row.person_id }; }
  } else if (kind === 'a' && id === 0 && env.ADMIN_PASSWORD) {
    password = env.ADMIN_PASSWORD; session = { kind, personId: null };
  } else if (kind === 'm') {
    const row = await env.DB.prepare('SELECT id, manager_password FROM people WHERE id = ?').bind(id).first();
    if (row && row.manager_password) { password = row.manager_password; session = { kind, personId: row.id }; }
  }
  if (!session) return null;
  return sig === (await hmac(env, `${kind}.${id}|${password}`)) ? session : null;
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

async function guestLogin(req, env) {
  const { password } = await body(req);
  const rate = await checkRate(req, env);
  const pw = str(password, 200, 'Heslo');
  const row = pw && (await env.DB.prepare('SELECT id, password FROM access WHERE password = ?').bind(pw).first());
  if (!row) { await rate.fail(); throw new HttpError(401, 'Neznámé heslo.'); }
  await rate.ok();
  const value = await makeSession(env, 'g', row.id, row.password);
  return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, GUEST_COOKIE, value, SESSION_DAYS * 86400) });
}

async function adminLogin(req, env) {
  const { password } = await body(req);
  const rate = await checkRate(req, env);
  const pw = str(password, 200, 'Heslo');
  let value = null;
  if (pw && env.ADMIN_PASSWORD && (await safeEqual(env, pw, env.ADMIN_PASSWORD))) value = await makeSession(env, 'a', 0, env.ADMIN_PASSWORD);
  else if (pw) {
    const row = await env.DB.prepare('SELECT id, manager_password FROM people WHERE manager_password = ?').bind(pw).first();
    if (row) value = await makeSession(env, 'm', row.id, row.manager_password);
  }
  if (!value) { await rate.fail(); throw new HttpError(401, 'Neznámé heslo správce.'); }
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
  if (p === '/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, GUEST_COOKIE, '', 0) });
  if (p === '/admin/login' && m === 'POST') return adminLogin(req, env);
  if (p === '/admin/logout' && m === 'POST') return json({ ok: true }, 200, { 'set-cookie': cookieHeader(req, ADMIN_COOKIE, '', 0) });

  if (p.startsWith('/admin/')) {
    const s = await readSession(req, env, ADMIN_COOKIE);
    if (!s) throw new HttpError(401, 'Přihlaste se jako správce.');
    return adminApi(req, env, p.slice(6), m, s);
  }

  const s = await readSession(req, env, GUEST_COOKIE);
  if (!s) throw new HttpError(401, 'Přihlaste se heslem.');
  if (p === '/lists' && m === 'GET') return json(await guestLists(env, s, req.headers.get('x-token') || ''));
  if ((mt = p.match(/^\/gifts\/(\d+)\/(reserve|unreserve|join|remove)$/)) && m === 'POST')
    return claimAction(req, env, s, Number(mt[1]), mt[2]);
  throw new HttpError(404, 'Nenalezeno.');
}

/* ---------- hosté ---------- */

// Dárek je pro hosta viditelný, když jeho role je mezi rolemi dárku a nejde o seznam samotného hosta.
const VISIBLE_SQL = `
  FROM gifts g JOIN people p ON p.id = g.person_id
  WHERE EXISTS (SELECT 1 FROM gift_roles gr WHERE gr.gift_id = g.id AND gr.role_id = ?1)
    AND (?2 IS NULL OR g.person_id <> ?2)`;

async function guestLists(env, s, myToken) {
  const role = await env.DB.prepare('SELECT name FROM roles WHERE id = ?').bind(s.roleId).first();
  const gifts = (await env.DB.prepare(
    `SELECT g.id, g.person_id, p.name AS person_name, p.sort AS psort, g.title, g.description, g.link, g.discount_code, g.price, g.image_id, g.is_group
     ${VISIBLE_SQL} ORDER BY p.sort, p.id, g.sort, g.id`).bind(s.roleId, s.personId).all()).results;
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
  return { role: role ? role.name : '', lists };
}

async function claimAction(req, env, s, giftId, action) {
  const b = await body(req);
  const t = token(b.token);
  const g = await env.DB.prepare(`SELECT g.id, g.is_group, g.price ${VISIBLE_SQL} AND g.id = ?3`).bind(s.roleId, s.personId, giftId).first();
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
    // Odebrání jednoho příspěvku ze sbírky, opět odkudkoli po přihlášení.
    const claimId = Number(b.claimId);
    const r = Number.isInteger(claimId) && (await env.DB.prepare('DELETE FROM claims WHERE gift_id = ? AND id = ?').bind(g.id, claimId).run());
    if (!r || !r.meta.changes) throw new HttpError(404, 'Příspěvek už ve sbírce není.');
  } else if (action === 'join') {
    if (!g.is_group) throw new HttpError(400, 'Tento dárek se jen rezervuje.');
    const name = str(b.name, 80, 'Jméno');
    const contact = str(b.contact, 120, 'Kontakt');
    const amount = intOrNull(b.amount, 'Částka');
    if (!name) throw new HttpError(400, 'Napište prosím své jméno, ať o sobě ostatní ve sbírce vědí.');
    if (!contact) throw new HttpError(400, 'Napište prosím telefon nebo e-mail, ať se můžete domluvit.');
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
  const g = await readSession(req, env, GUEST_COOKIE);
  if (g) allowed = !!(await env.DB.prepare(`SELECT 1 ${VISIBLE_SQL} AND g.image_id = ?3`).bind(g.roleId, g.personId, id).first());
  if (!allowed) {
    const a = await readSession(req, env, ADMIN_COOKIE);
    if (a) allowed = a.kind === 'a' || !!(await env.DB.prepare('SELECT 1 FROM gifts WHERE image_id = ? AND person_id = ?').bind(id, a.personId).first())
      || !(await env.DB.prepare('SELECT 1 FROM gifts WHERE image_id = ?').bind(id).first()); // právě nahraná, ještě neuložená fotka
  }
  if (!allowed) return new Response('Nenalezeno', { status: 404 });
  const row = await env.DB.prepare('SELECT mime, data FROM images WHERE id = ?').bind(id).first();
  if (!row) return new Response('Nenalezeno', { status: 404 });
  return new Response(new Uint8Array(row.data), { headers: { 'content-type': row.mime, 'cache-control': 'private, max-age=604800, immutable' } });
}

/* ---------- správa ---------- */

async function adminApi(req, env, p, m, s) {
  const isAdmin = s.kind === 'a';
  const needAdmin = () => { if (!isAdmin) throw new HttpError(403, 'Tohle může jen hlavní správce.'); };
  const ownGift = async (id) => {
    const g = await env.DB.prepare('SELECT * FROM gifts WHERE id = ?').bind(id).first();
    if (!g || (!isAdmin && g.person_id !== s.personId)) throw new HttpError(404, 'Dárek nebyl nalezen.');
    return g;
  };
  let mt;

  if (p === '/me' && m === 'GET') return json({ kind: isAdmin ? 'admin' : 'manager', personId: s.personId });

  if (p === '/data' && m === 'GET') {
    const people = (await env.DB.prepare('SELECT id, name, sort, manager_password FROM people ORDER BY sort, id').all()).results
      .filter((x) => isAdmin || x.id === s.personId)
      .map((x) => ({ id: x.id, name: x.name, managerPassword: isAdmin ? x.manager_password || '' : undefined }));
    const roles = (await env.DB.prepare('SELECT id, name FROM roles ORDER BY sort, id').all()).results;
    const access = isAdmin ? (await env.DB.prepare('SELECT id, label, password, role_id AS roleId, person_id AS personId FROM access ORDER BY id').all()).results : [];
    const gifts = (await env.DB.prepare(
      `SELECT g.*, (SELECT json_group_array(role_id) FROM gift_roles WHERE gift_id = g.id) AS role_ids
       FROM gifts g WHERE ?1 IS NULL OR g.person_id = ?1 ORDER BY g.sort, g.id`).bind(isAdmin ? null : s.personId).all()).results
      // Záměrně bez informace o rezervacích – má to být překvapení.
      .map((g) => ({
        id: g.id, personId: g.person_id, title: g.title, description: g.description, link: g.link, discountCode: g.discount_code,
        price: g.price, imageId: g.image_id, isGroup: !!g.is_group, roles: JSON.parse(g.role_ids || '[]'),
      }));
    return json({ kind: isAdmin ? 'admin' : 'manager', people, roles, access, gifts });
  }

  // --- dárky
  if (p === '/gifts' && m === 'POST') {
    const b = await body(req);
    const personId = isAdmin ? Number(b.personId) : s.personId;
    if (!(await env.DB.prepare('SELECT 1 FROM people WHERE id = ?').bind(personId).first())) throw new HttpError(400, 'Neznámá osoba.');
    const f = await giftFields(env, b);
    const r = await env.DB.prepare(
      `INSERT INTO gifts (person_id, title, description, link, discount_code, price, image_id, is_group, sort)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM gifts WHERE person_id = ?))`)
      .bind(personId, f.title, f.description, f.link, f.discountCode, f.price, f.imageId, f.isGroup, personId).run();
    await setGiftRoles(env, r.meta.last_row_id, f.roles);
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/gifts\/(\d+)$/))) {
    const g = await ownGift(Number(mt[1]));
    const claims = (await env.DB.prepare('SELECT COUNT(*) AS n FROM claims WHERE gift_id = ?').bind(g.id).first()).n;
    if (m === 'PUT') {
      const b = await body(req);
      const f = await giftFields(env, b);
      if (claims && f.isGroup !== g.is_group && !b.force)
        throw new HttpError(409, 'Pozor, tento dárek už někdo rezervoval nebo se na něj skládá. Změnou typu se rezervace zruší.', { reserved: true });
      const stmts = [env.DB.prepare(
        'UPDATE gifts SET title = ?, description = ?, link = ?, discount_code = ?, price = ?, image_id = ?, is_group = ? WHERE id = ?')
        .bind(f.title, f.description, f.link, f.discountCode, f.price, f.imageId, f.isGroup, g.id)];
      if (claims && f.isGroup !== g.is_group) stmts.push(env.DB.prepare('DELETE FROM claims WHERE gift_id = ?').bind(g.id));
      if (g.image_id && g.image_id !== f.imageId) stmts.push(env.DB.prepare('DELETE FROM images WHERE id = ?').bind(g.image_id));
      await env.DB.batch(stmts);
      await setGiftRoles(env, g.id, f.roles);
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      if (claims && url(req).searchParams.get('force') !== '1')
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
    await env.DB.prepare('INSERT INTO images (id, mime, data) VALUES (?, ?, ?)').bind(id, type, buf).run();
    return json({ ok: true, id });
  }

  // --- osoby (seznamy)
  if (p === '/people' && m === 'POST') {
    needAdmin();
    const b = await body(req);
    const name = str(b.name, 60, 'Jméno');
    if (!name) throw new HttpError(400, 'Zadejte jméno.');
    const mp = await managerPw(env, b.managerPassword, null);
    const r = await env.DB.prepare('INSERT INTO people (name, manager_password, sort) VALUES (?, ?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM people))').bind(name, mp).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/people\/(\d+)$/))) {
    needAdmin();
    const id = Number(mt[1]);
    if (m === 'PUT') {
      const b = await body(req);
      const name = str(b.name, 60, 'Jméno');
      if (!name) throw new HttpError(400, 'Zadejte jméno.');
      await env.DB.prepare('UPDATE people SET name = ?, manager_password = ? WHERE id = ?').bind(name, await managerPw(env, b.managerPassword, id), id).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      const n = (await env.DB.prepare('SELECT COUNT(*) AS n FROM gifts WHERE person_id = ?').bind(id).first()).n;
      if (n) throw new HttpError(409, 'Seznam není prázdný. Nejdřív smažte jeho dárky.');
      await env.DB.batch([
        env.DB.prepare('UPDATE access SET person_id = NULL WHERE person_id = ?').bind(id),
        env.DB.prepare('DELETE FROM people WHERE id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
  }

  // --- role
  if (p === '/roles' && m === 'POST') {
    needAdmin();
    const name = str((await body(req)).name, 40, 'Název role');
    if (!name) throw new HttpError(400, 'Zadejte název role.');
    const r = await env.DB.prepare('INSERT INTO roles (name, sort) VALUES (?, (SELECT COALESCE(MAX(sort), 0) + 1 FROM roles))').bind(name).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/roles\/(\d+)$/))) {
    needAdmin();
    const id = Number(mt[1]);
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

  // --- přístupová hesla hostů
  if (p === '/access' && m === 'POST') {
    needAdmin();
    const f = await accessFields(env, await body(req), null);
    const r = await env.DB.prepare('INSERT INTO access (label, password, role_id, person_id) VALUES (?, ?, ?, ?)').bind(f.label, f.password, f.roleId, f.personId).run();
    return json({ ok: true, id: r.meta.last_row_id });
  }
  if ((mt = p.match(/^\/access\/(\d+)$/))) {
    needAdmin();
    const id = Number(mt[1]);
    if (m === 'PUT') {
      const f = await accessFields(env, await body(req), id);
      await env.DB.prepare('UPDATE access SET label = ?, password = ?, role_id = ?, person_id = ? WHERE id = ?').bind(f.label, f.password, f.roleId, f.personId, id).run();
      return json({ ok: true });
    }
    if (m === 'DELETE') {
      await env.DB.prepare('DELETE FROM access WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }

  throw new HttpError(404, 'Nenalezeno.');
}

const url = (req) => new URL(req.url);

async function giftFields(env, b) {
  const title = str(b.title, 120, 'Název');
  if (!title) throw new HttpError(400, 'Zadejte název dárku.');
  const imageId = b.imageId ? String(b.imageId) : null;
  if (imageId && !(await env.DB.prepare('SELECT 1 FROM images WHERE id = ?').bind(imageId).first())) throw new HttpError(400, 'Fotka nebyla nalezena, nahrajte ji znovu.');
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

async function setGiftRoles(env, giftId, roles) {
  const valid = roles.length
    ? (await env.DB.prepare('SELECT id FROM roles WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(roles)).all()).results.map((r) => r.id)
    : [];
  await env.DB.batch([
    env.DB.prepare('DELETE FROM gift_roles WHERE gift_id = ?').bind(giftId),
    ...valid.map((r) => env.DB.prepare('INSERT INTO gift_roles (gift_id, role_id) VALUES (?, ?)').bind(giftId, r)),
  ]);
}

async function managerPw(env, v, selfId) {
  const pw = str(v, 200, 'Heslo správce seznamu');
  if (!pw) return null;
  if (pw.length < 6) throw new HttpError(400, 'Heslo správce seznamu musí mít aspoň 6 znaků.');
  if (pw === env.ADMIN_PASSWORD) throw new HttpError(400, 'Heslo nesmí být stejné jako hlavní heslo správce.');
  const dup = await env.DB.prepare('SELECT id FROM people WHERE manager_password = ? AND id <> ?').bind(pw, selfId ?? -1).first()
    || await env.DB.prepare('SELECT id FROM access WHERE password = ?').bind(pw).first();
  if (dup) throw new HttpError(400, 'Toto heslo už se používá jinde, zvolte jiné.');
  return pw;
}

async function accessFields(env, b, selfId) {
  const label = str(b.label, 60, 'Popisek');
  const password = str(b.password, 200, 'Heslo');
  const roleId = Number(b.roleId);
  const personId = b.personId ? Number(b.personId) : null;
  if (!label) throw new HttpError(400, 'Zadejte popisek, třeba „Rodina“.');
  if (password.length < 4) throw new HttpError(400, 'Heslo musí mít aspoň 4 znaky.');
  if (password === env.ADMIN_PASSWORD) throw new HttpError(400, 'Heslo pro hosty nesmí být stejné jako heslo správce.');
  if (!(await env.DB.prepare('SELECT 1 FROM roles WHERE id = ?').bind(roleId).first())) throw new HttpError(400, 'Vyberte roli.');
  if (personId && !(await env.DB.prepare('SELECT 1 FROM people WHERE id = ?').bind(personId).first())) throw new HttpError(400, 'Neznámá osoba.');
  if (await env.DB.prepare('SELECT 1 FROM access WHERE password = ? AND id <> ?').bind(password, selfId ?? -1).first()
    || await env.DB.prepare('SELECT 1 FROM people WHERE manager_password = ?').bind(password).first())
    throw new HttpError(400, 'Toto heslo už se používá jinde, zvolte jiné.');
  return { label, password, roleId, personId };
}
