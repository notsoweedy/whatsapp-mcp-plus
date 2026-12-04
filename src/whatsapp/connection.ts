import {
  makeWASocket,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  type WASocket,
} from "baileys";
import qrcode from "qrcode-terminal";
import type { Logger } from "pino";

import { config } from "../config.ts";
import { useCaseSafeAuthState } from "./auth-state.ts";
import { keyMissing, keysArrived, syncAfterConnect, useSocket } from "./app-state-keys.ts";
import {
  initializeDatabase,
  storeMessage,
  storeChat,
  storeContact,
  encodeRawMessage,
  getRawMessage,
  runInTransaction,
  storeLabel,
  setChatLabel,
} from "../db.ts";
import { parseMessageForDb } from "./parse.ts";
import { getCachedMessage, rememberMessage } from "./msgcache.ts";
import { rememberSticker } from "./media.ts";
import { handlePollVote } from "./polls.ts";

export type WhatsAppSocket = WASocket;

/**
 * Holds the live socket so MCP tools (which are invoked independently of the
 * connection lifecycle) can reach it. Set on every (re)connect.
 */
const OFFLINE_BATCH_MS = 3_000; // how often the next batch of offline messages is asked for
const OFFLINE_WAIT_MS = 30_000; // how long to wait for the offline messages to finish before releasing events
let currentSock: WhatsAppSocket | null = null;
export function getSock(): WhatsAppSocket | null {
  return currentSock;
}

export type ConnState = "connecting" | "open" | "close" | "logged-out";
let connState: ConnState = "connecting";
export function getConnectionState(): ConnState {
  return connState;
}

/**
 * Persist a Baileys contact, denormalizing its display name onto BOTH the
 * phone-number (@s.whatsapp.net) and LID (@lid) forms. WhatsApp increasingly
 * keys chats by @lid, but the names you've saved live on the phone-number form,
 * so without this cross-link the analytics tools show raw @lid numbers instead
 * of names. Only fills fields (COALESCE upsert), never clobbers a known name.
 */
function saveContact(c: {
  id: string;
  lid?: string | null;
  jid?: string | null;
  name?: string | null;
  notify?: string | null;
}): void {
  const name = c.name ?? null;
  const notify = c.notify ?? null;
  storeContact({ jid: c.id, name, notify, phoneNumber: c.jid ?? null });
  if (c.lid && c.lid !== c.id && (name || notify)) storeContact({ jid: c.lid, name, notify });
  if (c.jid && c.jid !== c.id && (name || notify)) storeContact({ jid: c.jid, name, notify });
}

