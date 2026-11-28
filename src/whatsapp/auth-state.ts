import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
} from "baileys";

/**
 * Baileys' useMultiFileAuthState, with case-safe file names.
 *
 * Baileys stores every key in its own file named after the key's id, and those ids are case-sensitive
 * (app-state sync key ids are base64, e.g. "AAAAAEUt" and "AAAAAEUT"). On a case-insensitive disk (macOS's
 * default) two such keys share one file and overwrite each other, so chat-settings updates (Lists, pins,
 * archives, mutes) fail with "failed to find key ... to decode mutation". Here an id with capitals is stored
 * under a hex name instead. Ids without capitals (sessions, pre-keys, sender keys) keep their old names, so an
 * existing login keeps working; a capitalised key written before this fix is still read from its old name
 * until it is written again.
 */

const locks = new Map<string, Promise<unknown>>();

/** Run fn once every earlier operation on the same file has finished. */
function locked<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const next = (locks.get(file) ?? Promise.resolve()).catch(() => undefined).then(fn);
  locks.set(file, next);
  next.then(
    () => { if (locks.get(file) === next) locks.delete(file); },
    () => { if (locks.get(file) === next) locks.delete(file); },
  );
  return next;
}

/** A key id as part of a file name that no other id can share, even on a case-insensitive disk. */
export function caseSafeId(id: string): string {
  return /[A-Z]/.test(id) ? `%${Buffer.from(id, "utf8").toString("hex")}` : id;
}

function fixFileName(file: string): string {
  return file.replace(/\//g, "__").replace(/:/g, "-");
}

/** Told when Baileys needs an app-state key the store doesn't have, and when app-state keys are stored. */
export interface AppStateKeyWatch {
  missing?: (id: string) => void;
  stored?: (ids: string[]) => void;
}

export async function useCaseSafeAuthState(
  folder: string,
  watch: AppStateKeyWatch = {},
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const full = (file: string) => path.join(folder, fixFileName(file));
  const writeData = (data: unknown, file: string) =>
    locked(full(file), () => writeFile(full(file), JSON.stringify(data, BufferJSON.replacer)));
  const readData = async (file: string): Promise<any> => {
    try {
      return await locked(full(file), async () =>
        JSON.parse(await readFile(full(file), { encoding: "utf-8" }), BufferJSON.reviver));
    } catch {
      return null;
    }
  };
  const removeData = (file: string) => locked(full(file), () => unlink(full(file)).catch(() => undefined));

  const info = await stat(folder).catch(() => undefined);
  if (info && !info.isDirectory()) {
    throw new Error(`found something that is not a directory at ${folder}; delete it or choose another location`);
  }
  if (!info) await mkdir(folder, { recursive: true });

  const creds: AuthenticationCreds = (await readData("creds.json")) || initAuthCreds();
  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data: { [id: string]: any } = {};
          await Promise.all(ids.map(async (id) => {
            const safe = caseSafeId(id);
            let value = await readData(`${type}-${safe}.json`);
            if (value == null && safe !== id) value = await readData(`${type}-${id}.json`);  // written before the fix
            if (type === "app-state-sync-key") {
              if (value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
              else watch.missing?.(id);
            }
            data[id] = value;
          }));
          return data;
        },
        set: async (data) => {
          const tasks: Promise<unknown>[] = [];
          const all = data as Record<string, Record<string, unknown>>;
          for (const category in all) {
            for (const id in all[category]) {
              const value = all[category][id];
              const safe = caseSafeId(id);
              const file = `${category}-${safe}.json`;
              tasks.push(value ? writeData(value, file) : removeData(file));
              // A deleted key must not come back from its pre-fix copy (once written, the old copy is never read).
              if (!value && safe !== id) tasks.push(removeData(`${category}-${id}.json`));
            }
          }
          await Promise.all(tasks);
          const keys = Object.keys(all["app-state-sync-key"] ?? {}).filter((id) => all["app-state-sync-key"][id]);
          if (keys.length) watch.stored?.(keys);
        },
      },
    },
    saveCreds: async () => {
      await writeData(creds, "creds.json");
    },
  };
}
