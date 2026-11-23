import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { sendGoogleMessage } from "../src/lib/company-email/gmail-transport.ts";

const params = {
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
