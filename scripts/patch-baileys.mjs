#!/usr/bin/env node
// Two fixes to Baileys' message receiving, applied after `npm install` (postinstall) and safe to run again.
//
// 1. A message Baileys can't place (e.g. from a business "@bot" address: "Unknown message type") threw before it
//    was acknowledged, so WhatsApp sent it again on every reconnect. It's now logged and acknowledged.
// 2. A message that failed to decrypt got a retry request (asking the sender to send it again) but was never
//    acknowledged, so WhatsApp kept it queued and replayed every one on each reconnect. Thousands piled up; replaying
//    them took so long the connection timed out, and the next connection replayed them again. They're acknowledged
//    now, after the retry request (a resent copy arrives as a new message).
// 3. While offline messages arrive they're processed one by one; one that threw ended the loop with
//    `isProcessing` still true, so every message after it (the owner's replies too) waited until the next
//    reconnect, which hit the same message again. Each one now fails on its own and the loop goes on.
//
// Each change is found by its exact text; if Baileys changed and the text isn't there, this says so and fails,
// rather than leaving the fix silently missing.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const MARK = "/* whatsapp-mcp-plus patch */";
const require = createRequire(import.meta.url);
const root = dirname(require.resolve("baileys/package.json"));
const file = join(root, "lib", "Socket", "messages-recv.js");

const edits = [
  {
    name: "acknowledge messages that can't be decoded",
    from: `        const { fullMessage: msg, category, author, decrypt } = decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger);`,
    to: `        ${MARK}
        let decoded;
        try {
            decoded = decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger);
        }
        catch (error) {
            logger.warn({ err: error, attrs: node.attrs }, 'message can not be decoded; acknowledging it so it is not sent again');
            await sendMessageAck(node);
            return;
        }
        const { fullMessage: msg, category, author, decrypt } = decoded;`,
  },
  {
    name: "acknowledge messages that failed to decrypt",
    from: `                            else {
                                logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        });
                    }`,
    to: `                            else {
                                logger.debug({ node }, 'connection closed, ignoring retry req');
                            }
                        });
                        ${MARK}
                        await sendMessageAck(node);
                    }`,
  },
  {
    name: "keep processing offline messages after one fails",
    from: `                    await nodeProcessor(node);
                }
                isProcessing = false;
            };`,
    to: `                    ${MARK}
                    try {
                        await nodeProcessor(node);
                    }
                    catch (error) {
                        onUnexpectedError(error, 'processing offline node');
                    }
                }
                isProcessing = false;
            };`,
  },
];

let text = readFileSync(file, "utf8");
let changed = 0;
for (const edit of edits) {
  if (text.includes(edit.to)) continue;
  const count = text.split(edit.from).length - 1;
  if (count !== 1) {
    console.error(`patch-baileys: can't "${edit.name}": its code was found ${count} times in ${file}`);
    process.exit(1);
  }
  text = text.replace(edit.from, edit.to);
  changed++;
}
if (changed) writeFileSync(file, text);
console.log(`patch-baileys: ${changed ? `${changed} change(s) applied` : "already applied"}`);
