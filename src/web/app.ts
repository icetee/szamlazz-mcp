// The web mode: a one-time setup page for the one company, an OAuth server for the MCP connector, and /mcp itself.
// Once set up, nothing can be viewed or changed over the web: new data means deleting the state file.
import type { IncomingHttpHeaders } from "node:http";
import { randomInt } from "node:crypto";
import express from "express";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createServer } from "../mcp-server.js";
import { AttemptLimiter, hashPassword, MIN_PASSWORD_LENGTH, sameSecret, SingleUserProvider } from "./auth.js";
import { WebState } from "./state.js";
import { messagePage, returningPage, setupPage, statusPage } from "./pages.js";

export const DEFAULT_REDIRECT_HOSTS = ["claude.ai", "claude.com", "anthropic.com", "chatgpt.com", "openai.com", "cursor.com", "vscode.dev", "localhost", "127.0.0.1"];

export interface WebOptions {
  /** Public URL of this server, e.g. https://szamla.example.com */
  baseUrl: string;
  state: WebState;
  /** The code the first setup asks for. Undefined: one is generated (and logged) whenever setup is open. */
  setupCode?: string;
  allowedRedirectHosts?: string[];
  log?: (msg: string) => void;
}

/** Same rules as add_company: lowercase letters, digits and hyphens. */
const COMPANY_ID = /^[a-z0-9][a-z0-9-]*[a-z0-9]$/;

export function companyIdFrom(name: string): string {
  const id = name.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60).replace(/-$/, "");
  return id.length >= 2 ? id : "ceg";
}

