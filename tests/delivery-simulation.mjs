// Independent, deterministic safety model for delivery simulations.
// The real sender must enforce equivalent rules in a locked database transaction.
export function simulateDelivery(input) {
  const reasons = [];
  if (!input.automationEnabled) reasons.push("automation_disabled");
  if (!input.overdue || !input.invoiceOpen || !(input.outstandingAmount > 0)) reasons.push("invoice_not_collectible");
  if (!["not_contacted", "follow_up_due", "awaiting_reply"].includes(input.caseStatus)) reasons.push("case_not_eligible");
  if (!input.validRecipient) reasons.push("invalid_recipient");
  if (!input.scheduleDue) reasons.push("not_due");
  if (input.openDispute) reasons.push("dispute");
  if (input.pendingCommitment) reasons.push("payment_commitment");
  if (input.unansweredReply) reasons.push("customer_reply");
  if (input.uncertainDelivery) reasons.push("uncertain_delivery");
  if (input.duplicateDelivery) reasons.push("duplicate_delivery");
  if (!input.accountingFresh) reasons.push("stale_accounting");
  if (!input.repliesFresh) reasons.push("stale_replies");
  const cadenceDays = { gentle: 14, recommended: 7, persistent: 3 }[input.frequency] ?? 7;
  if (input.daysSinceLastContact !== null && (!Number.isFinite(input.daysSinceLastContact) || input.daysSinceLastContact < cadenceDays)) reasons.push("contact_too_recent");
  const deliveryMode = input.deliveryMode ?? "manual";
  if (!["manual", "automatic"].includes(deliveryMode)) {
    reasons.push("invalid_delivery_mode");
  } else if (deliveryMode === "manual") {
    if (!input.messageApproved) reasons.push("message_not_approved");
  } else {
    if (!input.automaticDraftPrepared) reasons.push("automatic_draft_missing");
    if (!input.automaticDraftUnchanged) reasons.push("automatic_draft_changed");
    if (!input.exactlyOneEligibleMailbox) reasons.push("mailbox_selection_ambiguous");
    if (input.pendingCustomerReply) reasons.push("pending_customer_reply");
    if (input.previousFailedAutomaticDelivery) reasons.push("previous_failed_automatic_delivery");
  }
  return { allowed: reasons.length === 0, reasons, cadenceDays };
}
