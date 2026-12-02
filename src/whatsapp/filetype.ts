import path from "node:path";

/**
 * The file extension a downloaded attachment is saved with, so whatever reads it next (Claude's Read tool opens
 * .pdf and images, Ozzy's readfile.py Word/Excel/PowerPoint) knows what it is. In order: the type WhatsApp
 * says it is, the extension of the sender's file name (only well-known ones), the file's first bytes, and
 * last the kind of message. No imports beyond node:path, so tests can load it without Baileys.
 */
const BY_MIME: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-excel": ".xls",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": ".xlsx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "application/vnd.oasis.opendocument.text": ".odt",
  "application/vnd.oasis.opendocument.spreadsheet": ".ods",
  "application/vnd.oasis.opendocument.presentation": ".odp",
  "application/rtf": ".rtf",
  "text/rtf": ".rtf",
  "text/plain": ".txt",
  "text/csv": ".csv",
  "text/html": ".html",
  "text/calendar": ".ics",
  "text/vcard": ".vcf",
  "text/x-vcard": ".vcf",
  "application/json": ".json",
  "application/zip": ".zip",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "video/mp4": ".mp4",
  "video/quicktime": ".mov",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "audio/aac": ".aac",
  "audio/wav": ".wav",
};

// Extensions taken from a sender's file name: only these, so a name can't make us save an odd file type.
const KNOWN = new Set([...Object.values(BY_MIME), ".jpeg", ".pages", ".numbers", ".key", ".md", ".tsv", ".xml"]);

const BY_KIND: Record<string, string> = { image: ".jpg", video: ".mp4", audio: ".ogg", sticker: ".webp" };

function sniff(head?: Uint8Array | null): string | null {
  if (!head || head.length < 4) return null;
  const start = Buffer.from(head.subarray(0, 8)).toString("latin1");
  if (start.startsWith("%PDF")) return ".pdf";
  if (start.startsWith("\x89PNG")) return ".png";
  if (start.startsWith("\xff\xd8\xff")) return ".jpg";
  return null;
}

export function mediaExtension(
  mediaType: string,
  mimetype?: string | null,
  fileName?: string | null,
  head?: Uint8Array | null,
): string {
  if (mediaType === "sticker") return ".webp";
  const mime = String(mimetype ?? "").split(";")[0]!.trim().toLowerCase();
  if (BY_MIME[mime]) return BY_MIME[mime]!;
  const fromName = path.extname(String(fileName ?? "")).toLowerCase();
  if (KNOWN.has(fromName)) return fromName;
  return sniff(head) ?? BY_KIND[mediaType] ?? ".bin";
}