export async function startWhatsAppConnection(logger: Logger): Promise<WhatsAppSocket> {
  initializeDatabase();

  // Not Baileys' useMultiFileAuthState: its key file names clash on macOS's case-insensitive disk.
  // ...and it asks the phone again for any chat-settings key it missed (app-state-keys.ts).
  const { state, saveCreds } = await useCaseSafeAuthState(config.authDir, {
    missing: keyMissing,
    stored: (ids) => { void keysArrived(ids); },
  });
  // The live WhatsApp Web version, read from web.whatsapp.com: WhatsApp refuses logins from a version it has
  // retired (Connection Failure, 405), and the list Baileys publishes falls behind. Its list is the fallback.
  let { version, isLatest } = await fetchLatestWaWebVersion({});
  if (!isLatest) ({ version, isLatest } = await fetchLatestBaileysVersion());
  logger.info(`Using WA v${version.join(".")}, isLatest: ${isLatest}`);

  const sock = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    generateHighQualityLinkPreview: true,
    // NOTE: unlike the base repo we do NOT ignore group JIDs — group support is
    // a first-class feature here.
    markOnlineOnConnect: false, // less "bot-like" presence on connect
    // Pull message history on first login so the analytics tools have data to
    // work with. Without this WhatsApp only sends the contact + chat list.
    syncFullHistory: config.syncFullHistory,
    // When a recipient device (incl. our own phone, for "message yourself")
    // can't decrypt a message it sends a retry receipt; Baileys re-encrypts the
    // original content from here. Without this the phone is stuck on
    // "Waiting for this message".
    getMessage: async (key) => {
      if (!key.id) return undefined;
      const msg = getCachedMessage(key.id) ?? getRawMessage(key.id);
      // Logged so a message stuck on "Waiting for this message" on the phone can be traced: did the phone ask
      // again, and could we resend it?
      if (msg?.message) logger.info({ id: key.id, to: key.remoteJid }, "a device asked again for a message: resending");
      else logger.warn({ id: key.id, to: key.remoteJid }, "a device asked again for a message we don't have");
      return msg?.message ?? undefined;
    },
  });
  currentSock = sock;
  useSocket(sock, logger);

  let offlineDone = false;
  sock.ev.process(async (events) => {
    if (events["connection.update"]) {
      const { connection, lastDisconnect, qr, receivedPendingNotifications } = events["connection.update"];
      if (receivedPendingNotifications) offlineDone = true;

      if (qr) {
        // Print a scannable QR directly in the terminal — no browser, no
        // third-party QR service (the base repo POSTed the QR to quickchart.io,
        // which leaks the pairing code to a remote host).
        // IMPORTANT: render the QR to stderr, never stdout. stdout is the MCP
        // JSON-RPC transport and any stray bytes there corrupt the protocol.
        qrcode.generate(qr, { small: true }, (art: string) => {
          process.stderr.write("\n" + art + "\n");
        });
        logger.info("QR code printed to terminal (stderr). Scan it with WhatsApp > Linked Devices.");
      }

      if (connection === "connecting") {
        connState = "connecting";
      } else if (connection === "close") {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        logger.warn({ statusCode, data: (lastDisconnect?.error as any)?.data }, `Connection closed: ${DisconnectReason[statusCode] || "unknown"}`);
        if (statusCode !== DisconnectReason.loggedOut) {
          connState = "connecting";
          setTimeout(() => {
            startWhatsAppConnection(logger).catch((e) =>
              logger.error({ err: e }, "Reconnect attempt failed; will retry on next close."));
          }, 2000);
        } else {
          connState = "logged-out";
          logger.error("Logged out. Delete the auth_info directory and restart to re-pair.");
        }
      } else if (connection === "open") {
        connState = "open";
        logger.info(`Connected as ${sock.user?.name ?? sock.user?.id}`);
        syncAfterConnect();
        // Baileys holds back every incoming event (new messages included) until WhatsApp says the messages
        // queued while we were offline are all delivered. When one of those can't be decrypted and the
        // sending device never answers the retry, that never comes: nothing reaches the store, however long
        // the connection stays up. Release them ourselves after a while.
        // WhatsApp sends the messages queued while we were offline in batches, each only when asked for;
        // Baileys asks once (on "offline preview"), so a backlog bigger than one batch never finishes.
        // Keep asking until it says the backlog is done.
        const askForMore = setInterval(() => {
          if (offlineDone || currentSock !== sock) return clearInterval(askForMore);
          sock.sendNode({ tag: "ib", attrs: {}, content: [{ tag: "offline_batch", attrs: { count: "100" } }] })
            .catch((e: unknown) => logger.warn({ err: e }, "asking for the next offline batch failed"));
        }, OFFLINE_BATCH_MS);
        setTimeout(() => {
          if (offlineDone || currentSock !== sock) return;
          logger.warn("Offline messages never finished arriving; releasing held-back events");
          sock.ev.flush();
        }, OFFLINE_WAIT_MS);
      }
    }

    if (events["creds.update"]) await saveCreds();

    if (events["messaging-history.set"]) {
      const { chats, contacts, messages } = events["messaging-history.set"];
      let stored = 0;
      // Batch the whole history chunk into ONE transaction: SQLite commits once
      // instead of per-row, turning thousands of individual inserts (a slow sync)
      // into a single fast write. Prepared statements are cached in db.ts too.
      runInTransaction(() => {
        for (const c of contacts) saveContact(c);
        for (const chat of chats) {
          storeChat({
            jid: chat.id,
            name: chat.name,
            last_message_time: chat.conversationTimestamp
              ? new Date(Number(chat.conversationTimestamp) * 1000)
              : undefined,
          });
        }
        for (const msg of messages) {
          rememberMessage(msg);
          const parsed = parseMessageForDb(msg);
          if (parsed) {
            if (config.storeRaw) parsed.raw = encodeRawMessage(msg);
            storeMessage(parsed);
            stored++;
          }
        }
      });
      logger.info(`History sync: ${contacts.length} contacts, ${chats.length} chats, ${stored} messages.`);
    }

    if (events["messages.upsert"]) {
      const { messages, type } = events["messages.upsert"];
      if (type === "notify" || type === "append") {
        for (const msg of messages) {
          rememberMessage(msg);
          if (msg.message?.pollUpdateMessage) handlePollVote(sock, msg);
          const parsed = parseMessageForDb(msg);
          if (parsed) {
            if (config.storeRaw) parsed.raw = encodeRawMessage(msg);
            storeMessage(parsed);
            // pushName (the sender's self-set display name) is only present on
            // live messages, never in history sync. Capture it so @lid senders
            // resolve to a name in analytics going forward.
            const senderJid = msg.key?.participant || msg.key?.remoteJid;
            if (!msg.key?.fromMe && msg.pushName && senderJid) {
              storeContact({ jid: senderJid, notify: msg.pushName });
            }
            // Keep a copy of every sticker while its media link is still valid.
            if (msg.message?.stickerMessage) void rememberSticker(sock, msg);
          }
        }
      }
    }

    if (events["chats.update"]) {
      for (const cu of events["chats.update"]) {
        storeChat({
          jid: cu.id!,
          name: cu.name,
          last_message_time: cu.conversationTimestamp
            ? new Date(Number(cu.conversationTimestamp) * 1000)
            : undefined,
        });
      }
    }

    if (events["contacts.upsert"]) {
      for (const c of events["contacts.upsert"]) saveContact(c);
    }

    // WhatsApp's chat Lists arrive as labels (app-state sync): a list's name, and which chats are in it.
    // A list created before this server version only shows up once it changes (rename it, or remove and
    // re-add a chat); its chat additions from then on are recorded as they happen.
    if (events["labels.edit"]) {
      const label = events["labels.edit"];
      storeLabel({
        id: label.id,
        name: label.name,
        color: label.color,
        predefinedId: label.predefinedId,
        deleted: label.deleted,
      });
    }

    if (events["labels.association"]) {
      const { association, type } = events["labels.association"];
      // A chat in a list; a label on a single message (Business) carries a messageId and is skipped.
      // (Baileys doesn't export LabelAssociationType from its root, so this narrows by shape.)
      if (!("messageId" in association)) {
        setChatLabel(association.chatId, association.labelId, type === "add");
      }
    }
  });

  return sock;
}
