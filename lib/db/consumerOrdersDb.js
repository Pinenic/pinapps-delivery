// DB layer for actions a signed-in consumer takes on their own orders
// (creating orders lives in bookingDb.js). Service-role client: the route
// authenticates the caller first, and the database function re-checks that
// the order belongs to that consumer.
import { ApiError } from "../api/ApiError";
import { callRpc, isUuid } from "./rpc";

const REASON_MAX = 300;

// Cancelling runs as one database transaction (app_cancel_delivery_order):
// the order is locked, it must belong to this consumer and still be
// `pending` or `assigned` (before pickup), and the status change, the
// audit-log row and the rider's availability are written together or not
// at all. A rider picking the order up at the same moment can't both win
// (409 for whoever is second).
//
//   404 — not found, or not this consumer's order
//   409 — already picked up / finished, or paid for
//   200 — cancelled (`already_cancelled: true` when it was cancelled before)
export async function cancelDeliveryOrder(userId, orderId, reason) {
  if (!isUuid(orderId)) throw new ApiError("Delivery not found", 404);

  if (reason != null && typeof reason !== "string") {
    throw new ApiError("reason must be text", 400);
  }
  const clean = (reason ?? "").trim().slice(0, REASON_MAX) || null;

  return callRpc("app_cancel_delivery_order", {
    p_consumer_id: userId,
    p_order_id: orderId,
    p_reason: clean,
  });
}