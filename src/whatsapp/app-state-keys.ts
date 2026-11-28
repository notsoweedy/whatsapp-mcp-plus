import { ALL_WA_PATCH_NAMES, jidNormalizedUser, proto, type WASocket } from "baileys";
import type { Logger } from "pino";

/**
 * Getting back app-state keys this device missed, the way WhatsApp Web does.
 *
 * Chat settings (Lists, pins, archives, mutes) reach a linked device encrypted with an "app state" key that
 * the phone hands out: all of them when the device is linked, and each new one in a message when the phone
 * rotates keys. If that message is missed (say the server was offline), every later settings change fails
 * with "failed to find key ... to decode", and Baileys gives up on that collection. Baileys never asks the
 * phone for a key again, so this does: when Baileys looks up a key the store doesn't have, the phone is sent
 * an APP_STATE_SYNC_KEY_REQUEST (a "peer" message to our own account); when the phone's key share arrives,
 * the app state is synced again, so the changes made in between come through.
 */

const BATCH_MS = 2_000;           // missing keys found close together go in one request
const SYNC_AFTER_CONNECT_MS = 5_000; // let the connection settle (offline messages, key shares) first
const ASK_AGAIN_MS = 10 * 60_000; // a key the phone hasn't sent yet is asked for again after this

let sock: WASocket | null = null;
let log: Logger | null = null;
const askedAt = new Map<string, number>();
const toAsk = new Set<string>();
let askTimer: ReturnType<typeof setTimeout> | null = null;

export function useSocket(current: WASocket, logger: Logger): void {
  sock = current;
  log = logger;
}

/** Each time the connection opens: read chat settings again, so a change that couldn't be decoded earlier
 * (its key was missing) is found now: the missing key is asked for, and synced once it arrives. Without this,
 * nothing happens until the next settings change. */
export function syncAfterConnect(): void {
  setTimeout(() => {
    sock?.resyncAppState(ALL_WA_PATCH_NAMES, false).catch((e: unknown) =>
      log?.warn({ err: e }, "syncing chat settings after connecting failed"));
  }, SYNC_AFTER_CONNECT_MS);
}

/** The key store was asked for an app-state key it doesn't have. */
export function keyMissing(id: string): void {
  const last = askedAt.get(id);
  if (last !== undefined && Date.now() - last < ASK_AGAIN_MS) return;
  toAsk.add(id);
  askTimer ??= setTimeout(() => { void askPhone(); }, BATCH_MS);
}

/** Send the phone one request for every key waiting to be asked for. Returns the ids asked for. */
export async function askPhone(): Promise<string[]> {
  if (askTimer) clearTimeout(askTimer);
  askTimer = null;
  const ids = [...toAsk];
  toAsk.clear();
  const me = sock?.user?.id;
  if (!sock || !me || !ids.length) return [];
  try {
    await sock.relayMessage(
      jidNormalizedUser(me),
      {
        protocolMessage: {
          type: proto.Message.ProtocolMessage.Type.APP_STATE_SYNC_KEY_REQUEST,
          appStateSyncKeyRequest: { keyIds: ids.map((id) => ({ keyId: Buffer.from(id, "base64") })) },
        },
      },
      { additionalAttributes: { category: "peer", push_priority: "high_force" } },
    );
    const now = Date.now();
    for (const id of ids) askedAt.set(id, now);
    log?.info({ keys: ids }, "asked the phone for missing app state keys");
  } catch (e) {
    log?.warn({ err: e, keys: ids }, "couldn't ask the phone for missing app state keys; will try again");
  }
  return ids;
}

/** App-state keys were stored. If any were ones we asked for, sync the app state again. */
export async function keysArrived(ids: string[]): Promise<boolean> {
  const wanted = ids.filter((id) => askedAt.has(id));
  if (!wanted.length || !sock) return false;
  for (const id of wanted) askedAt.delete(id);
  log?.info({ keys: wanted }, "got missing app state keys from the phone; syncing chat settings again");
  // After the key-share message is processed, so the keys are in the store.
  setTimeout(() => {
    sock?.resyncAppState(ALL_WA_PATCH_NAMES, false).catch((e: unknown) =>
      log?.warn({ err: e }, "syncing chat settings after new keys failed"));
  }, 1_000);
  return true;
}
