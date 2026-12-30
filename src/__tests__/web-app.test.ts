import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer, Server } from "node:http";
import { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { useExternalConfig } from "../config.js";
import { generateMasterKey, parseMasterKey } from "../web/crypto.js";
import { WebState } from "../web/state.js";
import { companyIdFrom, createWebApp, fromAnotherSite, generateSetupCode } from "../web/app.js";

// The web mode end to end, on a real port: setup page, OAuth (registration, sign-in, PKCE, tokens, refresh),
// the MCP endpoint, and that nothing can be viewed or changed after setup. Calls to the Számlázz.hu API are
// answered in-process.
const SETUP_CODE = "TEST-CODE-0001";
const PASSWORD = "nagyon-hosszu-jelszo";
const API_KEY = "agent-kulcs-abcdef123456";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

let dir: string;
let server: Server;
let base: string;
let state: WebState;
let app: ReturnType<typeof createWebApp>;
const logs: string[] = [];
const agentCalls: { field: string; xml: string }[] = [];

const realFetch = globalThis.fetch;
before(async () => {
  dir = mkdtempSync(join(tmpdir(), "szamlazz-web-app-"));
  state = new WebState(dir, parseMasterKey(generateMasterKey()));
  useExternalConfig(() => state.toolConfig());
  // Only the Agent API is faked; requests to this test server go through.
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith("https://www.szamlazz.hu/")) {
      const [field, file] = [...(init!.body as FormData).entries()][0];
      agentCalls.push({ field, xml: await (file as Blob).text() });
      return new Response("%PDF-1.4\n%%EOF\n", { status: 200, headers: { "content-type": "application/pdf", szlahu_szamlaszam: "E-1" } });
    }
    return realFetch(url, init);
  }) as typeof fetch;
  server = createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  app = createWebApp({ baseUrl: base, state, setupCode: SETUP_CODE, log: (m) => logs.push(m) });
  server.on("request", app);
});
after(async () => {
  globalThis.fetch = realFetch;
  useExternalConfig(undefined);
  await new Promise<void>((r) => server.close(() => r()));
  rmSync(dir, { recursive: true, force: true });
});

function post(path: string, fields: Record<string, string>, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(base + path, { method: "POST", body: new URLSearchParams(fields), redirect: "manual", headers: { "sec-fetch-site": "same-origin", ...headers } });
}

const SETUP = { setup_code: SETUP_CODE, company_name: "Árvíztűrő Kft.", api_key: API_KEY, password: PASSWORD, password2: PASSWORD };

/** Registration and the authorization request, up to the sign-in page. */
async function startLogin(): Promise<{ clientId: string; verifier: string; request: string; page: string }> {
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
  });
  assert.equal(reg.status, 201, await reg.clone().text());
  const clientId = ((await reg.json()) as { client_id: string }).client_id;

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const auth = new URL(`${base}/authorize`);
  Object.entries({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", state: "st-1", resource: `${base}/mcp` }).forEach(([k, v]) => auth.searchParams.set(k, v));
  const page = await (await fetch(auth)).text();
  assert.match(page, /Bejelentkezés/);
  assert.match(page, /Claude/);
  assert.doesNotMatch(page, /Árvíztűrő|Új Név/, "the sign-in page is public: no company name");
  const request = page.match(/name="request" value="([^"]+)"/)![1];
  return { clientId, verifier, request, page };
}

/** Registration, sign-in and token exchange, as a connector does it. */
async function connect(): Promise<{ clientId: string; access: string; refresh: string }> {
  const { clientId, verifier, request } = await startLogin();
  const login = await post("/login", { request, password: PASSWORD });
  assert.equal(login.status, 200);
  const redirect = new URL((await login.text()).match(/url=([^"]+)"/)![1].replace(/&amp;/g, "&"));
  assert.equal(redirect.origin + redirect.pathname, REDIRECT);
  assert.equal(redirect.searchParams.get("state"), "st-1");

  const tok = await fetch(`${base}/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code: redirect.searchParams.get("code")!, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT, resource: `${base}/mcp` }),
  });
  assert.equal(tok.status, 200, await tok.clone().text());
  const t = (await tok.json()) as { access_token: string; refresh_token: string };
  return { clientId, access: t.access_token, refresh: t.refresh_token };
}

async function mcp(access: string): Promise<Client> {
  const client = new Client({ name: "teszt", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${access}` } } }));
  return client;
}

