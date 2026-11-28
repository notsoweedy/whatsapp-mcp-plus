// Asking the phone again for app-state keys this device missed, and syncing once they arrive.
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askPhone, keyMissing, keysArrived, syncAfterConnect, useSocket } from "../dist/whatsapp/app-state-keys.js";
import { useCaseSafeAuthState } from "../dist/whatsapp/auth-state.js";

let pass = 0;
const check = (name, cond) => { assert.ok(cond, name); console.log(`  ok  ${name}`); pass++; };

const sent = [];
const resynced = [];
const sock = {
  user: { id: "15550001111:7@s.whatsapp.net" },
  relayMessage: async (jid, message, opts) => { sent.push({ jid, message, opts }); return "MSGID"; },
  resyncAppState: async (names, initial) => { resynced.push({ names, initial }); },
};
const quiet = { info() {}, warn() {} };
useSocket(sock, quiet);

// The key store reports a missing app-state key when Baileys looks one up.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wamcp-keys-"));
const missing = [];
const stored = [];
const { state } = await useCaseSafeAuthState(dir, { missing: (id) => missing.push(id), stored: (ids) => stored.push(...ids) });
await state.keys.get("app-state-sync-key", ["AAAAAEVp"]);
check("a missing app-state key is reported", missing.length === 1 && missing[0] === "AAAAAEVp");
await state.keys.get("pre-key", ["1"]);
check("other missing keys aren't", missing.length === 1);
await state.keys.set({ "app-state-sync-key": { AAAAAEVp: { keyData: Buffer.from([1]) } }, "pre-key": { 2: { x: 1 } } });
check("stored app-state keys are reported", stored.length === 1 && stored[0] === "AAAAAEVp");
fs.rmSync(dir, { recursive: true, force: true });

// One request to our own phone, as a peer message, for every key missed close together.
keyMissing("AAAAAEVp");
keyMissing("AAAAAEVq");
const asked = await askPhone();
check("both keys go in one request", asked.length === 2 && sent.length === 1);
const { jid, message, opts } = sent[0];
check("sent to our own account, without the device", jid === "15550001111@s.whatsapp.net");
check("as a peer message", opts.additionalAttributes.category === "peer");
const request = message.protocolMessage;
check("it's an app-state key request", request.type === 7);
check("with the key ids as bytes",
  Buffer.from(request.appStateSyncKeyRequest.keyIds[0].keyId).toString("base64") === "AAAAAEVp");

keyMissing("AAAAAEVp");
check("a key just asked for isn't asked for again", (await askPhone()).length === 0 && sent.length === 1);

check("a key nobody asked for doesn't trigger a sync", (await keysArrived(["OTHER"])) === false);
check("a key we asked for does", (await keysArrived(["AAAAAEVp"])) === true);
await new Promise((r) => setTimeout(r, 1_200));
check("chat settings are synced again", resynced.length === 1 && resynced[0].initial === false);

syncAfterConnect();
await new Promise((r) => setTimeout(r, 5_300));
check("and on every connect, so a change missed earlier is found", resynced.length === 2);

console.log(`\napp-state-keys: ${pass} checks passed`);
process.exit(0);
