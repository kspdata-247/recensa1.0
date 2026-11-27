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

export function deliveryMessageId(deliveryId: string) {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deliveryId)) {
    throw new Error("Invalid delivery identifier.");
  }

  return `<${deliveryId.toLowerCase()}@recensa.io>`;
}

function createRawMessage(
  from: string,
  to: string,
  subject: string,
  body: string,
  deliveryId: string,
) {
  const normalizedBody = body.replace(/\r\n|\r|\n/g, "\r\n");

  const message = [
    `From: <${encodeAddress(from)}>`,
    `To: <${encodeAddress(to)}>`,
    `Subject: ${encodeHeader(subject)}`,
    `Message-ID: ${deliveryMessageId(deliveryId)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    Buffer.from(normalizedBody, "utf8").toString("base64"),
  ].join("\r\n");

  return Buffer.from(message, "utf8").toString("base64url");
}

export async function sendGoogleMessage(params: {
  accessToken: string;
  from: string;
  to: string;
  subject: string;
  body: string;
  deliveryId: string;
}) {
  const raw = createRawMessage(
    params.from,
    params.to,
    params.subject,
    params.body,
    params.deliveryId,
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

  let result: {
    id?: string;
    threadId?: string;
  };

  try {
    result = (await response.json()) as typeof result;
  } catch {
    // Gmail may have accepted the message even if its response is unreadable.
    throw new Error("GMAIL_OUTCOME_UNKNOWN");
  }

  if (!result || typeof result.id !== "string" || !result.id) {
    throw new Error("GMAIL_OUTCOME_UNKNOWN");
  }

  return {
    messageId: result.id,
    threadId: result.threadId ?? null,
  };
}
