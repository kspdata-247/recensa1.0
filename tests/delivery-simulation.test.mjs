import { test } from "node:test";
import assert from "node:assert/strict";
import { simulateDelivery } from "./delivery-simulation.mjs";

const eligible = {
  automationEnabled: true, overdue: true, invoiceOpen: true, outstandingAmount: 100,
  caseStatus: "follow_up_due", validRecipient: true, scheduleDue: true,
  openDispute: false, pendingCommitment: false, unansweredReply: false,
  uncertainDelivery: false, duplicateDelivery: false,
  accountingFresh: true, repliesFresh: true, frequency: "recommended",
  daysSinceLastContact: 8, messageApproved: true,
};
test("fully eligible hypothetical delivery is permitted by simulation", () => {
  assert.deepEqual(simulateDelivery(eligible).reasons, []);
});
for (const [name, changes, expected] of [
  ["automation off", {automationEnabled:false}, "automation_disabled"],
  ["paid invoice", {outstandingAmount:0}, "invoice_not_collectible"],
  ["closed invoice", {invoiceOpen:false}, "invoice_not_collectible"],
  ["not overdue", {overdue:false}, "invoice_not_collectible"],
  ["resolved case", {caseStatus:"resolved"}, "case_not_eligible"],
  ["bad recipient", {validRecipient:false}, "invalid_recipient"],
  ["scheduled later", {scheduleDue:false}, "not_due"],
  ["dispute", {openDispute:true}, "dispute"],
  ["payment promise", {pendingCommitment:true}, "payment_commitment"],
  ["customer reply", {unansweredReply:true}, "customer_reply"],
  ["unknown send", {uncertainDelivery:true}, "uncertain_delivery"],
  ["duplicate send", {duplicateDelivery:true}, "duplicate_delivery"],
  ["stale accounting", {accountingFresh:false}, "stale_accounting"],
  ["stale Gmail", {repliesFresh:false}, "stale_replies"],
  ["recent reminder", {daysSinceLastContact:2}, "contact_too_recent"],
  ["unapproved draft", {messageApproved:false}, "message_not_approved"],
]) {
  test(name+" blocks simulated delivery", () => {
    const result=simulateDelivery({...eligible,...changes});
    assert.equal(result.allowed,false);
    assert.ok(result.reasons.includes(expected));
  });
}
for (const [frequency,minimum] of [["gentle",14],["recommended",7],["persistent",3]]) {
  test(frequency+" cadence boundary", () => {
    assert.equal(simulateDelivery({...eligible,frequency,daysSinceLastContact:minimum-0.01}).allowed,false);
    assert.equal(simulateDelivery({...eligible,frequency,daysSinceLastContact:minimum}).allowed,true);
  });
}
test("multiple blockers are all reported", () => {
  assert.deepEqual(simulateDelivery({...eligible,automationEnabled:false,openDispute:true}).reasons,["automation_disabled","dispute"]);
});

const automaticEligible = {
  ...eligible,
  deliveryMode: "automatic",
  messageApproved: false,
  automaticDraftPrepared: true,
  automaticDraftUnchanged: true,
  exactlyOneEligibleMailbox: true,
  pendingCustomerReply: false,
  previousFailedAutomaticDelivery: false,
};

test("automatic delivery does not require manual approval", () => {
  const result = simulateDelivery(automaticEligible);
  assert.equal(result.allowed, true);
  assert.deepEqual(result.reasons, []);
});

for (const [name, changes, expected] of [
  ["missing automatic draft", { automaticDraftPrepared: false }, "automatic_draft_missing"],
  ["changed automatic draft", { automaticDraftUnchanged: false }, "automatic_draft_changed"],
  ["missing or ambiguous mailbox", { exactlyOneEligibleMailbox: false }, "mailbox_selection_ambiguous"],
  ["pending customer reply", { pendingCustomerReply: true }, "pending_customer_reply"],
  ["previous failed automatic delivery", { previousFailedAutomaticDelivery: true }, "previous_failed_automatic_delivery"],
]) {
  test(name + " blocks automatic delivery", () => {
    const result = simulateDelivery({ ...automaticEligible, ...changes });
    assert.equal(result.allowed, false);
    assert.ok(result.reasons.includes(expected));
  });
}

test("manual delivery still requires approval", () => {
  const result = simulateDelivery({
    ...eligible,
    deliveryMode: "manual",
    messageApproved: false,
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.includes("message_not_approved"));
});

test("unknown delivery mode is rejected", () => {
  const result = simulateDelivery({
    ...automaticEligible,
    deliveryMode: "unknown",
  });
  assert.equal(result.allowed, false);
  assert.ok(result.reasons.includes("invalid_delivery_mode"));
});
