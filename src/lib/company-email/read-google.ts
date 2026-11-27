import "server-only";

import { getGoogleAccessToken } from "./send-google";

const GMAIL_API = "https://gmail.googleapis.com/gmail/v1/users/me";

export type GmailMessage = {
  id: string;
  threadId: string;
  historyId?: string;
  internalDate?: string;
  labelIds?: string[];
  snippet?: string;
  payload?: {
    mimeType?: string;
    headers?: Array<{ name: string; value: string }>;
    body?: { data?: string };
    parts?: GmailMessagePart[];
  };
};

type GmailMessagePart = {
  mimeType?: string;
  body?: { data?: string };
  parts?: GmailMessagePart[];
};

export type GmailHistoryPage = {
  history?: Array<{
    id: string;
    messagesAdded?: Array<{
      message: { id: string; threadId?: string };
    }>;
  }>;
  nextPageToken?: string;
  historyId?: string;
};

export class GmailApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`Gmail API error: ${code}`);
  }
}

async function gmailGet<T>(
  connectionId: string,
  path: string,
  params?: URLSearchParams,
): Promise<T> {
  const token = await getGoogleAccessToken(connectionId);
  const url = `${GMAIL_API}/${path}${params ? `?${params}` : ""}`;

  const response = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    cache: "no-store",
    signal: AbortSignal.timeout(15000),
  });

  if (!response.ok) {
    const code =
      response.status === 404
        ? path === "history"
          ? "HISTORY_NOT_FOUND"
          : "GMAIL_RESOURCE_NOT_FOUND"
        : response.status === 401 || response.status === 403
          ? "GMAIL_ACCESS_DENIED"
          : "GMAIL_REQUEST_FAILED";

    if (response.status === 401 || response.status === 403) {
      let reason = "unknown";

      try {
        const body = (await response.json()) as {
          error?: {
            status?: string;
            errors?: Array<{ reason?: string }>;
          };
        };

        const candidate =
          body.error?.errors?.[0]?.reason ??
          body.error?.status ??
          "unknown";

        if (/^[A-Za-z0-9_]{1,80}$/.test(candidate)) {
          reason = candidate;
        }
      } catch {
        // Do not expose response bodies or credentials.
      }

      console.error("Gmail API access denied", {
        status: response.status,
        operation: path.split("/")[0],
        reason,
      });
    }

    throw new GmailApiError(response.status, code);
  }

  return (await response.json()) as T;
}

export function getGmailProfile(connectionId: string) {
  return gmailGet<{ emailAddress: string; historyId: string }>(
    connectionId,
    "profile",
  );
}

export function getGmailHistory(
  connectionId: string,
  startHistoryId: string,
  pageToken?: string,
) {
  const params = new URLSearchParams({
    startHistoryId,
    historyTypes: "messageAdded",
    maxResults: "100",
  });

  if (pageToken) params.set("pageToken", pageToken);

  return gmailGet<GmailHistoryPage>(
    connectionId,
    "history",
    params,
  );
}

export function getGmailMessage(
  connectionId: string,
  messageId: string,
) {
  return gmailGet<GmailMessage>(
    connectionId,
    `messages/${encodeURIComponent(messageId)}`,
    new URLSearchParams({ format: "full" }),
  );
}

export function getGmailThread(
  connectionId: string,
  threadId: string,
) {
  return gmailGet<{ id: string; messages?: GmailMessage[] }>(
    connectionId,
    `threads/${encodeURIComponent(threadId)}`,
    new URLSearchParams({ format: "full" }),
  );
}

export function gmailHeader(
  message: GmailMessage,
  name: string,
): string | null {
  return message.payload?.headers?.find(
    (header) => header.name.toLowerCase() === name.toLowerCase(),
  )?.value ?? null;
}

export function gmailTextBody(message: GmailMessage): string {
  function findPlainText(
    part: GmailMessagePart,
  ): string | null {
    if (part.mimeType === "text/plain" && part.body?.data) {
      return part.body.data;
    }

    for (const child of part.parts ?? []) {
      const found = findPlainText(child);
      if (found) return found;
    }

    return null;
  }

  const encoded = message.payload
    ? findPlainText(message.payload)
    : null;

  if (!encoded) return message.snippet ?? "";

  return Buffer.from(encoded, "base64url").toString("utf8");
}

export function getGmailMessageIds(
  connectionId: string,
  query: string,
  pageToken?: string,
) {
  const params = new URLSearchParams({
    q: query,
    maxResults: "100",
  });

  if (pageToken) params.set("pageToken", pageToken);

  return gmailGet<{
    messages?: Array<{ id: string; threadId: string }>;
    nextPageToken?: string;
  }>(
    connectionId,
    "messages",
    params,
  );
}
