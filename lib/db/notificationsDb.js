// DB layer for in-app notifications. Rows are written by the database
// (trigger on status_log -> notifications); this file only reads them and
// marks them read. Service-role client, so every query is explicitly scoped
// to the caller's user id AND role (one auth user can be both a customer
// and a rider).
import { ApiError } from "../api/ApiError";
import { isUuid, serviceDb } from "./rpc";

const FIELDS = "id, type, title, body, data, created_at, read_at";
const ROLES = ["consumer", "rider"];
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const MAX_IDS = 200;

function assertRole(role) {
  if (!ROLES.includes(role)) throw new ApiError("Unknown notification role", 500);
}

function failed(action, error) {
  console.error(`notifications ${action} failed`, error);
  return new ApiError("Could not load notifications. Please try again.", 500);
}

// Newest first. `before` (ISO timestamp) pages backwards.
export async function listNotifications(userId, role, { limit, before } = {}) {
  assertRole(role);

  const size = Math.min(
    Math.max(Number.parseInt(limit, 10) || DEFAULT_LIMIT, 1),
    MAX_LIMIT
  );

  let query = serviceDb()
    .from("notifications")
    .select(FIELDS)
    .eq("user_id", userId)
    .eq("recipient_role", role)
    .order("created_at", { ascending: false })
    .limit(size);

  if (before) {
    if (Number.isNaN(Date.parse(before))) {
      throw new ApiError("before must be a timestamp", 400);
    }
    query = query.lt("created_at", before);
  }

  const { data, error } = await query;
  if (error) throw failed("list", error);

  const { count, error: countError } = await serviceDb()
    .from("notifications")
    .select("id", { count: "exact", head: true })
    .eq("user_id", userId)
    .eq("recipient_role", role)
    .is("read_at", null);
  if (countError) throw failed("count", countError);

  return { items: data, unread_count: count ?? 0 };
}

// Marks the given notifications read; with no `ids`, marks all of them.
export async function markNotificationsRead(userId, role, ids) {
  assertRole(role);

  if (ids != null) {
    if (!Array.isArray(ids) || ids.length > MAX_IDS || !ids.every(isUuid)) {
      throw new ApiError("ids must be a list of notification ids", 400);
    }
    if (ids.length === 0) return { updated: 0 };
  }

  let query = serviceDb()
    .from("notifications")
    .update({ read_at: new Date().toISOString() })
    .eq("user_id", userId)
    .eq("recipient_role", role)
    .is("read_at", null);

  if (ids) query = query.in("id", ids);

  const { data, error } = await query.select("id");
  if (error) throw failed("mark read", error);

  return { updated: data.length };
}