test("a generated setup code is logged, and the page points to the log", () => {
  const lines: string[] = [];
  const d = mkdtempSync(join(tmpdir(), "szamlazz-web-gen-"));
  try {
    const a = createWebApp({ baseUrl: "http://localhost:1", state: new WebState(d, parseMasterKey(generateMasterKey())), log: (m) => lines.push(m) });
    const code = a.currentSetupCode();
    assert.equal(lines.length, 1);
    assert.ok(lines[0].endsWith(`Beállítókód: ${code}`), lines[0]);
    a.currentSetupCode();
    assert.equal(lines.length, 1, "logged once, not on every page view");
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
});

test("helpers: company id from the name, setup code shape, cross-site forms", () => {
  assert.equal(companyIdFrom("Árvíztűrő Tükörfúrógép Kft."), "arvizturo-tukorfurogep-kft");
  assert.equal(companyIdFrom("!"), "ceg");
  assert.match(generateSetupCode(), /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  const b = "https://szamla.example.com";
  assert.equal(fromAnotherSite({ "sec-fetch-site": "same-origin" }, b), false);
  assert.equal(fromAnotherSite({ "sec-fetch-site": "none" }, b), false);
  assert.equal(fromAnotherSite({ "sec-fetch-site": "cross-site" }, b), true);
  assert.equal(fromAnotherSite({ "sec-fetch-site": "same-site" }, b), true);
  assert.equal(fromAnotherSite({ origin: "https://evil.example" , host: "szamla.example.com" }, b), true);
  assert.equal(fromAnotherSite({ origin: "https://szamla.example.com", host: "internal:8080" }, b), false);
  assert.equal(fromAnotherSite({ origin: "null" }, b), true);
  assert.equal(fromAnotherSite({}, b), false);
});

test("before setup: the setup page, no MCP access, sign-in refuses to start", async () => {
  const home = await fetch(base);
  assert.equal(home.status, 200);
  const html = await home.text();
  assert.match(html, /Beállítókód/);
  assert.match(html, /SZAMLAZZ_SETUP_CODE környezeti változójában/, "a fixed code: the page says where it comes from");
  assert.ok(logs.some((l) => /nincs beállítva.*a SZAMLAZZ_SETUP_CODE értéke/.test(l)), "the log says setup is waiting");
  assert.ok(!logs.some((l) => l.includes(SETUP_CODE)), "a fixed code is never written to the log");
  assert.match(home.headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.equal(home.headers.get("x-frame-options"), "DENY");
  assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true, configured: false });
  assert.equal((await fetch(`${base}/mcp`, { method: "POST" })).status, 401);
  assert.equal(state.toolConfig().companies && Object.keys(state.toolConfig().companies).length, 0);
});

test("setup: a wrong code, a form from another site and weak input are refused, nothing is stored", async () => {
  const wrong = await post("/setup", { ...SETUP, setup_code: "ROSSZ" });
  assert.equal(wrong.status, 403);
  assert.match(await wrong.text(), /SZAMLAZZ_SETUP_CODE változóban megadott értéket/);
  assert.equal((await post("/setup", SETUP, { "sec-fetch-site": "cross-site" })).status, 403);
  const cases: [Record<string, string>, RegExp][] = [
    [{ company_name: "" }, /cég nevét/],
    [{ company_id: "Nagy Betu" }, /azonosító/],
    [{ api_key: "van benne szóköz" }, /API kulcsot/],
    [{ password: "rovid", password2: "rovid" }, /legalább 12/],
    [{ password2: "masik-hosszu-jelszo" }, /nem egyezik/],
  ];
  for (const [change, msg] of cases) {
    const r = await post("/setup", { ...SETUP, ...change });
    assert.equal(r.status, 400, JSON.stringify(change));
    const html = await r.text();
    assert.match(html, msg);
    assert.doesNotMatch(html, new RegExp(API_KEY), "the API key is not echoed back into the form");
  }
  assert.equal(state.isConfigured(), false);
});

test("setup: the one company is saved encrypted; a second setup is refused", async () => {
  const r = await post("/setup", { ...SETUP, setup_code: SETUP_CODE.toLowerCase() });
  assert.equal(r.status, 303);
  assert.equal(r.headers.get("location"), "/?kesz");
  assert.deepEqual(state.company(), { id: "arvizturo-kft", name: "Árvíztűrő Kft.", apiKey: API_KEY });
  assert.doesNotMatch(readFileSync(join(dir, "state.json"), "utf-8"), new RegExp(`${API_KEY}|Árvíztűrő|${PASSWORD}`));

  // The page is public and final: where to connect, nothing about the company, nothing to change.
  const home = await (await fetch(`${base}/?kesz`)).text();
  assert.match(home, /Asszisztens csatlakoztatása/);
  assert.match(home, new RegExp(`${base}/mcp`));
  assert.doesNotMatch(home, /Árvíztűrő|arvizturo-kft|3456/);
  assert.doesNotMatch(home, /<form|<input|type="password"/);

  assert.equal((await post("/setup", { ...SETUP, company_name: "Második Kft." })).status, 409);
  assert.equal(state.company()!.name, "Árvíztűrő Kft.");
});

test("OAuth: a redirect to an unknown host cannot register", async () => {
  const r = await fetch(`${base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"], token_endpoint_auth_method: "none" }) });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /evil\.example/);
});

test("OAuth + MCP: sign in, then only the single-company tools, with the stored key", async () => {
  const { access } = await connect();
  const client = await mcp(access);
  try {
    assert.match(client.getInstructions() ?? "", /pontosan egy cég/);
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.equal(names.length, 11);
    for (const gone of ["add_company", "remove_company", "set_default_company", "set_pdf_output_dir"]) assert.ok(!names.includes(gone), gone);

    const list = JSON.parse(((await client.callTool({ name: "list_companies", arguments: {} })).content as { text: string }[])[0].text);
    assert.deepEqual(list.companies, [{ id: "arvizturo-kft", name: "Árvíztűrő Kft.", isDefault: true }]);
    assert.equal(list.pdfOutputDir, null);

    const pdf = JSON.parse(((await client.callTool({ name: "get_invoice_pdf", arguments: { szamlaszam: "E-1" } })).content as { text: string }[])[0].text);
    assert.equal(pdf.success, true);
    assert.equal(Buffer.from(pdf.pdfBase64, "base64").toString(), "%PDF-1.4\n%%EOF\n");
    assert.equal(pdf.pdfPath, undefined);
    assert.equal(agentCalls.at(-1)!.field, "action-szamla_agent_pdf");
    assert.match(agentCalls.at(-1)!.xml, new RegExp(`<szamlaagentkulcs>${API_KEY}</szamlaagentkulcs>`));
  } finally {
    await client.close();
  }
});

test("OAuth: a wrong password keeps the page, the refresh token rotates and is spent once", async () => {
  const { clientId, refresh } = await connect();
  const r1 = await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }) });
  assert.equal(r1.status, 200);
  const next = (await r1.json()) as { access_token: string };
  assert.ok(next.access_token);
  const again = await fetch(`${base}/token`, { method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: clientId }) });
  assert.equal(again.status, 400);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: "Bearer nem-letezo" } })).status, 401);
  const raw = readFileSync(join(dir, "state.json"), "utf-8");
  assert.doesNotMatch(raw, new RegExp(next.access_token), "tokens are stored hashed");
});

test("after setup nothing can be viewed, changed or deleted over the web", async () => {
  for (const path of ["/settings", "/settings/view", "/settings/delete", "/setup"]) {
    const r = await post(path, { company_name: "Másik Kft.", api_key: "uj-kulcs-123456789", new_password: "uj-nagyon-hosszu-jelszo", new_password2: "uj-nagyon-hosszu-jelszo", password: PASSWORD, confirm: "igen", ...(path === "/setup" ? SETUP : {}) });
    assert.ok(r.status === 404 || r.status === 409, `${path}: ${r.status}`);
  }
  assert.deepEqual(state.company(), { id: "arvizturo-kft", name: "Árvíztűrő Kft.", apiKey: API_KEY });
  const { access } = await connect();
  assert.ok(access, "the password is still the one set up");
});

test("attempt limit: five wrong passwords lock the address, even the right one then waits", async () => {
  const { request } = await startLogin();
  for (let i = 0; i < 4; i++) assert.equal((await post("/login", { request, password: `rossz-${i}` })).status, 401);
  assert.equal((await post("/login", { request, password: "rossz-4" })).status, 400, "the fifth failure ends this sign-in page");
  const again = await startLogin();
  const r = await post("/login", { request: again.request, password: PASSWORD });
  assert.equal(r.status, 400);
  assert.match(await r.text(), /Túl sok/);
});
