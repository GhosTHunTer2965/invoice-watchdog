import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";
import { isSupportedDocument } from "../tools.ts";

export interface GmailSyncResult {
  synced: string[];
  skipped: number;
  message: string;
}

interface GmailMessagePart {
  filename?: string;
  body?: { attachmentId?: string; data?: string };
  parts?: GmailMessagePart[];
}

function collectAttachmentParts(parts: GmailMessagePart[] = []): GmailMessagePart[] {
  const out: GmailMessagePart[] = [];
  for (const part of parts) {
    if (part.filename && part.body?.attachmentId && isSupportedDocument(part.filename)) {
      out.push(part);
    }
    if (part.parts) out.push(...collectAttachmentParts(part.parts));
  }
  return out;
}

/**
 * Fetches invoice/contract attachments from Gmail using the official Gmail REST API.
 * Set GMAIL_ACCESS_TOKEN (OAuth bearer token with gmail.readonly scope) and optional GMAIL_QUERY.
 */
export async function syncGmailAttachments(docsDir: string): Promise<GmailSyncResult> {
  const token = process.env.GMAIL_ACCESS_TOKEN;
  if (!token) {
    return {
      synced: [],
      skipped: 0,
      message: "GMAIL_ACCESS_TOKEN is not set. Add it to .env (with gmail.readonly scope) to auto-pull invoice attachments.",
    };
  }

  const query = process.env.GMAIL_QUERY || "has:attachment (invoice OR receipt OR renewal) newer_than:30d";
  const listUrl = `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent(query)}&maxResults=25`;

  const listRes = await fetch(listUrl, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!listRes.ok) {
    throw new Error(`Gmail list error (${listRes.status}): ${await listRes.text()}`);
  }

  const listData = (await listRes.json()) as { messages?: Array<{ id: string }> };
  const messages = listData.messages ?? [];
  if (messages.length === 0) {
    return { synced: [], skipped: 0, message: "No matching invoice emails found." };
  }

  mkdirSync(docsDir, { recursive: true });
  const synced: string[] = [];
  let skipped = 0;

  for (const msg of messages) {
    const msgRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}?format=full`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    if (!msgRes.ok) continue;
    const msgData = (await msgRes.json()) as { payload?: { parts?: GmailMessagePart[] } };
    const attachmentParts = collectAttachmentParts(msgData.payload?.parts);

    for (const part of attachmentParts) {
      const safeName = basename(part.filename!).replace(/[^a-zA-Z0-9._-]+/g, "-");
      const targetName = `gmail-${msg.id.slice(-6)}-${safeName}`;
      const targetPath = join(docsDir, targetName);
      if (existsSync(targetPath)) {
        skipped++;
        continue;
      }

      const attRes = await fetch(
        `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(msg.id)}/attachments/${encodeURIComponent(part.body!.attachmentId!)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      if (!attRes.ok) continue;
      const attData = (await attRes.json()) as { data?: string };
      if (!attData.data) continue;

      // Gmail uses URL-safe base64
      const normalized = attData.data.replace(/-/g, "+").replace(/_/g, "/");
      writeFileSync(targetPath, Buffer.from(normalized, "base64"));
      synced.push(targetName);
    }
  }

  return {
    synced,
    skipped,
    message: `Synced ${synced.length} attachment(s), skipped ${skipped} existing file(s).`,
  };
}
