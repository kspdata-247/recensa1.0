import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { sendGoogleMessage, deliveryMessageId } from "../src/lib/company-email/gmail-transport.ts";

const params = {
  deliveryId: "12345678-1234-4234-8234-123456789abc",
  accessToken: "test-token",
  from: "billing@example.com",
  to: "customer@example.com",
  subject: "Invoice reminder",
  body: "Please review your outstanding invoice.",
};

async function withMockedFetch(implementation, check) {
  const fetchMock = mock.method(globalThis, "fetch", implementation);
  try {
    await check(fetchMock);
  } finally {
    fetchMock.mock.restore();
  }
}

test("successful Gmail response returns message identifiers", async () => {
  await withMockedFetch(
    async () => new Response(JSON.stringify({
      id: "gmail-message-123",
      threadId: "gmail-thread-456",
    }), { status: 200 }),
    async (fetchMock) => {
      const result = await sendGoogleMessage(params);
      assert.deepEqual(result, {
        messageId: "gmail-message-123",
        threadId: "gmail-thread-456",
      });
      assert.equal(fetchMock.mock.callCount(), 1);
      assert.equal(fetchMock.mock.calls[0].arguments[0],
        "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    },
  );
});

for (const [name, implementation] of [
  ["network failure", async () => { throw new Error("ECONNRESET"); }],
  ["HTTP 500", async () => new Response("Server error", { status: 500 })],
  ["HTTP 401", async () => new Response("Unauthorized", { status: 401 })],
  ["malformed JSON", async () => new Response("{invalid", { status: 200 })],
  ["missing message ID", async () => new Response("{}", { status: 200 })],
  ["empty message ID", async () => new Response('{"id":""}', { status: 200 })],
  ["null JSON response", async () => new Response("null", { status: 200 })],
]) {
  test(`${name} produces uncertain outcome without retry`, async () => {
    await withMockedFetch(implementation, async (fetchMock) => {
      await assert.rejects(
        sendGoogleMessage(params),
        { message: "GMAIL_OUTCOME_UNKNOWN" },
      );
      assert.equal(fetchMock.mock.callCount(), 1);
    });
  });
}

test("delivery Message-ID is deterministic", () => {
  const expected = "<12345678-1234-4234-8234-123456789abc@recensa.io>";

  assert.equal(deliveryMessageId(params.deliveryId), expected);
  assert.equal(deliveryMessageId(params.deliveryId), expected);
  assert.equal(
    deliveryMessageId(params.deliveryId.toUpperCase()),
    expected
  );
});

test("different deliveries have different Message-IDs", () => {
  assert.notEqual(
    deliveryMessageId(params.deliveryId),
    deliveryMessageId("87654321-1234-4234-8234-123456789abc")
  );
});

test("encoded Gmail message contains exactly one delivery Message-ID", async () => {
  await withMockedFetch(
    async () => new Response(JSON.stringify({
      id: "gmail-message-123",
      threadId: "gmail-thread-456",
    }), { status: 200 }),
    async (fetchMock) => {
      await sendGoogleMessage(params);

      const request = fetchMock.mock.calls[0].arguments[1];
      const payload = JSON.parse(request.body);
      const decoded = Buffer.from(payload.raw, "base64url").toString("utf8");
      const headers = decoded.split("\r\n\r\n")[0];

      assert.equal(
        headers.split("\r\n").filter(
          line => line.startsWith("Message-ID:")
        ).length,
        1
      );

      assert.ok(headers.includes(
        `Message-ID: ${deliveryMessageId(params.deliveryId)}`
      ));

      assert.equal(fetchMock.mock.callCount(), 1);
    }
  );
});

test("invalid delivery identifiers never reach Gmail", async () => {
  await withMockedFetch(
    async () => { throw new Error("Unexpected Gmail request"); },
    async (fetchMock) => {
      for (const deliveryId of [
        undefined,
        "",
        "invalid",
        "invalid\r\nBcc: other@example.com",
      ]) {
        await assert.rejects(
          sendGoogleMessage({ ...params, deliveryId }),
          { message: "Invalid delivery identifier." }
        );
      }

      assert.equal(fetchMock.mock.callCount(), 0);
    }
  );
});