/** A code that reads well from a log: XXXX-XXXX-XXXX, no 0/O/1/I. */
export function generateSetupCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const pick = () => Array.from({ length: 4 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return `${pick()}-${pick()}-${pick()}`;
}

/**
 * True when a browser says a form came from another site. Sec-Fetch-Site and Origin are set by the browser and
 * cannot be changed by a page; requests with neither (curl, scripts) are not forms from another site and pass.
 */
export function fromAnotherSite(headers: IncomingHttpHeaders, baseUrl: string): boolean {
  const site = headers["sec-fetch-site"];
  if (site !== undefined) return site !== "same-origin" && site !== "none";
  const { origin, host } = headers;
  if (origin === undefined) return false;
  if (!URL.canParse(origin)) return true;
  const from = new URL(origin).host;
  return from !== host?.toLowerCase() && from !== new URL(baseUrl).host;
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
type Body = Record<string, string | undefined>;

export function createWebApp(opts: WebOptions) {
  const log = opts.log ?? ((m: string) => console.error(`[szamlazz-mcp ${new Date().toISOString()}] ${m}`));
  const { state } = opts;
  const baseUrl = new URL(opts.baseUrl);
  const mcpUrl = new URL("/mcp", baseUrl);
  const limiter = new AttemptLimiter();
  const provider = new SingleUserProvider(state, limiter, opts.allowedRedirectHosts ?? DEFAULT_REDIRECT_HOSTS, log);

  const codeFromEnv = Boolean(opts.setupCode);
  let setupCode = opts.setupCode;
  let announced = false;
  /**
   * The code for the open setup. A generated one is logged once; a fixed one
   * (SZAMLAZZ_SETUP_CODE) is not logged, the log only says that setup is waiting for it.
   */
  function currentSetupCode(): string {
    if (!setupCode) setupCode = generateSetupCode();
    if (!announced) {
      announced = true;
      log(
        codeFromEnv
          ? `a szerver nincs beállítva. Nyisd meg: ${baseUrl.href}  Beállítókód: a SZAMLAZZ_SETUP_CODE értéke`
          : `a szerver nincs beállítva. Nyisd meg: ${baseUrl.href}  Beállítókód: ${setupCode}`
      );
    }
    return setupCode;
  }
  const codeHint = codeFromEnv
    ? "A szerver SZAMLAZZ_SETUP_CODE környezeti változójában megadott érték."
    : "A szerver indításkor kiírja a naplóba (pl. docker compose logs).";
  if (!state.isConfigured()) currentSetupCode();

  const app = express();
  app.set("trust proxy", 1);
  app.disable("x-powered-by");
  app.use((_req, res, next) => {
    res.set({
      "X-Frame-Options": "DENY",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "same-origin",
      "Cache-Control": "no-store",
      "Content-Security-Policy": CSP,
    });
    next();
  });

  const ownFormsOnly: express.RequestHandler = (req, res, next) => {
    if (!fromAnotherSite(req.headers, baseUrl.href)) return void next();
    log(`elutasítva: ${req.path} űrlap egy másik weboldalról érkezett`);
    res.status(403).type("html").send(messagePage("Elutasítva", "Ez az űrlap egy másik weboldalról érkezett. Nyisd meg közvetlenül a szerver főoldalát."));
  };
  const form = express.urlencoded({ extended: false, limit: "16kb" });
  const ip = (req: express.Request) => req.ip ?? "unknown";

  // ------------------------------------------------------------ pages

  app.get("/", (req, res) => {
    if (!state.isConfigured()) return void res.type("html").send(setupPage({ codeHint }));
    // After setup the page only says where to connect: nothing about the company, and nothing can be changed here.
    res.type("html").send(statusPage({ mcpUrl: mcpUrl.href, notice: "kesz" in req.query ? "Mentve. Most csatlakoztathatod az asszisztenst az alábbi URL-lel." : undefined }));
  });

  app.post("/setup", ownFormsOnly, form, (req, res) => {
    if (state.isConfigured()) return void res.status(409).type("html").send(messagePage("Már be van állítva", "A szerveren már van beállított cég. Utólag nem módosítható: új adatokhoz a szerver adatmappáját (state.json) kell törölni, és újra beállítani."));
    const b = req.body as Body;
    const values = { company_name: b.company_name, company_id: b.company_id };
    const fail = (error: string, code = 400) => void res.status(code).type("html").send(setupPage({ error, values, codeHint }));

    const blocked = limiter.blocked(ip(req));
    if (blocked) return fail(blocked, 429);
    if (!sameSecret((b.setup_code ?? "").trim().toUpperCase(), currentSetupCode())) {
      limiter.fail(ip(req));
      log(`hibás beállítókód ${ip(req)} címről`);
      return fail(codeFromEnv ? "Hibás beállítókód. A SZAMLAZZ_SETUP_CODE változóban megadott értéket írd be (kis- és nagybetű mindegy)." : "Hibás beállítókód. A szerver naplójában találod: „Beállítókód: …”.", 403);
    }
    const name = (b.company_name ?? "").trim();
    const id = (b.company_id ?? "").trim() || companyIdFrom(name);
    const apiKey = (b.api_key ?? "").trim();
    const password = b.password ?? "";
    if (!name || name.length > 100) return fail("Add meg a cég nevét (legfeljebb 100 karakter).");
    if (!COMPANY_ID.test(id) || id.length > 60) return fail("A cég azonosító csak kisbetűt, számot és kötőjelet tartalmazhat (pl. „pelda-kft”), és nem kezdődhet vagy végződhet kötőjellel.");
    if (!apiKey || apiKey.length > 200 || /\s/.test(apiKey)) return fail("Add meg a Számla Agent API kulcsot (szóköz nélkül).");
    if (password.length < MIN_PASSWORD_LENGTH) return fail(`Az admin jelszó legalább ${MIN_PASSWORD_LENGTH} karakter legyen: ez védi a számlázást az internet felől.`);
    if (password !== b.password2) return fail("A két jelszó nem egyezik.");

    limiter.succeed(ip(req));
    state.setCompany({ id, name, apiKey });
    state.update((d) => {
      d.adminPasswordHash = hashPassword(password);
      d.setupCompletedAt = new Date().toISOString();
    });
    provider.revokeAll();
    log(`beállítás kész: "${name}" (${id})`);
    res.redirect(303, "/?kesz");
  });

  app.get("/healthz", (_req, res) => void res.json({ ok: true, configured: state.isConfigured() }));

  // ------------------------------------------------------------ OAuth for the MCP connector

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: baseUrl,
      resourceServerUrl: mcpUrl,
      resourceName: "Számlázz.hu MCP",
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    })
  );

  app.post("/login", form, (req, res) => {
    const b = req.body as Body;
    const r = provider.completeLogin(String(b.request ?? ""), String(b.password ?? ""), ip(req));
    if (r.redirect) return void res.type("html").send(returningPage(r.redirect));
    if (r.done) return void res.type("html").send(messagePage("Már bejelentkeztél", "Visszatérhetsz az asszisztenshez."));
    if (r.retry) return void res.status(401).type("html").send(provider.loginPageFor(r.retry, r.error));
    res.status(400).type("html").send(messagePage("Sikertelen bejelentkezés", r.error ?? "Ismeretlen hiba."));
  });

  // ------------------------------------------------------------ MCP (stateless: a server and a transport per request)

  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl) });

  app.post(["/mcp", "/"], bearer, express.json({ limit: "1mb" }), async (req, res) => {
    const server = createServer({ singleCompany: true });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log(`MCP kérés hiba: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
    }
  });
  const stateless: express.RequestHandler = (_req, res) => void res.status(405).set("Allow", "POST").json({ error: "Ez a szerver állapotmentes; POST kérést használj." });
  app.get("/mcp", bearer, stateless);
  app.delete("/mcp", bearer, stateless);

  return Object.assign(app, { provider, currentSetupCode });
}
