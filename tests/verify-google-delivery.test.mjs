import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";

function loadModule(name, dependencies = {}) {
  const source = fs.readFileSync(
    `src/lib/company-email/${name}.ts`, "utf8"
  );

  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;

  const exports = {};

  vm.runInNewContext(compiled, {
    exports,
    Buffer,
    require: (name) => {
      if (!(name in dependencies)) {
        throw new Error(`Unexpected dependency: ${name}`);
      }
      return dependencies[name];
    },
  });

  return exports;
}


const deliveryId = "12345678-1234-4234-8234-123456789abc";
const messageId = `<${deliveryId}@recensa.io>`;

function fixture(options = {}) {
  const calls = [];
  const input = {
    deliveryId,
    connectionId: "connection-1",
    senderEmail: "billing@example.com",
    recipientEmail: "customer@example.com",
    subject: "Invoice reminder",
    body: "Please review your outstanding invoice.",

    requestedAt: new Date(Date.now() - 3600000).toISOString(),
    ...options.input,
  };

  const message = {
    id: "gmail-1",
    threadId: "thread-1",
    labelIds: ["SENT"],
    internalDate: String(Date.now() - 1800000),
    payload: {
      mimeType: "text/plain",
      body: {
        data: Buffer.from(input.body, "utf8").toString("base64url"),
      },
      headers: [
        { name: "Subject", value: input.subject },
        { name: "Message-ID", value: messageId },
        { name: "From", value: input.senderEmail },
        { name: "To", value: input.recipientEmail },
      ],
    },
    ...options.message,
  };

  const transport = loadModule("gmail-transport");

  const { verifyGoogleDelivery } = loadModule(
    "verify-google-delivery",
    {
      "server-only": {},
      "./gmail-transport": transport,
      "./read-google": {
        async getGmailProfile(connectionId) {
          calls.push("profile");
          assert.equal(connectionId, input.connectionId);
          if (options.apiError) throw new Error("API unavailable");
          return {
            emailAddress: options.mailbox ?? input.senderEmail,
          };
        },

        async getGmailMessageIds(connectionId, query) {
          calls.push("search");
          assert.equal(connectionId, input.connectionId);
          assert.equal(
            query,
            `in:sent rfc822msgid:${deliveryId}@recensa.io`
          );
          return options.matches ?? {
            messages: [{ id: "gmail-1", threadId: "thread-1" }],
          };
        },

        async getGmailMessage(connectionId, id) {
          calls.push("message");
          assert.equal(connectionId, input.connectionId);
          assert.equal(id, "gmail-1");
          return message;
        },
      },
    },
  );

  return {
    calls,
    run: () => verifyGoogleDelivery(input),
  };
}

test("exact sent message is verified", async () => {
  const f = fixture();
  const result = await f.run();

  assert.equal(result.status, "verified");
  assert.equal(result.messageId, "gmail-1");
  assert.equal(result.threadId, "thread-1");
  assert.ok(Number.isFinite(Date.parse(result.sentAt)));
  assert.deepEqual(f.calls, ["profile", "search", "message"]);
});

for (const [name, options, reason] of [
  ["missing message", {
    matches: { messages: [] },
  }, "message_not_found"],

  ["multiple matches", {
    matches: { messages: [
      { id: "gmail-1" }, { id: "gmail-2" },
    ] },
  }, "ambiguous_matches"],

  ["paginated matches", {
    matches: {
      messages: [{ id: "gmail-1" }],
      nextPageToken: "next",
    },
  }, "ambiguous_matches"],

  ["wrong mailbox", {
    mailbox: "other@example.com",
  }, "mailbox_mismatch"],

  ["missing sent label", {
    message: { labelIds: ["INBOX"] },
  }, "invalid_sent_message"],

  ["draft message", {
    message: { labelIds: ["SENT", "DRAFT"] },
  }, "invalid_sent_message"],

  ["wrong Gmail identifier", {
    message: { id: "gmail-other" },
  }, "invalid_sent_message"],

  ["wrong thread", {
    message: { threadId: "thread-other" },
  }, "invalid_sent_message"],

  ["missing Message-ID header", {
    message: { payload: { headers: [] } },
  }, "message_id_mismatch"],

  ["wrong sender", {
    message: { payload: { headers: [
      { name: "Message-ID", value: messageId },
      { name: "From", value: "other@example.com" },
      { name: "To", value: "customer@example.com" },
    ] } },
  }, "sender_mismatch"],

  ["wrong recipient", {
    message: { payload: { headers: [
      { name: "Message-ID", value: messageId },
      { name: "From", value: "billing@example.com" },
      { name: "To", value: "other@example.com" },
    ] } },
  }, "recipient_mismatch"],

  ["duplicate Message-ID headers", {
    message: { payload: { headers: [
      { name: "Message-ID", value: messageId },
      { name: "message-id", value: messageId },
    ] } },
  }, "message_id_mismatch"],

  ["invalid timestamp", {
    message: { internalDate: "invalid" },
  }, "invalid_message_timestamp"],

  ["message predates delivery", {
    message: { internalDate: "1000" },
  }, "invalid_message_timestamp"],

  ["future message timestamp", {
    message: { internalDate: String(Date.now() + 3600000) },
  }, "invalid_message_timestamp"],

  ["recent delivery", {
    input: { requestedAt: new Date().toISOString() },
  }, "delivery_too_recent"],

  ["invalid request timestamp", {
    input: { requestedAt: "invalid" },
  }, "invalid_requested_at"],

  ["Gmail API failure", {
    apiError: true,
  }, "verification_failed"],
]) {
  test(`${name} leaves delivery unverified`, async () => {
    const f = fixture(options);
    const result = await f.run();

    assert.equal(result.status, "unverified");
    assert.equal(result.reason, reason);
  });
}

test("recent delivery does not access Gmail", async () => {
  const f = fixture({
    input: { requestedAt: new Date().toISOString() },
  });

  await f.run();
  assert.equal(f.calls.length, 0);
});

function contentFixture({
  from = "<billing@example.com>",
  to = "<customer@example.com>",
  subject = "Invoice reminder",
  body = "Please review your outstanding invoice.",
  mimeType = "text/plain",
} = {}) {
  return fixture({
    message: {
      payload: {
        mimeType,
        headers: [
          { name: "Message-ID", value: messageId },
          { name: "From", value: from },
          { name: "To", value: to },
          { name: "Subject", value: subject },
        ],
        body: {
          data: Buffer.from(body, "utf8").toString("base64url"),
        },
      },
    },
  });
}

test("angle-bracket addresses are verified", async () => {
  const result = await contentFixture().run();
  assert.equal(result.status, "verified");
});

test("encoded subject is verified", async () => {
  const encoded = Buffer.from("Invoice reminder").toString("base64");
  const result = await contentFixture({
    subject: `=?UTF-8?B?${encoded}?=`,
  }).run();

  assert.equal(result.status, "verified");
});

for (const [name, options, reason] of [
  ["changed subject", {
    subject: "Different invoice",
  }, "subject_mismatch"],

  ["changed body", {
    body: "Different payment instructions.",
  }, "body_mismatch"],

  ["unsupported HTML body", {
    mimeType: "text/html",
  }, "unsupported_message_body"],

  ["multiple recipients", {
    to: "customer@example.com, other@example.com",
  }, "recipient_mismatch"],
]) {
  test(`${name} prevents verification`, async () => {
    const result = await contentFixture(options).run();
    assert.equal(result.status, "unverified");
    assert.equal(result.reason, reason);
  });
}
