import { NextResponse } from "next/server";
import { withConsumer } from "@/lib/api/guards";
import {
  listNotifications,
  markNotificationsRead,
} from "@/lib/db/notificationsDb";

/**
 * @swagger
 * /api/v1/consumer/notifications:
 *   get:
 *     summary: List the authenticated consumer's notifications (newest first)
 *     tags: [Consumer]
 *     security:
 *       - BearerAuth: []
 *     parameters:
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 100, default: 50 }
 *       - in: query
 *         name: before
 *         description: ISO timestamp; returns notifications older than this
 *         schema: { type: string, format: date-time }
 *     responses:
 *       200:
 *         description: "{ items: [...], unread_count: number }"
 *       400:
 *         description: Invalid query
 *       401:
 *         description: Unauthorized
 *   patch:
 *     summary: Mark notifications as read
 *     description: Marks the given ids read; with no ids, marks all as read.
 *     tags: [Consumer]
 *     security:
 *       - BearerAuth: []
 *     requestBody:
 *       required: false
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               ids:
 *                 type: array
 *                 items: { type: string, format: uuid }
 *     responses:
 *       200:
 *         description: "{ updated: number }"
 *       400:
 *         description: Invalid ids
 *       401:
 *         description: Unauthorized
 */
export const GET = withConsumer(async ({ request, user }) => {
  const params = new URL(request.url).searchParams;

  const data = await listNotifications(user.id, "consumer", {
    limit: params.get("limit"),
    before: params.get("before"),
  });

  return NextResponse.json({ data });
});

export const PATCH = withConsumer(async ({ request, user }) => {
  // The body is optional: no body means "mark everything read".
  const body = await request.json().catch(() => ({}));

  const data = await markNotificationsRead(user.id, "consumer", body?.ids);

  return NextResponse.json({ data });
});