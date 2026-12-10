// app/api/v1/consumer/deliveries/[id]/cancel/route.js
import { NextResponse } from "next/server";
import { withConsumer } from "@/lib/api/guards";
import { cancelDeliveryOrder } from "@/lib/db/consumerOrdersDb";

/**
 * @swagger
 * /api/v1/consumer/deliveries/{id}/cancel:
 *   post:
 *     summary: Cancel one of the authenticated customer's deliveries
 *     description: >
 *       Only possible before the rider has picked the delivery up
 *       (status pending or assigned). Cancelling twice is safe.
 *     tags: [Consumer]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema:
 *           type: string
 *           format: uuid
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               reason:
 *                 type: string
 *                 maxLength: 300
 *     responses:
 *       200:
 *         description: Delivery cancelled (or already cancelled)
 *       400:
 *         description: Invalid request
 *       401:
 *         description: Unauthorized
 *       404:
 *         description: Delivery not found
 *       409:
 *         description: Delivery can no longer be cancelled
 */
export const POST = withConsumer(async ({ request, user, params }) => {
  // `params` is a promise in current Next.js; awaiting a plain object is fine too.
  const id =
    (await params)?.id ?? new URL(request.url).pathname.split("/").at(-2);

  // The body is optional.
  const body = await request.json().catch(() => ({}));

  const data = await cancelDeliveryOrder(user.id, id, body?.reason);

  return NextResponse.json({ data });
});