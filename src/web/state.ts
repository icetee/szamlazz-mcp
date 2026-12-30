// The web mode's state file (DATA_DIR/state.json, 0600): the one company (encrypted), the admin password (scrypt
// hash) and the OAuth clients and tokens (tokens and codes as SHA-256 hashes). One process owns the file.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import { decryptJson, encryptJson, EncryptedBlob } from "./crypto.js";
import type { Config } from "../config.js";

export interface Company {
  id: string;
  name: string;
  apiKey: string;
}

export interface StoredToken {
  kind: "access" | "refresh";
  client_id: string;
  scopes: string[];
  resource?: string;
  expires: number;
}

export interface StoredCode {
  client_id: string;
  code_challenge: string;
  redirect_uri: string;
  resource?: string;
  scopes: string[];
  expires: number;
}

export interface StateData {
  version: 1;
  /** {id, name, apiKey}, AES-256-GCM. */
  company?: EncryptedBlob;
  adminPasswordHash?: string;
  setupCompletedAt?: string;
  updatedAt?: string;
  oauth: {
    clients: Record<string, OAuthClientInformationFull>;
    tokens: Record<string, StoredToken>;
    codes: Record<string, StoredCode>;
  };
}

const PURPOSE = "company";
const empty = (): StateData => ({ version: 1, oauth: { clients: {}, tokens: {}, codes: {} } });

export class WebState {
  readonly path: string;
  private data: StateData;

  constructor(readonly dir: string, private readonly masterKey: Buffer) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, "state.json");
    this.data = existsSync(this.path) ? (JSON.parse(readFileSync(this.path, "utf-8")) as StateData) : empty();
    this.data.oauth ??= { clients: {}, tokens: {}, codes: {} };
    // Fails at startup, not on the first tool call, when the key is not the one the company was saved with.
    if (this.data.company) this.company();
  }

  get snapshot(): Readonly<StateData> {
    return this.data;
  }

  isConfigured(): boolean {
    return Boolean(this.data.company && this.data.adminPasswordHash);
  }

  company(): Company | undefined {
    return this.data.company ? decryptJson<Company>(this.masterKey, PURPOSE, this.data.company) : undefined;
  }

  /** What the tools see (config.ts useExternalConfig): the one company, as the default. */
  toolConfig(): Config {
    const c = this.company();
    if (!c || !this.isConfigured()) return { companies: {} };
    return { companies: { [c.id]: { name: c.name, apiKey: c.apiKey } }, defaultCompany: c.id };
  }

  /** Replaces the one company; there is never a second. */
  setCompany(company: Company): void {
    this.update((d) => {
      d.company = encryptJson(this.masterKey, PURPOSE, company);
      d.updatedAt = new Date().toISOString();
    });
  }

  update<T>(fn: (d: StateData) => T): T {
    const next = structuredClone(this.data);
    const result = fn(next);
    this.write(next);
    this.data = next;
    return result;
  }

  private write(d: StateData): void {
    const tmp = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmp, JSON.stringify(d, null, 2), { encoding: "utf-8", mode: 0o600 });
    renameSync(tmp, this.path);
    if (process.platform !== "win32") chmodSync(this.path, 0o600);
  }
}
