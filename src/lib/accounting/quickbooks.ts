import "server-only";

import { encryptToken, decryptToken } from "@/lib/company-email/google";

export const QUICKBOOKS_SCOPE = "com.intuit.quickbooks.accounting";
export const QUICKBOOKS_STATE_COOKIE = "recensa_qb_oauth_state";
export const QUICKBOOKS_CONTEXT_COOKIE = "recensa_qb_oauth_context";

export function quickbooksConfig() {
  const clientId = process.env.QUICKBOOKS_CLIENT_ID;
  const clientSecret = process.env.QUICKBOOKS_CLIENT_SECRET;
  const redirectUri = process.env.QUICKBOOKS_REDIRECT_URI;
  const encryptionKey = process.env.MAIL_TOKEN_ENCRYPTION_KEY;
  const environment = process.env.QUICKBOOKS_ENVIRONMENT ?? "sandbox";

  if (
    !clientId ||
    !clientSecret ||
    !redirectUri ||
    !encryptionKey ||
    !/^[a-f0-9]{64}$/i.test(encryptionKey)
  ) {
    throw new Error("QuickBooks integration is not configured.");
  }

  if (!redirectUri.startsWith("https://")) {
    throw new Error("QuickBooks OAuth redirect must use HTTPS.");
  }

  if (!["sandbox", "production"].includes(environment)) {
    throw new Error("Invalid QuickBooks environment.");
  }

  return {
    clientId,
    clientSecret,
    redirectUri,
    environment,
    key: Buffer.from(encryptionKey, "hex"),
  };
}

export { encryptToken, decryptToken };

export function quickbooksAuthorizationUrl(state: string) {
  const config = quickbooksConfig();

  const url = new URL("https://appcenter.intuit.com/connect/oauth2");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("scope", QUICKBOOKS_SCOPE);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("state", state);

  return url;
}

export async function exchangeQuickbooksCode(code: string) {
  const config = quickbooksConfig();

  const authorization = Buffer.from(
    `${config.clientId}:${config.clientSecret}`
  ).toString("base64");

  const response = await fetch(
    "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer",
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${authorization}`,
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: config.redirectUri,
      }),
      cache: "no-store",
    }
  );

  if (!response.ok) {
    throw new Error(`QuickBooks token exchange failed (${response.status}).`);
  }

  const tokens = (await response.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    x_refresh_token_expires_in?: number;
  };

  if (
    !tokens.access_token ||
    !tokens.refresh_token ||
    !tokens.expires_in ||
    !tokens.x_refresh_token_expires_in
  ) {
    throw new Error("QuickBooks returned incomplete OAuth credentials.");
  }

  return {
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
    accessExpiresAt: new Date(
      Date.now() + tokens.expires_in * 1000
    ).toISOString(),
    refreshExpiresAt: new Date(
      Date.now() + tokens.x_refresh_token_expires_in * 1000
    ).toISOString(),
  };
}
