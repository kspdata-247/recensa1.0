import "server-only";

import { randomUUID } from "node:crypto";

import { createClient } from "@supabase/supabase-js";
import {
  decryptToken,
  encryptToken,
  quickbooksConfig,
} from "./quickbooks";

type Credentials = {
  access_token_ciphertext: string;
  refresh_token_ciphertext: string;
  access_token_expires_at: string;
  refresh_token_expires_at: string | null;
};

function accountingAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !key) {
    throw new Error("Accounting service is not configured.");
  }

  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

const pendingRefreshes = new Map<string, Promise<string>>();

export function getQuickbooksAccessToken(connectionId: string): Promise<string> {
  const pending = pendingRefreshes.get(connectionId);
  if (pending) return pending;

  const operation = loadOrRefreshQuickbooksAccessToken(connectionId);
  pendingRefreshes.set(connectionId, operation);

  void operation.finally(() => {
    if (pendingRefreshes.get(connectionId) === operation) {
      pendingRefreshes.delete(connectionId);
    }
  }).catch(() => {});

  return operation;
}

async function loadOrRefreshQuickbooksAccessToken(connectionId: string) {
  const admin = accountingAdmin();
  const config = quickbooksConfig();

  const loadCredentials = async (): Promise<Credentials> => {
    const { data: connection, error: connectionError } = await admin
      .from("accounting_connections")
      .select("id")
      .eq("id", connectionId)
      .eq("provider", "quickbooks")
      .eq("status", "connected")
      .single();

    if (connectionError || !connection) {
      throw new Error("QuickBooks connection is unavailable.");
    }

    const { data, error } = await admin
      .from("accounting_credentials")
      .select(
        "access_token_ciphertext,refresh_token_ciphertext,access_token_expires_at,refresh_token_expires_at"
      )
      .eq("connection_id", connectionId)
      .single();

    if (error || !data) {
      throw new Error("QuickBooks credentials are unavailable.");
    }

    return data as Credentials;
  };

  let credentials = await loadCredentials();

  if (
    Date.parse(credentials.access_token_expires_at) >
    Date.now() + 120_000
  ) {
    return decryptToken(credentials.access_token_ciphertext, config.key);
  }

  const leaseOwner = randomUUID();
  let acquired = false;

  for (let attempt = 0; attempt < 12; attempt++) {
    const { data, error } = await admin.rpc(
      "acquire_quickbooks_refresh_lease",
      {
        target_connection_id: connectionId,
        target_lease_owner: leaseOwner,
      }
    );

    if (error) {
      throw new Error("Could not acquire QuickBooks refresh lease.");
    }

    if (data === true) {
      acquired = true;
      break;
    }

    await new Promise((resolve) => setTimeout(resolve, 500));

    const latest = await loadCredentials();

    if (
      latest.refresh_token_ciphertext !==
        credentials.refresh_token_ciphertext &&
      Date.parse(latest.access_token_expires_at) > Date.now() + 30_000
    ) {
      return decryptToken(latest.access_token_ciphertext, config.key);
    }
  }

  if (!acquired) {
    throw new Error("QuickBooks refresh is busy. Please retry.");
  }

  try {
    credentials = await loadCredentials();

    if (
      Date.parse(credentials.access_token_expires_at) >
      Date.now() + 120_000
    ) {
      return decryptToken(credentials.access_token_ciphertext, config.key);
    }

    if (
      !credentials.refresh_token_expires_at ||
      Date.parse(credentials.refresh_token_expires_at) <= Date.now()
    ) {
      throw new Error("QuickBooks must be reconnected.");
    }

    const refreshToken = decryptToken(
      credentials.refresh_token_ciphertext,
      config.key
    );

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
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(20_000),
      cache: "no-store",
    }
  );

  if (!response.ok) {
    const latest = await loadCredentials();

    if (
      latest.refresh_token_ciphertext !==
        credentials.refresh_token_ciphertext &&
      Date.parse(latest.access_token_expires_at) > Date.now() + 30_000
    ) {
      return decryptToken(latest.access_token_ciphertext, config.key);
    }

    throw new Error(
      `QuickBooks token refresh failed (${response.status}).`
    );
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
    typeof tokens.expires_in !== "number" ||
    typeof tokens.x_refresh_token_expires_in !== "number" ||
    !Number.isFinite(tokens.expires_in) ||
    !Number.isFinite(tokens.x_refresh_token_expires_in) ||
    tokens.expires_in <= 0 ||
    tokens.x_refresh_token_expires_in <= 0
  ) {
    throw new Error("QuickBooks returned incomplete refresh credentials.");
  }

  const { data: rotated, error: rotationError } = await admin.rpc(
    "rotate_quickbooks_credentials",
    {
      target_connection_id: connectionId,
      target_lease_owner: leaseOwner,
      expected_refresh_token_ciphertext:
        credentials.refresh_token_ciphertext,
      new_access_token_ciphertext: encryptToken(
        tokens.access_token,
        config.key
      ),
      new_refresh_token_ciphertext: encryptToken(
        tokens.refresh_token,
        config.key
      ),
      new_access_expires_at: new Date(
        Date.now() + tokens.expires_in * 1000
      ).toISOString(),
      new_refresh_expires_at: new Date(
        Date.now() + tokens.x_refresh_token_expires_in * 1000
      ).toISOString(),
    }
  );

  if (rotationError) {
    throw new Error("Could not save refreshed QuickBooks credentials.");
  }

  if (rotated === true) {
    return tokens.access_token;
  }

  const latest = await loadCredentials();

  if (
    latest.refresh_token_ciphertext !==
      credentials.refresh_token_ciphertext &&
    Date.parse(latest.access_token_expires_at) > Date.now() + 30_000
  ) {
    return decryptToken(latest.access_token_ciphertext, config.key);
  }

  throw new Error("QuickBooks credentials changed during refresh.");
  } finally {
    const { error } = await admin.rpc(
      "release_quickbooks_refresh_lease",
      {
        target_connection_id: connectionId,
        target_lease_owner: leaseOwner,
      }
    );

    if (error) {
      console.error("QuickBooks refresh lease release failed.");
    }
  }
}
