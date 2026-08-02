import { createClient } from "@supabase/supabase-js";
import { randomUUID } from "crypto";
import { envStore } from "../env-store";

const storage = createClient(envStore.SUPABASE_URL, envStore.SUPABASE_SERVICE_ROLE_KEY);
const BUCKET = envStore.SUPABASE_STORAGE_BUCKET;

export function generateS3Key(prefix: string, entityId: string, filename: string): string {
  const sanitized = filename.replace(/[^a-zA-Z0-9.-]/g, "_");
  const uniqueId = randomUUID().slice(0, 8);
  return `${prefix}/${entityId}/${Date.now()}-${uniqueId}-${sanitized}`;
}

export async function getUploadPresignedUrl(
  key: string,
  contentType: string,
  expiresIn = 3600
): Promise<string> {
  const { data, error } = await storage.storage.from(BUCKET).createSignedUploadUrl(key);
  if (error || !data) throw new Error(`Unable to create Supabase upload URL: ${error?.message ?? "unknown error"}`);
  // Supabase signed upload URLs expire after two hours; the API does not allow a custom TTL.
  void contentType;
  void expiresIn;
  return data.signedUrl;
}

export async function getDownloadPresignedUrl(
  key: string,
  filename: string,
  expiresIn = 3600
): Promise<string> {
  const { data, error } = await storage.storage.from(BUCKET).createSignedUrl(key, expiresIn, {
    download: filename,
  });
  if (error || !data) throw new Error(`Unable to create Supabase download URL: ${error?.message ?? "unknown error"}`);
  return data.signedUrl;
}

export async function downloadFile(key: string): Promise<Buffer> {
  const { data, error } = await storage.storage.from(BUCKET).download(key);
  if (error || !data) throw new Error(`Unable to download Supabase object: ${error?.message ?? "unknown error"}`);
  return Buffer.from(await data.arrayBuffer());
}
