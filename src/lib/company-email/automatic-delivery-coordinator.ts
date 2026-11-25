export type DeliveryOutcome = {
  messageId: string;
  threadId: string | null;
};

export type DeliveryCompletion = {
  status: "sent" | "failed" | "unknown";
  messageId: string | null;
  threadId: string | null;
  errorCode: string | null;
};

export type DeliveryDependencies = {
  prepare?: () => Promise<void>;
  send: () => Promise<DeliveryOutcome>;
  complete: (result: DeliveryCompletion) => Promise<void>;
};

export async function executeAutomaticDelivery(
  dependencies: DeliveryDependencies,
): Promise<"sent" | "failed" | "unknown"> {
  // All pre-send checks must finish before contacting Gmail.
  // A preparation failure is known not to have submitted an email.
  if (dependencies.prepare) {
    try {
      await dependencies.prepare();
    } catch {
      try {
        await dependencies.complete({
          status: "failed",
          messageId: null,
          threadId: null,
          errorCode: "preparation_failed",
        });
      } catch {
        // Keep the claimed delivery blocked if recording fails.
      }
      return "failed";
    }
  }

  let accepted: DeliveryOutcome | null = null;

  try {
    // Exactly one Gmail submission. Never retry this operation.
    accepted = await dependencies.send();
  } catch {
    try {
      await dependencies.complete({
        status: "unknown",
        messageId: null,
        threadId: null,
        errorCode: "outcome_unknown",
      });
    } catch {
      // Preserve the existing sending record if completion fails.
    }

    return "unknown";
  }

  const completion: DeliveryCompletion = {
    status: "sent",
    messageId: accepted.messageId,
    threadId: accepted.threadId,
    errorCode: null,
  };

  try {
    await dependencies.complete(completion);
    return "sent";
  } catch {
    // Retry database recording only, never Gmail submission.
    try {
      await dependencies.complete(completion);
      return "sent";
    } catch {
      // Gmail accepted the message, but recording remains uncertain.
      // The sending record must not be automatically retried.
      return "unknown";
    }
  }
}
