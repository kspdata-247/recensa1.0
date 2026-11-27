import "server-only";

import {
  getGmailProfile,
  getGmailMessageIds,
  getGmailMessage,
} from "./read-google";
import { deliveryMessageId } from "./gmail-transport";

type VerificationInput = {
  deliveryId: string;
  connectionId: string;
  senderEmail: string;
  recipientEmail: string;
  requestedAt: string;
  subject: string;
  body: string;
};

type VerificationResult =
  | {
      status: "verified";
      messageId: string;
      threadId: string;
      sentAt: string;
    }
  | {
      status: "unverified";
      reason: string;
    };

export async function verifyGoogleDelivery(
  input: VerificationInput,
): Promise<VerificationResult> {
  const unverified = (reason: string): VerificationResult => ({
    status: "unverified",
    reason,
  });

  const normalize = (value: string) =>
    value.trim().toLowerCase();

  const normalizeAddress = (value: string) => {
    const trimmed = value.trim();
    const match = /^<([^<>]+)>$/.exec(trimmed);
    return normalize(match ? match[1] : trimmed);
  };

  const normalizeBody = (value: string) =>
    value.replace(/\r\n|\r|\n/g, "\n");

  try {
    const expectedId = deliveryMessageId(input.deliveryId);
    const requestedAt = Date.parse(input.requestedAt);

    if (!Number.isFinite(requestedAt)) {
      return unverified("invalid_requested_at");
    }

    if (Date.now() - requestedAt < 10 * 60 * 1000) {
      return unverified("delivery_too_recent");
    }

    const profile = await getGmailProfile(input.connectionId);

    if (normalize(profile.emailAddress) !== normalize(input.senderEmail)) {
      return unverified("mailbox_mismatch");
    }

    const matches = await getGmailMessageIds(
      input.connectionId,
      `in:sent rfc822msgid:${expectedId.slice(1, -1)}`,
    );

    if (matches.nextPageToken || (matches.messages?.length ?? 0) > 1) {
      return unverified("ambiguous_matches");
    }

    if (matches.messages?.length !== 1) {
      return unverified("message_not_found");
    }

    const match = matches.messages[0];

    const message = await getGmailMessage(
      input.connectionId,
      match.id,
    );

    if (
      message.id !== match.id ||
      !message.threadId ||
      message.threadId !== match.threadId ||
      !message.labelIds?.includes("SENT") ||
      message.labelIds.includes("DRAFT")
    ) {
      return unverified("invalid_sent_message");
    }

    const uniqueHeader = (name: string): string | null => {
      const headers = (message.payload?.headers ?? []).filter(
        header => normalize(header.name) === normalize(name),
      );

      return headers.length === 1 ? headers[0].value : null;
    };

    if (uniqueHeader("Message-ID")?.trim() !== expectedId) {
      return unverified("message_id_mismatch");
    }

    if (normalizeAddress(uniqueHeader("From") ?? "") !== normalizeAddress(input.senderEmail)) {
      return unverified("sender_mismatch");
    }

    if (normalizeAddress(uniqueHeader("To") ?? "") !== normalizeAddress(input.recipientEmail)) {
      return unverified("recipient_mismatch");
    }

    const subject = uniqueHeader("Subject");
    const encodedSubject =
      `=?UTF-8?B?${Buffer.from(input.subject, "utf8").toString("base64")}?=`;

    if (subject !== input.subject && subject !== encodedSubject) {
      return unverified("subject_mismatch");
    }

    const encodedBody = message.payload?.body?.data;

    if (
      message.payload?.mimeType !== "text/plain" ||
      message.payload.parts?.length ||
      typeof encodedBody !== "string"
    ) {
      return unverified("unsupported_message_body");
    }

    const decodedBody = Buffer.from(
      encodedBody,
      "base64url",
    ).toString("utf8");

    if (normalizeBody(decodedBody) !== normalizeBody(input.body)) {
      return unverified("body_mismatch");
    }

    const sentAt = Number(message.internalDate);

    if (
      !message.internalDate ||
      !Number.isSafeInteger(sentAt) ||
      sentAt < requestedAt ||
      sentAt > Date.now()
    ) {
      return unverified("invalid_message_timestamp");
    }

    return {
      status: "verified",
      messageId: message.id,
      threadId: message.threadId,
      sentAt: new Date(sentAt).toISOString(),
    };
  } catch {
    return unverified("verification_failed");
  }
}
