import "server-only";

import { createClient } from "@supabase/supabase-js";
import { decryptToken, encryptToken, googleConfig } from "./google";

type Credentials = {
  connection_id: string;
  access_token_ciphertext: string;
  refresh_token_ciphertext: string | null;
  access_token_expires_at: string | null;
};

export function mailAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error("Mail service is not configured.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function encodeHeader(value: string) {
  if (/[\r\n]/.test(value)) {
    throw new Error("Invalid email header.");
  }

  return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

function encodeAddress(value: string) {
  if (
    /[\r\n]/.test(value) ||
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(value)
  ) {
    throw new Error("Invalid email address.");
  }

  return value;
}

function createRawMessage(
  from: string,
  to: string,
  subject: string,
  body: string,
) {
  const normalizedBody = body.replace(/\r\n|\r|\n/g, "\r\n");

  const message = [
    `From: <${encodeAddress(from)}>`,
    `To: <${encodeAddress(to)}>`,
    `Subject: ${encodeHeader(subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(normalizedBody, "utf8").toString("base64"),
  ].join("\r\n");

  return Buffer.from(message, "utf8").toString("base64url");
}

export async function getGoogleAccessToken(connectionId: string) {
  const admin = mailAdmin();
  const config = googleConfig();

  const { data, error } = await admin
    .from("company_email_credentials")
    .select(
      "connection_id,access_token_ciphertext,refresh_token_ciphertext,access_token_expires_at",
    )
    .eq("connection_id", connectionId)
    .single();

  if (error || !data) {
    throw new Error("Mailbox credentials unavailable.");
  }

  const credentials = data as Credentials;

  const expiresAt = credentials.access_token_expires_at
    ? Date.parse(credentials.access_token_expires_at)
    : 0;

  if (expiresAt > Date.now() + 120_000) {
    return decryptToken(credentials.access_token_ciphertext, config.key);
  }

  if (!credentials.refresh_token_ciphertext) {
    throw new Error("Mailbox must be reconnected.");
  }

  const refreshToken = decryptToken(
    credentials.refresh_token_ciphertext,
    config.key,
  );

  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: config.clientId,
      client_secret: config.clientSecret,
      refresh_token: refreshToken,
      grant_type: "refresh_token",
    }),
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    // Google's OAuth error code is safe to log; never log the response body,
    // refresh token, client secret, or token request parameters.
    let googleError = "unknown";
    try {
      const payload = (await response.json()) as { error?: unknown };
      if (
        typeof payload.error === "string" &&
        /^[a-z_]{1,60}$/.test(payload.error)
      ) {
        googleError = payload.error;
      }
    } catch {
      // A non-JSON response must not leak into logs.
    }
    console.error("Google OAuth refresh rejected", {
      status: response.status,
      googleError,
    });
    throw new Error("Google token refresh failed.");
  }

  const tokens = (await response.json()) as {
    access_token?: string;
    expires_in?: number;
  };

  if (!tokens.access_token) {
    throw new Error("Google returned no access token.");
  }

  const { error: updateError } = await admin
    .from("company_email_credentials")
    .update({
      access_token_ciphertext: encryptToken(tokens.access_token, config.key),
      access_token_expires_at: new Date(
        Date.now() + Math.max(60, tokens.expires_in ?? 3600) * 1000,
      ).toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("connection_id", connectionId);

  if (updateError) {
    throw new Error("Could not save refreshed mailbox credentials.");
  }

  return tokens.access_token;
}

export async function sendGoogleMessage(params: {
  accessToken: string;
  from: string;
  to: string;
  subject: string;
  body: string;
}) {
  const raw = createRawMessage(
    params.from,
    params.to,
    params.subject,
    params.body,
  );

  let response: Response;

  try {
    response = await fetch(
      "https://gmail.googleapis.com/gmail/v1/users/me/messages/send",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${params.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ raw }),
        cache: "no-store",
        signal: AbortSignal.timeout(20000),
      },
    );
  } catch {
    // The request may have reached Gmail before the connection failed.
    throw new Error("GMAIL_OUTCOME_UNKNOWN");
  }

  if (!response.ok) {
    // Conservatively classify an unsuccessful API response as uncertain.
    throw new Error("GMAIL_OUTCOME_UNKNOWN");
  }

  const result = (await response.json()) as {
    id?: string;
    threadId?: string;
  };

  if (!result.id) {
    throw new Error("GMAIL_OUTCOME_UNKNOWN");
  }

  return {
    messageId: result.id,
    threadId: result.threadId ?? null,
  };
}
