// A single-user OAuth 2.1 authorization server for the MCP connector. The MCP SDK provides discovery, dynamic
// client registration, PKCE checks and the token endpoint; this file supplies the storage behind them and the
// password sign-in. Codes and tokens are stored as SHA-256 hashes, the password as a scrypt hash.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import { InvalidClientMetadataError, InvalidGrantError, InvalidScopeError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { StateData, StoredToken, WebState } from "./state.js";
import { loginPage, messagePage } from "./pages.js";

const ACCESS_TTL = 60 * 60; // 1 óra
const REFRESH_TTL = 90 * 24 * 60 * 60; // 90 nap
const CODE_TTL = 10 * 60;
const LOGIN_TTL = 30 * 60;
const MAX_CLIENTS = 20;

export const MIN_PASSWORD_LENGTH = 12;

const now = () => Math.floor(Date.now() / 1000);
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const token = () => randomBytes(32).toString("base64url");

// ---------------------------------------------------------------- password

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${scryptSync(password, salt, 64).toString("base64")}`;
}

export function verifyPassword(password: string, stored: string | undefined): boolean {
  const [scheme, salt, expected] = (stored ?? "").split("$");
  if (scheme !== "scrypt" || !salt || !expected) return false;
  const actual = scryptSync(password, Buffer.from(salt, "base64"), 64);
  const exp = Buffer.from(expected, "base64");
  return actual.length === exp.length && timingSafeEqual(actual, exp);
}

/** Constant-time comparison of two short secrets (the setup code). */
export function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

// ---------------------------------------------------------------- attempt limiter

/**
 * Wrong passwords and setup codes, wherever they are typed. One address is locked after `perIp` failures, the
 * whole server after `global` failures from every address together: behind a proxy the address comes from
 * X-Forwarded-For and can be faked when the server is reached directly, so the server-wide limit is what holds.
 */
export class AttemptLimiter {
  private failures = new Map<string, { count: number; last: number; until: number }>();
  private recent: number[] = [];
  private lockedUntil = 0;

  constructor(private readonly opts = { perIp: 5, global: 20, window: 15 * 60, lockout: 15 * 60 }) {}

  /** A message when this address may not try now, else undefined. */
  blocked(ip: string): string | undefined {
    this.sweep();
    if (this.lockedUntil > now() || (this.failures.get(ip)?.until ?? 0) > now()) return "Túl sok sikertelen próbálkozás. Próbáld újra néhány perc múlva.";
    return undefined;
  }

  fail(ip: string): void {
    const f = this.failures.get(ip) ?? { count: 0, last: 0, until: 0 };
    f.count += 1;
    f.last = now();
    if (f.count >= this.opts.perIp) f.until = now() + this.opts.lockout;
    this.failures.set(ip, f);
    this.recent.push(now());
    if (this.recent.length >= this.opts.global) this.lockedUntil = now() + this.opts.lockout;
  }

  succeed(ip: string): void {
    this.failures.delete(ip);
  }

  private sweep(): void {
    const t = now();
    for (const [k, v] of this.failures) if (v.until ? v.until < t : v.last < t - this.opts.window) this.failures.delete(k);
    while (this.recent.length && this.recent[0] < t - this.opts.window) this.recent.shift();
  }
}

// ---------------------------------------------------------------- OAuth provider

export function redirectAllowed(uri: string, allowedHosts: string[]): boolean {
  try {
    const host = new URL(uri).hostname.toLowerCase();
    return allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

interface PendingLogin {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  expires: number;
  attempts: number;
}

export interface LoginResult {
  redirect?: string;
  error?: string;
  /** Set when the same sign-in page may be shown again with the error. */
  retry?: string;
  /** The sign-in already went through (a repeated submit). */
  done?: boolean;
}

export class SingleUserProvider implements OAuthServerProvider {
  private pending = new Map<string, PendingLogin>();
  private completed = new Map<string, number>();

  constructor(
    private readonly state: WebState,
    private readonly limiter: AttemptLimiter,
    private readonly allowedRedirectHosts: string[],
    private readonly log: (msg: string) => void = () => {}
  ) {}

  /** Every client signs in again: used when the company, the password or everything changes. */
  revokeAll(): void {
    this.pending.clear();
    this.completed.clear();
    this.state.update((d) => {
      d.oauth.tokens = {};
      d.oauth.codes = {};
    });
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const state = this.state;
    const allowed = this.allowedRedirectHosts;
    return {
      getClient(clientId) {
        const clients = state.snapshot.oauth.clients;
        return Object.hasOwn(clients, clientId) ? clients[clientId] : undefined;
      },
      registerClient(client) {
        for (const uri of client.redirect_uris) {
          if (!redirectAllowed(String(uri), allowed)) {
            throw new InvalidClientMetadataError(`A redirect_uri hosztja nem engedélyezett: ${new URL(String(uri)).hostname}. Az ALLOWED_REDIRECT_HOSTS változóval engedélyezhető.`);
          }
        }
        const incoming = client as Partial<OAuthClientInformationFull>;
        const full = { ...client, client_id: incoming.client_id ?? randomBytes(16).toString("hex"), client_id_issued_at: incoming.client_id_issued_at ?? now() } as OAuthClientInformationFull;
        state.update((d) => {
          // Registration needs no password, so registrations nobody signed in with are dropped first.
          const ids = Object.keys(d.oauth.clients);
          if (ids.length >= MAX_CLIENTS) {
            const live = new Set(Object.values(d.oauth.tokens).filter((t) => t.expires >= now()).map((t) => t.client_id));
            const order = [...ids.filter((id) => !live.has(id)), ...ids.filter((id) => live.has(id))];
            for (const id of order.slice(0, ids.length - MAX_CLIENTS + 1)) delete d.oauth.clients[id];
          }
          d.oauth.clients[full.client_id] = full;
        });
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.sweep();
    if (!this.state.isConfigured()) {
      res.status(503).type("html").send(messagePage("A szerver még nincs beállítva", "Előbb nyisd meg a szerver főoldalát, és állítsd be a céget és a jelszót. Utána csatlakoztasd újra az asszisztenst."));
      return;
    }
    const id = token();
    this.pending.set(id, { client, params, expires: now() + LOGIN_TTL, attempts: 0 });
    res.status(200).type("html").send(this.loginPageFor(id));
  }

  loginPageFor(requestId: string, error?: string): string {
    const p = this.pending.get(requestId);
    return loginPage({
      requestId,
      error,
      clientName: p?.client.client_name,
      returnTo: p ? new URL(p.params.redirectUri).hostname : undefined,
    });
  }

  /** POST /login. */
  completeLogin(requestId: string, password: string, ip: string): LoginResult {
    this.sweep();
    const blocked = this.limiter.blocked(ip);
    if (blocked) return { error: blocked };
    const p = this.pending.get(requestId);
    if (!p && this.completed.has(requestId)) return { done: true };
    if (!p) return { error: "Ez a bejelentkezőoldal lejárt, vagy a szerver újraindult. Menj vissza az asszisztenshez, és csatlakozz újra." };

    if (!verifyPassword(password, this.state.snapshot.adminPasswordHash)) {
      p.attempts += 1;
      this.limiter.fail(ip);
      this.log(`sikertelen bejelentkezés ${ip} címről (${p.client.client_name ?? p.client.client_id})`);
      if (p.attempts >= 5) this.pending.delete(requestId);
      return { error: "Hibás jelszó.", retry: p.attempts < 5 ? requestId : undefined };
    }

    this.limiter.succeed(ip);
    this.pending.delete(requestId);
    this.completed.set(requestId, now() + LOGIN_TTL);
    this.log(`bejelentkezés ${ip} címről (${p.client.client_name ?? p.client.client_id})`);
    const code = token();
    this.state.update((d) => {
      for (const [k, v] of Object.entries(d.oauth.codes)) if (v.expires < now()) delete d.oauth.codes[k];
      d.oauth.codes[sha256(code)] = {
        client_id: p.client.client_id,
        code_challenge: p.params.codeChallenge,
        redirect_uri: p.params.redirectUri,
        resource: p.params.resource?.href,
        scopes: p.params.scopes ?? [],
        expires: now() + CODE_TTL,
      };
    });
    const url = new URL(p.params.redirectUri);
    url.searchParams.set("code", code);
    if (p.params.state) url.searchParams.set("state", p.params.state);
    return { redirect: url.href };
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const c = this.state.snapshot.oauth.codes[sha256(authorizationCode)];
    if (!c || c.client_id !== client.client_id || c.expires < now()) throw new InvalidGrantError("Invalid or expired authorization code");
    return c.code_challenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string, _verifier?: string, redirectUri?: string, resource?: URL): Promise<OAuthTokens> {
    const key = sha256(authorizationCode);
    const c = this.state.snapshot.oauth.codes[key];
    if (!c || c.client_id !== client.client_id) throw new InvalidGrantError("Invalid authorization code");
    if (c.expires < now()) throw new InvalidGrantError("Authorization code expired");
    if (redirectUri && redirectUri !== c.redirect_uri) throw new InvalidGrantError("redirect_uri does not match");
    if (resource && c.resource && resource.href !== c.resource) throw new InvalidGrantError("resource does not match");
    return this.state.update((d) => {
      if (!d.oauth.codes[key]) throw new InvalidGrantError("Authorization code already used");
      delete d.oauth.codes[key];
      return this.issue(d, client.client_id, c.scopes, c.resource);
    });
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string, scopes?: string[], resource?: URL): Promise<OAuthTokens> {
    const key = sha256(refreshToken);
    const t = this.state.snapshot.oauth.tokens[key];
    if (!t || t.kind !== "refresh" || t.client_id !== client.client_id) throw new InvalidGrantError("Invalid refresh token");
    if (t.expires < now()) throw new InvalidGrantError("Refresh token expired");
    if (resource && t.resource && resource.href !== t.resource) throw new InvalidGrantError("resource does not match");
    if (scopes?.length && t.scopes.length && scopes.some((s) => !t.scopes.includes(s))) throw new InvalidScopeError("Requested scope was not granted");
    return this.state.update((d) => {
      // Rotation: the old refresh token is spent in the same write that issues the new pair.
      if (!d.oauth.tokens[key]) throw new InvalidGrantError("Invalid refresh token");
      delete d.oauth.tokens[key];
      return this.issue(d, client.client_id, scopes?.length ? scopes : t.scopes, t.resource);
    });
  }

  async verifyAccessToken(value: string): Promise<AuthInfo> {
    const t = this.state.snapshot.oauth.tokens[sha256(value)];
    // InvalidTokenError gives a 401, which tells the client to refresh or sign in again.
    if (!t || t.kind !== "access") throw new InvalidTokenError("Invalid access token");
    if (t.expires < now()) throw new InvalidTokenError("Access token expired");
    if (!this.state.isConfigured()) throw new InvalidTokenError("Server is not configured");
    return { token: value, clientId: t.client_id, scopes: t.scopes, expiresAt: t.expires, resource: t.resource ? new URL(t.resource) : undefined };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const key = sha256(request.token);
    const t = this.state.snapshot.oauth.tokens[key];
    if (t && t.client_id === client.client_id) this.state.update((d) => void delete d.oauth.tokens[key]);
  }

  private issue(d: StateData, clientId: string, scopes: string[], resource?: string): OAuthTokens {
    const tokens: Record<string, StoredToken> = d.oauth.tokens;
    for (const [k, v] of Object.entries(tokens)) if (v.expires < now()) delete tokens[k];
    const access = token();
    const refresh = token();
    tokens[sha256(access)] = { kind: "access", client_id: clientId, scopes, resource, expires: now() + ACCESS_TTL };
    tokens[sha256(refresh)] = { kind: "refresh", client_id: clientId, scopes, resource, expires: now() + REFRESH_TTL };
    return { access_token: access, token_type: "bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: scopes.join(" ") || undefined };
  }

  private sweep(): void {
    const t = now();
    for (const [k, v] of this.pending) if (v.expires < t) this.pending.delete(k);
    for (const [k, v] of this.completed) if (v < t) this.completed.delete(k);
  }
}
