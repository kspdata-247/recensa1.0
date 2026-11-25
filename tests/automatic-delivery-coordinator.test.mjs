import { test } from "node:test";
import assert from "node:assert/strict";
import { executeAutomaticDelivery } from "../src/lib/company-email/automatic-delivery-coordinator.ts";

const accepted = {
  messageId: "gmail-message-123",
  threadId: "gmail-thread-456",
};

test("successful delivery records Gmail identifiers", async () => {
  let sends = 0;
  const completions = [];

  const result = await executeAutomaticDelivery({
    send: async () => {
      sends++;
      return accepted;
    },
    complete: async (completion) => {
      completions.push(completion);
    },
  });

  assert.equal(result, "sent");
  assert.equal(sends, 1);
  assert.deepEqual(completions, [{
    status: "sent",
    messageId: accepted.messageId,
    threadId: accepted.threadId,
    errorCode: null,
  }]);
});

test("uncertain Gmail outcome never triggers another send", async () => {
  let sends = 0;
  const completions = [];

  const result = await executeAutomaticDelivery({
    send: async () => {
      sends++;
      throw new Error("GMAIL_OUTCOME_UNKNOWN");
    },
    complete: async (completion) => {
      completions.push(completion);
    },
  });

  assert.equal(result, "unknown");
  assert.equal(sends, 1);
  assert.deepEqual(completions, [{
    status: "unknown",
    messageId: null,
    threadId: null,
    errorCode: "outcome_unknown",
  }]);
});

test("database recording failure retries recording only", async () => {
  let sends = 0;
  let completions = 0;

  const result = await executeAutomaticDelivery({
    send: async () => {
      sends++;
      return accepted;
    },
    complete: async () => {
      completions++;
      if (completions === 1) {
        throw new Error("DATABASE_UNAVAILABLE");
      }
    },
  });

  assert.equal(result, "sent");
  assert.equal(sends, 1);
  assert.equal(completions, 2);
});

test("persistent database failure never resends Gmail", async () => {
  let sends = 0;
  let completions = 0;

  const result = await executeAutomaticDelivery({
    send: async () => {
      sends++;
      return accepted;
    },
    complete: async () => {
      completions++;
      throw new Error("DATABASE_UNAVAILABLE");
    },
  });

  assert.equal(result, "unknown");
  assert.equal(sends, 1);
  assert.equal(completions, 2);
});

test("failed unknown-status recording still never resends Gmail", async () => {
  let sends = 0;
  let completions = 0;

  const result = await executeAutomaticDelivery({
    send: async () => {
      sends++;
      throw new Error("NETWORK_TIMEOUT");
    },
    complete: async () => {
      completions++;
      throw new Error("DATABASE_UNAVAILABLE");
    },
  });

  assert.equal(result, "unknown");
  assert.equal(sends, 1);
  assert.equal(completions, 1);
});

test("preparation failure records failed without contacting Gmail", async () => {
  let sends = 0;
  const completions = [];

  const result = await executeAutomaticDelivery({
    prepare: async () => {
      throw new Error("INVOICE_ALREADY_PAID");
    },
    send: async () => {
      sends++;
      return accepted;
    },
    complete: async (completion) => {
      completions.push(completion);
    },
  });

  assert.equal(result, "failed");
  assert.equal(sends, 0);
  assert.deepEqual(completions, [{
    status: "failed",
    messageId: null,
    threadId: null,
    errorCode: "preparation_failed",
  }]);
});

test("failed preparation and database outage never contact Gmail", async () => {
  let sends = 0;
  let completions = 0;

  const result = await executeAutomaticDelivery({
    prepare: async () => {
      throw new Error("STALE_INVOICE");
    },
    send: async () => {
      sends++;
      return accepted;
    },
    complete: async () => {
      completions++;
      throw new Error("DATABASE_UNAVAILABLE");
    },
  });

  assert.equal(result, "failed");
  assert.equal(sends, 0);
  assert.equal(completions, 1);
});
