// Společné pomocníky pro stránku hostů i správy.
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const kc = (n) => (n == null ? '' : new Intl.NumberFormat('cs-CZ').format(n) + ' Kč');
const $ = (s, r = document) => r.querySelector(s);

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: { ...(opts.headers || {}) }, credentials: 'same-origin' };
  if (opts.json !== undefined) { init.body = JSON.stringify(opts.json); init.headers['content-type'] = 'application/json'; }
  if (opts.body) init.body = opts.body;
  const res = await fetch('/api' + path, init);
  let data = {};
  try { data = await res.json(); } catch {}
  if (!res.ok) { const e = new Error(data.error || 'Spojení se nepovedlo, zkuste to znovu.'); e.status = res.status; e.data = data; throw e; }
  return data;
}

function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast'; t.setAttribute('role', 'status'); t.textContent = msg;
  document.body.append(t);
  setTimeout(() => t.remove(), 2800);
}

// Potvrzovací dialog místo window.confirm
function ask(title, text, okLabel = 'Ano', danger = false) {
  return new Promise((resolve) => {
    const d = document.createElement('dialog');
    d.innerHTML = `<form method="dialog"><h2>${esc(title)}</h2><p>${esc(text)}</p>
      <div class="dlg-actions"><button class="btn ghost" value="no">Zpět</button><button class="btn ${danger ? 'danger' : ''}" value="yes">${esc(okLabel)}</button></div></form>`;
    document.body.append(d);
    d.addEventListener('close', () => { resolve(d.returnValue === 'yes'); d.remove(); });
    d.showModal();
  });
}

const GIFT_SVG = `<svg viewBox="0 0 120 110" aria-hidden="true">
  <rect x="14" y="44" width="92" height="60" rx="6" fill="#b3294f"/><rect x="14" y="44" width="92" height="10" fill="#0002"/>
  <rect x="8" y="30" width="104" height="20" rx="5" fill="#8c1c3a"/>
  <rect x="53" y="30" width="14" height="74" fill="#e2b04a"/><rect x="53" y="30" width="4" height="74" fill="#fff4"/>
  <path d="M60 30c-10-18-34-22-34-8 0 9 18 10 34 8zM60 30c10-18 34-22 34-8 0 9-18 10-34 8z" fill="#e2b04a"/>
  <circle cx="60" cy="29" r="6" fill="#c8901f"/></svg>`;
