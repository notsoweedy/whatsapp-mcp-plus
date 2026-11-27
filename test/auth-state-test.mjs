// Case-safe key storage: two keys whose ids differ only in capitals must not share a file on a
// case-insensitive disk (macOS's default), and a login made before the fix must keep working.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { caseSafeId, useCaseSafeAuthState } from "../dist/whatsapp/auth-state.js";

let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); console.log(`  ok  ${name}`); pass++; };

check("ids without capitals keep their old names", caseSafeId("1234.0") === "1234.0" && caseSafeId("abc") === "abc");
check("ids differing only in case get different names",
  caseSafeId("AAAAAEUt").toLowerCase() !== caseSafeId("AAAAAEUT").toLowerCase());

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wamcp-auth-"));
try {
  // A key written by Baileys' own storage before the fix (old name) is still read.
  fs.writeFileSync(path.join(dir, "sender-key-memory-Old.json"), JSON.stringify({ old: true }));
  const { state, saveCreds } = await useCaseSafeAuthState(dir);
  await saveCreds();
  check("creds.json is written", fs.existsSync(path.join(dir, "creds.json")));

  await state.keys.set({ "sender-key-memory": { AAAAAEUt: { a: 1 }, AAAAAEUT: { b: 2 } } });
  const got = await state.keys.get("sender-key-memory", ["AAAAAEUt", "AAAAAEUT", "Old", "missing"]);
  check("both case-variant keys survive", got.AAAAAEUt?.a === 1 && got.AAAAAEUT?.b === 2);
  check("pre-fix key is read from its old name", got.Old?.old === true);
  check("a missing key is null", got.missing === null);

  await state.keys.set({ "sender-key-memory": { Old: null } });
  const gone = await state.keys.get("sender-key-memory", ["Old"]);
  check("a deleted key doesn't come back from its old copy", gone.Old === null);

  const names = fs.readdirSync(dir);
  check("no file name repeats ignoring case", new Set(names.map((n) => n.toLowerCase())).size === names.length);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`\nauth-state: ${pass} checks passed`);
