import "server-only";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

export const GOOGLE_SEND_SCOPE = "https://www.googleapis.com/auth/gmail.send";
export const GOOGLE_READ_SCOPE = "https://www.googleapis.com/auth/gmail.readonly";
export const GOOGLE_SCOPE = `openid email profile ${GOOGLE_SEND_SCOPE} ${GOOGLE_READ_SCOPE}`;

export function googleGrantedPermissions(scope: string | undefined) {
  const granted = new Set((scope ?? "").split(/\s+/).filter(Boolean));
  return {
    canSend: granted.has(GOOGLE_SEND_SCOPE),
    canRead: granted.has(GOOGLE_READ_SCOPE),
  };
}
export const GOOGLE_STATE_COOKIE = "recensa_google_oauth_state";
export const GOOGLE_VERIFIER_COOKIE = "recensa_google_oauth_verifier";
export const GOOGLE_CONTEXT_COOKIE = "recensa_google_oauth_context";

export function googleConfig() {
  const clientId = process.env.GOOGLE_MAIL_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_MAIL_CLIENT_SECRET;
  const redirectUri = process.env.GOOGLE_MAIL_REDIRECT_URI;
  const key = process.env.MAIL_TOKEN_ENCRYPTION_KEY;
  if (!clientId || !clientSecret || !redirectUri || !key || !/^[a-f0-9]{64}$/i.test(key)) {
    throw new Error("Google mailbox connection is not configured.");
  }
  if (!redirectUri.startsWith("https://")) throw new Error("OAuth redirect must use HTTPS.");
  return { clientId, clientSecret, redirectUri, key: Buffer.from(key, "hex") };
}

export function encryptToken(token: string, key: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(token, "utf8"), cipher.final()]);
  return `v1:${iv.toString("base64url")}:${cipher.getAuthTag().toString("base64url")}:${encrypted.toString("base64url")}`;
}


export function decryptToken(value: string, key: Buffer): string {
  const parts = value.split(":");

  if (parts.length !== 4 || parts[0] !== "v1") {
    throw new Error("Invalid encrypted token format.");
  }

  const iv = Buffer.from(parts[1], "base64url");
  const tag = Buffer.from(parts[2], "base64url");
  const encrypted = Buffer.from(parts[3], "base64url");

  if (iv.length !== 12 || tag.length !== 16) {
    throw new Error("Invalid encrypted token.");
  }

  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);

  return Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]).toString("utf8");
}
