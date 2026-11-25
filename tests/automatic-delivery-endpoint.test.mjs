import test from "node:test";
import assert from "node:assert/strict";
import ts from "typescript";
import fs from "node:fs";
import vm from "node:vm";
import { timingSafeEqual } from "node:crypto";

const source = fs.readFileSync(
  "src/app/api/internal/automation/send-collections/route.ts",
  "utf8"
);

const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
}).outputText;

function fixture(options = {}) {
  const calls = [];
  const exports = {};

  const admin = {
    async rpc(name, args) {
      calls.push(name);

      if (name === "refresh_collection_automation_queue") {
        return { error: options.refreshError ? {} : null };
      }

      if (name === "preview_automatic_delivery_preflight") {
        return {
          data: [{
            eligible:
              options.eligible !== false &&
              !(options.blockedCases ?? []).includes(args.target_case_id),
            reasons: ["test_blocker"],
          }],
          error: null,
        };
      }

      throw new Error(`Unexpected RPC: ${name}`);
    },

    from(table) {
      calls.push(`table:${table}`);

      return {
        select() { return this; },
        update(values) {
          calls.push("queue-inspection");
          assert.ok(values.last_inspected_at);
          this.isInspection = true;
          return this;
        },
        eq() { return this; },
        order() { return this; },
        limit() { return this; },

        async maybeSingle() {
          return {
            data: options.noCandidate ? null : {
              case_id: "case-1",
              organization_id: "org-1",
            },
            error: null,
          };
        },

        then(resolve, reject) {
          if (this.isInspection) {
            return Promise.resolve({
              error: options.inspectionError ? {} : null,
            }).then(resolve, reject);
          }

          let data;

          if (table === "collection_automation_queue") {
            data = options.noCandidate ? [] : (
              options.candidates ?? [{
                case_id: "case-1",
                organization_id: "org-1",
              }]
            );
          } else if (table === "company_email_connections") {
            data = options.mailboxes ?? [{ id: "mailbox-1" }];
          } else if (table === "collection_message_drafts") {
            data = [];
          } else {
            throw new Error(`Unexpected table: ${table}`);
          }

          return Promise.resolve({
            data,
            error: null,
          }).then(resolve, reject);
        },
      };
    },
  };

  const dependencies = {
    "node:crypto": { timingSafeEqual },

    "next/server": {
      NextResponse: {
        json(body, init = {}) {
          return { body, status: init.status ?? 200 };
        },
      },
    },

    "@supabase/supabase-js": {
      createClient() {
        calls.push("create-client");
        return admin;
      },
    },

    "@/lib/company-email/automatic-delivery-worker": {
      async runAutomaticCollectionDelivery(caseId, connectionId) {
        calls.push("worker");
        assert.equal(caseId, options.expectedCase ?? "case-1");
        assert.equal(connectionId, "mailbox-1");

        if (options.workerError) {
          throw new Error("MOCK_WORKER_ERROR");
        }

        return { status: "sent" };
      },
    },
  };

  let clockReads = 0;

  class TestDate extends Date {
    static now() {
      clockReads += 1;
      return options.expireAtClockRead &&
        clockReads >= options.expireAtClockRead
        ? 11000
        : 0;
    }
  }

  vm.runInNewContext(compiled, {
    Date: TestDate,
    exports,
    Buffer,
    process: {
      env: {
        CRON_SECRET: "test-secret",
        NEXT_PUBLIC_SUPABASE_URL: "https://example.com",
        SUPABASE_SERVICE_ROLE_KEY: "mock-key",
        VERCEL_ENV: options.environment ?? "preview",
        AUTOMATIC_COLLECTION_SENDING_ENABLED: options.enabled,
      },
    },
    require(name) {
      if (!(name in dependencies)) {
        throw new Error(`Unexpected dependency: ${name}`);
      }
      return dependencies[name];
    },
  });

  return {
    calls,
    workerCalls: () => calls.filter(c => c === "worker").length,

    execute: () => exports.POST({
      headers: {
        get() {
          return options.authorization === undefined
            ? "Bearer test-secret"
            : options.authorization;
        },
      },
      nextUrl: {
        searchParams: new URLSearchParams(
          options.diagnostic ? "diagnostic=draft_relationship" : ""
        ),
      },
    }),
  };
}

test("missing authorization blocks all operations", async () => {
  const f = fixture({ authorization: null });
  assert.equal((await f.execute()).status, 401);
  assert.equal(f.calls.length, 0);
});

test("incorrect authorization blocks all operations", async () => {
  const f = fixture({ authorization: "Bearer wrong-secret" });
  assert.equal((await f.execute()).status, 401);
  assert.equal(f.calls.length, 0);
});

test("preview cannot send even with activation flag enabled", async () => {
  const f = fixture({ environment: "preview", enabled: "true" });
  const r = await f.execute();
  assert.equal(r.body.status, "dry_run");
  assert.equal(r.body.sending_enabled, false);
  assert.equal(f.workerCalls(), 0);
});

test("production defaults to dry run", async () => {
  const f = fixture({ environment: "production" });
  assert.equal((await f.execute()).body.sending_enabled, false);
  assert.equal(f.workerCalls(), 0);
});

