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
    require: (name) => {
      if (!(name in dependencies)) {
        throw new Error(`Unexpected dependency: ${name}`);
      }
      return dependencies[name];
    },
  });

  return exports;
}

const coordinator = loadModule("automatic-delivery-coordinator");

const { runAutomaticCollectionDelivery: run } = loadModule(
  "automatic-delivery-worker-core",
  { "./automatic-delivery-coordinator": coordinator },
);

function fixture(options = {}) {
  const calls = [];
  const completions = [];

  const admin = {
    async rpc(name, args) {
      calls.push(name);

      switch (name) {
        case "preview_automatic_delivery_preflight":
          return {
            data: [{ eligible: options.eligible !== false }],
            error: null,
          };

        case "recover_stale_automatic_collection_draft":
          return {
            data: options.staleDraft === true,
            error: options.recoveryError ? {} : null,
          };

        case "prepare_automatic_collection_message":
          return { data: "draft-1", error: null };

        case "claim_automatic_collection_message_delivery":
          return options.claimError
            ? { data: null, error: {} }
            : { data: "delivery-1", error: null };

        case "validate_claimed_automatic_delivery":
          return {
            data: options.valid !== false,
            error: null,
          };

        case "complete_collection_message_delivery":
          completions.push(args);

          return {
            error:
              options.completionError &&
              completions.length === 1
                ? {}
                : null,
          };

        default:
          throw new Error(`Unexpected RPC: ${name}`);
      }
    },

    from(table) {
      calls.push(`table:${table}`);

      const query = {
        select() { return this; },
        eq() { return this; },

        async single() {
          if (table === "collection_message_deliveries") {
            return {
              data: {
                sender_email: "sender@example.com",
                recipient_email: "customer@example.com",
                organization_id: "org-1",
              },
              error: null,
            };
          }

          if (table === "collection_message_drafts") {
            return {
              data: {
                subject: "Invoice reminder",
                body: "Test message",
              },
              error: null,
            };
          }

          throw new Error(`Unexpected table: ${table}`);
        },

        then(resolve, reject) {
          if (table !== "collection_message_drafts") {
            return Promise.reject(
              new Error(`Unexpected query: ${table}`)
            ).then(resolve, reject);
          }

          return Promise.resolve({
            data: options.existingDrafts ?? [],
            error: null,
          }).then(resolve, reject);
        },
      };

      return query;
    },
  };

  const dependencies = {
    enabled: options.enabled !== false,

    mailAdmin() {
      calls.push("admin");
      return admin;
    },

    async getGoogleAccessToken() {
      calls.push("token");

      if (options.tokenError) {
        throw new Error("TOKEN_FAILED");
      }

      return "mock-token";
    },

    async sendGoogleMessage(message) {
      calls.push("gmail-send");

      assert.equal(message.accessToken, "mock-token");
      assert.equal(message.to, "customer@example.com");
      assert.equal(message.from, "sender@example.com");
      assert.equal(message.subject, "Invoice reminder");
      assert.equal(message.body, "Test message");

      if (options.gmailError) {
        throw new Error("GMAIL_OUTCOME_UNKNOWN");
      }

      return {
        messageId: "gmail-1",
        threadId: "thread-1",
      };
    },
  };

  return {
    calls,
    completions,
    execute: () => run("case-1", "mailbox-1", dependencies),
    sends: () => calls.filter(c => c === "gmail-send").length,
  };
}

test("disabled worker performs no external operations", async () => {
  const f = fixture({ enabled: false });
  assert.equal((await f.execute()).status, "disabled");
  assert.equal(f.calls.length, 0);
});

test("eligible delivery sends exactly once after validation", async () => {
  const f = fixture();

  assert.equal((await f.execute()).status, "sent");
  assert.equal(f.sends(), 1);
  assert.equal(f.completions.length, 1);
  assert.equal(f.completions[0].target_status, "sent");
  assert.equal(f.completions[0].target_gmail_message_id, "gmail-1");

  assert.ok(
    f.calls.indexOf("validate_claimed_automatic_delivery") <
    f.calls.indexOf("gmail-send")
  );

  assert.ok(
    f.calls.indexOf("token") <
    f.calls.indexOf("claim_automatic_collection_message_delivery")
  );
});

test("ineligible invoice never obtains credentials or sends", async () => {
  const f = fixture({ eligible: false });
  assert.equal((await f.execute()).status, "blocked");
  assert.equal(f.sends(), 0);
  assert.ok(!f.calls.includes("token"));
});

test("valid unclaimed draft is reused", async () => {
  const f = fixture({
    existingDrafts: [{
      id: "draft-1",
      collection_message_deliveries: [],
    }],
  });

  assert.equal((await f.execute()).status, "sent");
  assert.equal(f.sends(), 1);
  assert.ok(!f.calls.includes("prepare_automatic_collection_message"));
});

test("stale draft recovery precedes new preparation", async () => {
  const f = fixture({ staleDraft: true });

  assert.equal((await f.execute()).status, "sent");
  assert.equal(f.sends(), 1);

  assert.ok(
    f.calls.indexOf("recover_stale_automatic_collection_draft") <
    f.calls.indexOf("prepare_automatic_collection_message")
  );
});

test("multiple unclaimed drafts block delivery", async () => {
  const f = fixture({
    existingDrafts: [
      { id: "draft-1", collection_message_deliveries: [] },
      { id: "draft-2", collection_message_deliveries: [] },
    ],
  });

  assert.equal((await f.execute()).status, "blocked");
  assert.equal(f.sends(), 0);
  assert.ok(!f.calls.includes("claim_automatic_collection_message_delivery"));
});

test("recovery failure blocks delivery", async () => {
  const f = fixture({ recoveryError: true });
  assert.equal((await f.execute()).status, "blocked");
  assert.equal(f.sends(), 0);
});

test("rejected claim prevents Gmail submission", async () => {
  const f = fixture({ claimError: true });
  assert.equal((await f.execute()).status, "blocked");
  assert.equal(f.sends(), 0);
  assert.equal(f.completions.length, 0);
});

test("credential failure prevents delivery claim", async () => {
  const f = fixture({ tokenError: true });

  await assert.rejects(f.execute(), /TOKEN_FAILED/);

  assert.equal(f.sends(), 0);
  assert.ok(!f.calls.includes("claim_automatic_collection_message_delivery"));
});

test("final validation failure prevents Gmail submission", async () => {
  const f = fixture({ valid: false });

  assert.equal((await f.execute()).status, "failed");
  assert.equal(f.sends(), 0);
  assert.equal(f.completions[0].target_status, "failed");
});

test("uncertain Gmail outcome never triggers another send", async () => {
  const f = fixture({ gmailError: true });

  assert.equal((await f.execute()).status, "unknown");
  assert.equal(f.sends(), 1);
  assert.equal(f.completions[0].target_status, "unknown");
});

test("completion failure retries database recording only", async () => {
  const f = fixture({ completionError: true });

  assert.equal((await f.execute()).status, "sent");
  assert.equal(f.sends(), 1);
  assert.equal(f.completions.length, 2);
});
