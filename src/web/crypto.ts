// Encryption at rest for the web mode. The master key comes from the environment (SZAMLAZZ_MASTER_KEY), never
// from the data directory, so a copy of the state file alone does not reveal the Agent API key.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

export interface EncryptedBlob {
  v: 1;
  alg: "A256GCM";
  iv: string;
  tag: string;
  ct: string;
}

export class MasterKeyError extends Error {}

/** A new master key, as printed by `node dist/http.js --generate-key`. */
export function generateMasterKey(): string {
  return randomBytes(32).toString("base64");
}

/** 32 bytes, given as base64 (standard or URL-safe) or as 64 hex digits. */
export function parseMasterKey(value: string | undefined): Buffer {
  const s = (value ?? "").trim();
  if (!s) throw new MasterKeyError("A SZAMLAZZ_MASTER_KEY nincs megadva. Generálj egyet: node dist/http.js --generate-key");
  let key: Buffer | undefined;
  if (/^[0-9a-fA-F]{64}$/.test(s)) key = Buffer.from(s, "hex");
  else if (/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) key = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  if (!key || key.length !== 32) {
    throw new MasterKeyError("A SZAMLAZZ_MASTER_KEY 32 bájt legyen, base64-ként (44 karakter) vagy 64 hexa számjegyként. Generálj egyet: node dist/http.js --generate-key");
  }
  return key;
}

/** One subkey per purpose, so the master key itself never encrypts anything. */
function subkey(master: Buffer, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), `szamlazz-mcp ${purpose} v1`, 32));
}

export function encryptJson(master: Buffer, purpose: string, value: unknown): EncryptedBlob {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", subkey(master, purpose), iv);
  cipher.setAAD(Buffer.from(`szamlazz-mcp:${purpose}:v1`));
  const ct = Buffer.concat([cipher.update(JSON.stringify(value), "utf-8"), cipher.final()]);
  return { v: 1, alg: "A256GCM", iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

/** Throws MasterKeyError when the key is not the one the blob was made with, or the blob was altered. */
export function decryptJson<T>(master: Buffer, purpose: string, blob: EncryptedBlob): T {
  if (blob?.v !== 1 || blob.alg !== "A256GCM") throw new MasterKeyError("Ismeretlen titkosítási formátum az állapotfájlban.");
  try {
    const decipher = createDecipheriv("aes-256-gcm", subkey(master, purpose), Buffer.from(blob.iv, "base64"));
    decipher.setAAD(Buffer.from(`szamlazz-mcp:${purpose}:v1`));
    decipher.setAuthTag(Buffer.from(blob.tag, "base64"));
    const pt = Buffer.concat([decipher.update(Buffer.from(blob.ct, "base64")), decipher.final()]);
    return JSON.parse(pt.toString("utf-8")) as T;
  } catch {
    throw new MasterKeyError("A tárolt cégadat nem fejthető vissza: a SZAMLAZZ_MASTER_KEY nem az, amivel elmentették, vagy az állapotfájl sérült.");
  }
}