test("explicit false activation flag blocks execution", async () => {
  const f = fixture({ environment: "production", enabled: "false" });
  assert.equal((await f.execute()).body.sending_enabled, false);
  assert.equal(f.workerCalls(), 0);
});

test("non-exact activation flag blocks execution", async () => {
  const f = fixture({ environment: "production", enabled: "TRUE" });
  assert.equal((await f.execute()).body.sending_enabled, false);
  assert.equal(f.workerCalls(), 0);
});

test("diagnostic never refreshes queue or invokes worker", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    diagnostic: true,
  });

  const r = await f.execute();
  assert.equal(r.body.status, "diagnostic_passed");
  assert.equal(f.workerCalls(), 0);
  assert.ok(!f.calls.includes("refresh_collection_automation_queue"));
});

test("queue refresh failure prevents execution", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    refreshError: true,
  });

  assert.equal((await f.execute()).status, 503);
  assert.equal(f.workerCalls(), 0);
});

test("empty queue prevents execution", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    noCandidate: true,
  });

  assert.equal((await f.execute()).body.result, "no_candidates");
  assert.equal(f.workerCalls(), 0);
});

test("ineligible candidate prevents execution", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    eligible: false,
  });

  assert.equal((await f.execute()).body.result, "blocked");
  assert.equal(f.workerCalls(), 0);
});

for (const mailboxes of [[], [{ id: "a" }, { id: "b" }]]) {
  test(`mailbox count ${mailboxes.length} prevents execution`, async () => {
    const f = fixture({
      environment: "production",
      enabled: "true",
      mailboxes,
    });

    assert.equal((await f.execute()).body.result, "blocked");
    assert.equal(f.workerCalls(), 0);
  });
}

test("explicitly enabled production invokes worker exactly once", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
  });

  const r = await f.execute();
  assert.equal(r.body.status, "execution");
  assert.equal(r.body.result, "sent");
  assert.equal(f.workerCalls(), 1);
});

test("worker exception does not trigger another invocation", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    workerError: true,
  });

  assert.equal((await f.execute()).status, 503);
  assert.equal(f.workerCalls(), 1);
});


test("blocked first candidate is skipped", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    candidates: [
      { case_id: "case-1", organization_id: "org-1" },
      { case_id: "case-2", organization_id: "org-2" },
    ],
    blockedCases: ["case-1"],
    expectedCase: "case-2",
  });

  const r = await f.execute();
  assert.equal(r.body.result, "sent");
  assert.equal(f.workerCalls(), 1);
});

test("all blocked candidates prevent execution", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    candidates: [
      { case_id: "case-1", organization_id: "org-1" },
      { case_id: "case-2", organization_id: "org-2" },
    ],
    blockedCases: ["case-1", "case-2"],
  });

  const r = await f.execute();
  assert.equal(r.body.result, "blocked");
  assert.equal(r.body.candidates_inspected, 2);
  assert.equal(f.workerCalls(), 0);
});

test("multiple eligible candidates trigger only one worker", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    candidates: [
      { case_id: "case-1", organization_id: "org-1" },
      { case_id: "case-2", organization_id: "org-2" },
    ],
  });

  assert.equal((await f.execute()).body.result, "sent");
  assert.equal(f.workerCalls(), 1);
});


test("inspection tracking failure prevents delivery", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    inspectionError: true,
  });

  assert.equal((await f.execute()).status, 503);
  assert.equal(f.workerCalls(), 0);
});

test("dry run records candidate inspection without sending", async () => {
  const f = fixture();

  const r = await f.execute();
  assert.equal(r.body.result, "eligible");
  assert.ok(f.calls.includes("queue-inspection"));
  assert.equal(f.workerCalls(), 0);
});

test("blocked candidates are individually marked inspected", async () => {
  const f = fixture({
    candidates: [
      { case_id: "case-1", organization_id: "org-1" },
      { case_id: "case-2", organization_id: "org-2" },
    ],
    blockedCases: ["case-1", "case-2"],
  });

  const r = await f.execute();
  assert.equal(r.body.result, "blocked");
  assert.equal(
    f.calls.filter(c => c === "queue-inspection").length,
    2
  );
  assert.equal(f.workerCalls(), 0);
});


test("expired scan budget prevents candidate processing", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    expireAtClockRead: 2,
  });

  const r = await f.execute();
  assert.equal(r.body.status, "deferred");
  assert.equal(r.body.result, "scan_budget_exhausted");
  assert.equal(r.body.sending_enabled, false);
  assert.ok(!f.calls.includes("queue-inspection"));
  assert.equal(f.workerCalls(), 0);
});

test("expired delivery deadline prevents worker invocation", async () => {
  const f = fixture({
    environment: "production",
    enabled: "true",
    expireAtClockRead: 3,
  });

  const r = await f.execute();
  assert.equal(r.body.status, "deferred");
  assert.equal(r.body.result, "scan_budget_exhausted");
  assert.ok(f.calls.includes("queue-inspection"));
  assert.equal(f.workerCalls(), 0);
});
