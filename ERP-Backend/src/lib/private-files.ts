import { randomUUID } from "node:crypto";
import { supabaseAdmin } from "../../db/client";
import { HttpError } from "./http-error";

/**
 * Small private documents (homework, health records). The type is checked against the file's own first bytes, not what
 * the browser claims; nothing is public, and reading goes through a link that expires after two minutes.
 */
export const MAX_PRIVATE_FILE = 5 * 1024 * 1024;
export const PRIVATE_TYPES = ["application/pdf", "image/png", "image/jpeg"];
const SIGS = [
  { mime: "application/pdf", ext: "pdf", ok: (b: Buffer) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
  { mime: "image/png", ext: "png", ok: (b: Buffer) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mime: "image/jpeg", ext: "jpg", ok: (b: Buffer) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
];
export const cleanName = (raw: string) => { let n = raw; try { n = decodeURIComponent(raw); } catch { /* not encoded */ } return n.replace(/[^\w.\- ()]/g, "_").slice(0, 100) || "document"; };

export function checkPrivateFile(mime: string, data: Buffer) {
  if (!data.length) throw new HttpError(400, "Choose a file.");
  if (data.length > MAX_PRIVATE_FILE) throw new HttpError(413, "The file is larger than 5 MB.");
  const sig = SIGS.find((s) => s.mime === mime);
  if (!sig || !sig.ok(data)) throw new HttpError(415, "Upload a PDF, JPG or PNG file.");
  return sig;
}
/** Stores the file under the school's own folder and returns its path. */
export async function storePrivateFile(bucket: string, folder: string, mime: string, data: Buffer): Promise<string> {
  const sig = checkPrivateFile(mime, data);
  const made = await supabaseAdmin.storage.createBucket(bucket, { public: false, fileSizeLimit: MAX_PRIVATE_FILE });
  if (made.error && !/already exists|duplicate/i.test(made.error.message)) throw new HttpError(503, "File storage is not available right now. Please try again later.");
  const path = `${folder}/${randomUUID()}.${sig.ext}`;
  if ((await supabaseAdmin.storage.from(bucket).upload(path, data, { contentType: sig.mime, upsert: false })).error) throw new HttpError(502, "Could not store the file. Please try again.");
  return path;
}
export async function privateLink(bucket: string, path: string) {
  const link = await supabaseAdmin.storage.from(bucket).createSignedUrl(path, 120);
  if (link.error || !link.data) throw new HttpError(502, "Could not open the document.");
  return { url: link.data.signedUrl };
}
export const removePrivateFile = async (bucket: string, path: string) => { await supabaseAdmin.storage.from(bucket).remove([path]); };
