// HTML pages of the web mode. No JavaScript and no outside resources: the CSP allows inline styles only.

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const CSS = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1b;--muted:#66645e;--line:#dedbd3;--accent:#0b6b4f;--accent-ink:#fff;--err:#a3261b;--err-bg:#fbeceb;--ok-bg:#e8f3ee;color-scheme:light}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--card:#20201d;--ink:#ecebe6;--muted:#a3a097;--line:#3a3934;--accent:#3fb68b;--accent-ink:#0d1f18;--err:#f08a80;--err-bg:#3a1f1c;--ok-bg:#16302a;color-scheme:dark}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;padding:2rem 1rem}
main{max-width:34rem;margin:0 auto}
h1{font-size:1.45rem;margin:0 0 .25rem}
h2{font-size:1.05rem;margin:0 0 .75rem}
p{margin:.5rem 0}
.sub{color:var(--muted);margin:0 0 1.5rem}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:1.25rem;margin:0 0 1rem}
label{display:block;font-weight:600;font-size:.92rem;margin:1rem 0 .3rem}
label:first-of-type{margin-top:0}
.hint{font-weight:400;color:var(--muted);font-size:.85rem;display:block;margin-top:.15rem}
input[type=text],input[type=password]{width:100%;padding:.6rem .7rem;border:1px solid var(--line);border-radius:7px;background:var(--bg);color:var(--ink);font:inherit}
input:focus{outline:2px solid var(--accent);outline-offset:1px}
button{margin-top:1.25rem;padding:.65rem 1.1rem;border:0;border-radius:7px;background:var(--accent);color:var(--accent-ink);font:inherit;font-weight:600;cursor:pointer}
.err{background:var(--err-bg);color:var(--err);border-radius:7px;padding:.7rem .9rem;margin:0 0 1rem}
.ok{background:var(--ok-bg);border-radius:7px;padding:.7rem .9rem;margin:0 0 1rem}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.9em;background:var(--bg);border:1px solid var(--line);border-radius:5px;padding:.1rem .35rem;overflow-wrap:anywhere}
footer{color:var(--muted);font-size:.8rem;text-align:center;margin-top:2rem}
`;

function shell(title: string, body: string, extraHead = ""): string {
  return `<!doctype html>
<html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>${esc(title)} – Számlázz.hu MCP</title>${extraHead}<style>${CSS}</style></head>
<body><main>${body}<footer>Számlázz.hu MCP szerver</footer></main></body></html>`;
}

const errorBox = (error?: string) => (error ? `<div class="err" role="alert">${esc(error)}</div>` : "");

export interface SetupValues {
  company_name?: string;
  company_id?: string;
}

export function setupPage(opts: { error?: string; values?: SetupValues; codeHint?: string }): string {
  const v = opts.values ?? {};
  return shell(
    "Beállítás",
    `<h1>Számlázz.hu MCP beállítása</h1>
<p class="sub">Egyetlen cég adható meg, egyszer: mentés után a felületen semmi nem módosítható. Az Agent API kulcs titkosítva kerül a szerverre; a jelszóval jelentkezel be, amikor egy asszisztenst (pl. Claude) csatlakoztatsz.</p>
${errorBox(opts.error)}
<form class="card" method="post" action="/setup" autocomplete="off">
  <label for="setup_code">Beállítókód<span class="hint">${esc(opts.codeHint ?? "A szerver indításkor kiírja a naplóba.")}</span></label>
  <input type="text" id="setup_code" name="setup_code" required autocomplete="one-time-code" spellcheck="false">

  <label for="company_name">Cég neve</label>
  <input type="text" id="company_name" name="company_name" required maxlength="100" value="${esc(v.company_name)}">

  <label for="company_id">Cég azonosító <span class="hint">Opcionális; alapból a névből készül (pl. „pelda-kft”).</span></label>
  <input type="text" id="company_id" name="company_id" maxlength="60" pattern="[a-z0-9][a-z0-9\\-]*[a-z0-9]" value="${esc(v.company_id)}" spellcheck="false">

  <label for="api_key">Számla Agent API kulcs<span class="hint">Számlázz.hu fiók → Beállítások → Számla Agent kulcsok.</span></label>
  <input type="password" id="api_key" name="api_key" required maxlength="200" autocomplete="off" spellcheck="false">

  <label for="password">Admin jelszó<span class="hint">Legalább 12 karakter. Ezzel jelentkezel be az asszisztensből; utólag nem változtatható.</span></label>
  <input type="password" id="password" name="password" required minlength="12" autocomplete="new-password">

  <label for="password2">Jelszó még egyszer</label>
  <input type="password" id="password2" name="password2" required minlength="12" autocomplete="new-password">

  <button type="submit">Mentés</button>
</form>`
  );
}

export interface StatusInfo {
  mcpUrl: string;
  notice?: string;
}

/** After setup: where to connect, and nothing else. The page is public. */
export function statusPage(s: StatusInfo): string {
  return shell(
    "Asszisztens csatlakoztatása",
    `<h1>Számlázz.hu MCP</h1>
<p class="sub">A szerver be van állítva.</p>
${s.notice ? `<div class="ok" role="status">${esc(s.notice)}</div>` : ""}
<section class="card">
  <h2>Asszisztens csatlakoztatása</h2>
  <p>Claude-ban: <em>Beállítások → Connectorok → Egyéni connector hozzáadása</em>, URL:</p>
  <p><code>${esc(s.mcpUrl)}</code></p>
  <p class="hint">Csatlakozáskor ez a szerver kéri az admin jelszót.</p>
</section>`
  );
}

export function loginPage(opts: { requestId: string; error?: string; clientName?: string; returnTo?: string }): string {
  const who = opts.clientName ? `<strong>${esc(opts.clientName)}</strong>` : "Egy alkalmazás";
  return shell(
    "Bejelentkezés",
    `<h1>Bejelentkezés</h1>
<p class="sub">${who} hozzáférést kér a szerveren beállított cég Számlázz.hu fiókjához: számlát és nyugtát állíthat ki, sztornózhat, lekérdezhet.${opts.returnTo ? ` Bejelentkezés után ide tér vissza: <code>${esc(opts.returnTo)}</code>.` : ""}</p>
${errorBox(opts.error)}
<form class="card" method="post" action="/login">
  <input type="hidden" name="request" value="${esc(opts.requestId)}">
  <label for="password">Admin jelszó</label>
  <input type="password" id="password" name="password" required autofocus autocomplete="current-password">
  <button type="submit">Hozzáférés engedélyezése</button>
</form>
<p class="hint">Ha nem te indítottad ezt a csatlakozást, zárd be az oldalt.</p>`
  );
}

/** After the password: forward to the assistant with a page, not a redirect (form-action would block it). */
export function returningPage(redirect: string): string {
  return shell(
    "Visszatérés",
    `<h1>Sikeres bejelentkezés</h1><p>Visszairányítás az asszisztenshez… Ha nem történik meg, <a href="${esc(redirect)}">kattints ide</a>.</p>`,
    `<meta http-equiv="refresh" content="0;url=${esc(redirect)}">`
  );
}

export function messagePage(title: string, text: string, link: { href: string; label: string } = { href: "/", label: "Vissza a főoldalra" }): string {
  return shell(title, `<h1>${esc(title)}</h1><div class="card"><p>${esc(text)}</p><p><a href="${esc(link.href)}">${esc(link.label)}</a></p></div>`);
}
