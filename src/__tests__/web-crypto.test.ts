import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decryptJson, encryptJson, generateMasterKey, MasterKeyError, parseMasterKey } from "../web/crypto.js";
import { WebState } from "../web/state.js";

const dirs: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "szamlazz-web-"));
  dirs.push(d);
  return d;
};
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const KEY = parseMasterKey(generateMasterKey());
const COMPANY = { id: "pelda-kft", name: "Példa Kft.", apiKey: "agent-kulcs-abcdef123456" };

test("parseMasterKey: 32 bytes as base64, base64url or hex; anything else is refused with a hint", () => {
  const raw = Buffer.alloc(32, 7);
  assert.deepEqual(parseMasterKey(raw.toString("base64")), raw);
  assert.deepEqual(parseMasterKey(raw.toString("base64url")), raw);
  assert.deepEqual(parseMasterKey(raw.toString("hex")), raw);
  assert.deepEqual(parseMasterKey(`  ${raw.toString("base64")}\n`), raw);
  assert.throws(() => parseMasterKey(undefined), (e: Error) => e instanceof MasterKeyError && /nincs megadva/.test(e.message));
  assert.throws(() => parseMasterKey(Buffer.alloc(16).toString("base64")), /32 bájt/);
  assert.throws(() => parseMasterKey("nem egy kulcs!"), /32 bájt/);
  assert.equal(Buffer.from(generateMasterKey(), "base64").length, 32);
});

test("encryptJson / decryptJson: round trip, a fresh IV each time, no plaintext in the blob", () => {
  const a = encryptJson(KEY, "company", COMPANY);
  const b = encryptJson(KEY, "company", COMPANY);
  assert.notEqual(a.iv, b.iv);
  assert.notEqual(a.ct, b.ct);
  assert.doesNotMatch(JSON.stringify(a), /agent-kulcs|Példa/);
  assert.deepEqual(decryptJson(KEY, "company", a), COMPANY);
});

test("decryptJson: another key, another purpose or any altered byte is refused", () => {
  const blob = encryptJson(KEY, "company", COMPANY);
  const other = parseMasterKey(generateMasterKey());
  assert.throws(() => decryptJson(other, "company", blob), MasterKeyError);
  assert.throws(() => decryptJson(KEY, "masik", blob), MasterKeyError);
  const ct = Buffer.from(blob.ct, "base64");
  ct[0] ^= 1;
  assert.throws(() => decryptJson(KEY, "company", { ...blob, ct: ct.toString("base64") }), MasterKeyError);
  const tag = Buffer.from(blob.tag, "base64");
  tag[0] ^= 1;
  assert.throws(() => decryptJson(KEY, "company", { ...blob, tag: tag.toString("base64") }), MasterKeyError);
  assert.throws(() => decryptJson(KEY, "company", { ...blob, v: 2 } as never), /Ismeretlen titkosítási formátum/);
});

test("WebState: the company is encrypted on disk, the file is private, and a restart reads it back", () => {
  const dir = tempDir();
  const s = new WebState(dir, KEY);
  assert.equal(s.isConfigured(), false);
  assert.deepEqual(s.toolConfig(), { companies: {} });
  s.setCompany(COMPANY);
  s.update((d) => void (d.adminPasswordHash = "scrypt$x$y"));

  const raw = readFileSync(join(dir, "state.json"), "utf-8");
  assert.doesNotMatch(raw, /agent-kulcs-abcdef123456|Példa Kft|pelda-kft/);
  if (process.platform !== "win32") {
    assert.equal(statSync(join(dir, "state.json")).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
  }

  const again = new WebState(dir, KEY);
  assert.equal(again.isConfigured(), true);
  assert.deepEqual(again.company(), COMPANY);
  assert.deepEqual(again.toolConfig(), { companies: { "pelda-kft": { name: "Példa Kft.", apiKey: COMPANY.apiKey } }, defaultCompany: "pelda-kft" });
});

test("WebState: a restart with another master key fails at once, not on the first tool call", () => {
  const dir = tempDir();
  new WebState(dir, KEY).setCompany(COMPANY);
  assert.throws(() => new WebState(dir, parseMasterKey(generateMasterKey())), MasterKeyError);
});

test("WebState: setCompany replaces the one company; there is never a second", () => {
  const dir = tempDir();
  const s = new WebState(dir, KEY);
  s.setCompany(COMPANY);
  s.setCompany({ ...COMPANY, name: "Másik Bt." });
  assert.equal(Object.keys(s.toolConfig().companies).length, 0); // no password yet: not configured
  s.update((d) => void (d.adminPasswordHash = "scrypt$x$y"));
  assert.deepEqual(Object.values(s.toolConfig().companies), [{ name: "Másik Bt.", apiKey: COMPANY.apiKey }]);
});

test("WebState: a state file written by hand without oauth still loads", () => {
  const dir = tempDir();
  writeFileSync(join(dir, "state.json"), JSON.stringify({ version: 1 }));
  assert.deepEqual(new WebState(dir, KEY).snapshot.oauth, { clients: {}, tokens: {}, codes: {} });
});
