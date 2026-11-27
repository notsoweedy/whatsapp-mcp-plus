import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { getSock } from "../../whatsapp/connection.ts";
import { getMessageById, setChatLabel } from "../../db.ts";
import {
  pinChat,
  muteChat,
  removeChatFromList,
  starMessage,
  setBlockStatus,
  checkOnWhatsApp,
  getProfilePicture,
  setProfileStatus,
  setProfileName,
} from "../../whatsapp/actions.ts";
import { assertMutationsAllowed, guardedMutation } from "../../safety/index.ts";
import { jsonResult, textResult, safeHandler, errorResult } from "../format.ts";
import { normalizeRecipient } from "./send.ts";
import { READ_REMOTE, UPDATE_REMOTE, DESTRUCTIVE_REMOTE } from "../annotations.ts";

export function registerChatTools(server: McpServer): void {
  server.tool(
    "check_number_on_whatsapp",
    { numbers: z.array(z.string()).min(1).describe("Phone numbers (with country code) to check") },
    { ...READ_REMOTE, title: "Check number on WhatsApp" },
    safeHandler(async ({ numbers }: any) => {
      const res = await checkOnWhatsApp(getSock(), numbers);
      return jsonResult(res);
    }),
  );

  server.tool(
    "get_profile_picture",
    { jid: z.string().describe("Contact or group JID") },
    { ...READ_REMOTE, title: "Get profile picture" },
    safeHandler(async ({ jid }: any) => {
      const url = await getProfilePicture(getSock(), normalizeRecipient(jid));
      return jsonResult({ url });
    }),
  );

  server.tool(
    "pin_chat",
    { chat_jid: z.string(), pinned: z.boolean().default(true) },
    { ...UPDATE_REMOTE, title: "Pin chat" },
    safeHandler(async ({ chat_jid, pinned }: any) => {
      assertMutationsAllowed("pin_chat");
      await pinChat(getSock(), chat_jid, pinned);
      return textResult(`${pinned ? "Pinned" : "Unpinned"} ${chat_jid}`);
    }),
  );

  server.tool(
    "remove_from_list",
    {
      chat_jid: z.string().describe("The chat, as stored in chat_labels"),
      list_id: z.string().describe("The list's id (labels.id)"),
    },
    { ...UPDATE_REMOTE, title: "Remove chat from a list" },
    safeHandler(async ({ chat_jid, list_id }: any) => {
      assertMutationsAllowed("remove_from_list");
      await removeChatFromList(getSock(), chat_jid, list_id);
      setChatLabel(chat_jid, list_id, false);
      return textResult(`Removed ${chat_jid} from list ${list_id}`);
    }),
  );

  server.tool(
    "mute_chat",
    {
      chat_jid: z.string(),
      duration_hours: z.number().min(0).default(8).describe("Mute duration in hours; 0 unmutes"),
    },
    { ...UPDATE_REMOTE, title: "Mute chat" },
    safeHandler(async ({ chat_jid, duration_hours }: any) => {
      assertMutationsAllowed("mute_chat");
      const ms = duration_hours > 0 ? Math.round(duration_hours * 3600_000) : null;
      await muteChat(getSock(), chat_jid, ms);
      return textResult(ms ? `Muted ${chat_jid} for ${duration_hours}h` : `Unmuted ${chat_jid}`);
    }),
  );

  server.tool(
    "star_message",
    { message_id: z.string(), star: z.boolean().default(true) },
    { ...UPDATE_REMOTE, title: "Star message" },
    safeHandler(async ({ message_id, star }: any) => {
      assertMutationsAllowed("star_message");
      const row = getMessageById(message_id);
      if (!row) return errorResult(`Unknown message id ${message_id}`);
      await starMessage(getSock(), row.chat_jid, row.id, row.is_from_me, star);
      return textResult(`${star ? "Starred" : "Unstarred"} ${message_id}`);
    }),
  );

  server.tool(
    "block_contact",
    {
      jid: z.string(),
      block: z.boolean().default(true).describe("true=block, false=unblock"),
      confirm_token: z.string().optional().describe("Token from a prior staged block, to confirm it"),
    },
    { ...DESTRUCTIVE_REMOTE, title: "Block contact" },
    safeHandler(async ({ jid, block, confirm_token }: any) => {
      const target = normalizeRecipient(jid);
      // Unblocking is benign; blocking is destructive -> stage/confirm.
      if (!block) {
        assertMutationsAllowed("block_contact");
        await setBlockStatus(getSock(), target, false);
        return textResult(`Unblocked ${jid}`);
      }
      const outcome = await guardedMutation({
        action: "block_contact",
        description: `Block ${jid}`,
        confirmToken: confirm_token,
        run: () => setBlockStatus(getSock(), target, true),
      });
      return jsonResult(outcome);
    }),
  );

  server.tool(
    "set_profile_status",
    { status: z.string().describe("Your new WhatsApp 'about' text") },
    { ...UPDATE_REMOTE, title: "Set profile status" },
    safeHandler(async ({ status }: any) => {
      assertMutationsAllowed("set_profile_status");
      await setProfileStatus(getSock(), status);
      return textResult("Profile status updated");
    }),
  );

  server.tool(
    "set_profile_name",
    { name: z.string().min(1) },
    { ...UPDATE_REMOTE, title: "Set profile name" },
    safeHandler(async ({ name }: any) => {
      assertMutationsAllowed("set_profile_name");
      await setProfileName(getSock(), name);
      return textResult("Profile name updated");
    }),
  );
}
