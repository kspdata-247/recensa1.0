import "server-only";

import {
  mailAdmin,
  getGoogleAccessToken,
  sendGoogleMessage,
} from "./send-google";

import {
  runAutomaticCollectionDelivery as runWorker,
} from "./automatic-delivery-worker-core";

export async function runAutomaticCollectionDelivery(
  caseId: string,
  connectionId: string,
) {
  return runWorker(caseId, connectionId, {
    enabled:
      process.env.AUTOMATIC_COLLECTION_SENDING_ENABLED === "true",
    mailAdmin,
    getGoogleAccessToken,
    sendGoogleMessage,
  });
}
