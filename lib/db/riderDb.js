// DB layer for the rider side: profile, own jobs, the open job pool,
// job detail, and claiming. Service-role client (bypasses RLS), so the
// visibility rules RLS used to enforce are written out explicitly:
//   - a rider sees jobs that are open (pending, unassigned) or their own
//   - a rider can only edit their own name/phone/vehicle/avatar
// import supabaseAdmin from "../supabase/admin";
import { timingSafeEqual } from "node:crypto";
import { ApiError } from "../api/ApiError";
import { createServiceClient } from "../supabase/serviceClient";
import { callRpc, envInt, isUuid } from "./rpc";

const supabaseAdmin = createServiceClient();
// NOTE: delivery_code is deliberately NOT selected here — riders must get it
// from the customer, never from the API.
const ORDER_FIELDS =
  "id, rider_id, external_reference, pickup_name, pickup_phone, pickup_address, pickup_lat, pickup_lng, dropoff_name, dropoff_phone, dropoff_address, dropoff_lat, dropoff_lng, status, delivery_fee, distance_km, est_minutes, parcel_size, delivery_speed, notes, created_at, updated_at, parcels(description, weight_kg, fragile, package_type)";
const PROFILE_FIELDS =
  "id, name, phone, vehicle_type, avatar_url, rating, status";
const EDITABLE = ["name", "phone", "vehicle_type", "avatar_url"];
const DONE = ["delivered", "failed", "cancelled"];
const BAD_UUID = "22P02";

export async function requireRider(userId) {
  const { data, error } = await supabaseAdmin
    .from("riders")
    .select("id, name")
    .eq("id", userId)
    .maybeSingle();

  if (error) throw new ApiError(error.message);
  if (!data) throw new ApiError("No rider profile for this account", 403);
  return data;
}

export async function getRiderProfile(userId) {
  const { data, error } = await supabaseAdmin
    .from("riders")
    .select(PROFILE_FIELDS)
    .eq("id", userId)
    .maybeSingle();

  if (error) throw new ApiError(error.message);
  if (!data) throw new ApiError("Rider profile not found", 404);
  return data;
}

export async function updateRiderProfile(userId, updates) {
  // Whitelist: rating and status must never be writable from a request.
  const clean = Object.fromEntries(
    EDITABLE.filter((k) => updates?.[k] !== undefined).map((k) => [
      k,
      updates[k],
    ])
  );
  if (Object.keys(clean).length === 0) {
    throw new ApiError("Nothing to update", 400);
  }

  const { data, error } = await supabaseAdmin
    .from("riders")
    .update(clean)
    .eq("id", userId)
    .select(PROFILE_FIELDS)
    .single();

  if (error) throw new ApiError(error.message);
  return data;
}

// scope: 'all' | 'active' | 'completed'
export async function listRiderOrders(userId, scope = "all") {
  let query = supabaseAdmin
    .from("delivery_orders")
    .select(ORDER_FIELDS)
    .eq("rider_id", userId)
    .order("created_at", { ascending: false });

  if (scope === "active")
    query = query.not("status", "in", `(${DONE.join(",")})`);
  if (scope === "completed") query = query.in("status", DONE);

  const { data, error } = await query;
  if (error) throw new ApiError(error.message);
  return data;
}

export async function listOpenJobs() {
  const { data, error } = await supabaseAdmin
    .from("delivery_orders")
    .select(ORDER_FIELDS)
    .eq("status", "pending")
    .is("rider_id", null)
    .order("created_at", { ascending: false });

  if (error) throw new ApiError(error.message);
  return data;
}

export async function getJob(userId, jobId) {
  const { data: order, error } = await supabaseAdmin
    .from("delivery_orders")
    .select(ORDER_FIELDS)
    .eq("id", jobId)
    .maybeSingle();

  const unavailable = new ApiError(
    "This job isn't available — it may have been claimed by someone else or no longer exists.",
    404
  );
  if (error?.code === BAD_UUID) throw unavailable;
  if (error) throw new ApiError(error.message);

  const isMine = order?.rider_id === userId;
  const isOpen = !!order && order.status === "pending" && !order.rider_id;
  if (!order || (!isMine && !isOpen)) throw unavailable;

  let statusLog = null;
  if (isMine) {
    const { data, error: logError } = await supabaseAdmin
      .from("status_log")
      .select("*")
      .eq("delivery_order_id", jobId)
      .order("changed_at", { ascending: true });
    if (logError) throw new ApiError(logError.message);
    statusLog = data;
  }

  return { order, is_mine: isMine, is_open: isOpen, status_log: statusLog };
}

// Claiming runs as one database transaction (app_claim_job): the rider and
// the order are locked, the order must still be pending and unassigned,
// and the order update, the audit-log row and the rider's busy status are
// written together or not at all. Two riders can't both win (409).
//
// RIDER_MAX_ACTIVE_JOBS (optional, positive integer) caps how many active
// jobs one rider can hold; unset means no cap.
export async function claimJob(userId, jobId) {
  if (!isUuid(jobId)) throw new ApiError("Job not found", 404);
  return callRpc("app_claim_job", {
    p_rider_id: userId,
    p_order_id: jobId,
    p_max_active: envInt("RIDER_MAX_ACTIVE_JOBS"),
  });
}

const normalizeCode = (value) => String(value ?? "").trim().toUpperCase();

function codesMatch(expected, provided) {
  const a = Buffer.from(normalizeCode(expected));
  const b = Buffer.from(normalizeCode(provided));
  return a.length === b.length && timingSafeEqual(a, b);
}

// The final step (in_transit -> delivered) needs the code the customer sees
// in their app. Orders that have no code (older orders) are not gated.
async function assertDeliveryCode(userId, orderId, deliveryCode) {
  const { data: order, error } = await supabaseAdmin
    .from("delivery_orders")
    .select("status, delivery_code")
    .eq("id", orderId)
    .eq("rider_id", userId)
    .maybeSingle();

  if (error) throw new ApiError(error.message);
  if (!order) throw new ApiError("Job not found", 404);

  if (order.status !== "in_transit" || !order.delivery_code) return;

  if (!normalizeCode(deliveryCode)) {
    throw new ApiError(
      "The customer's delivery code is required to complete this delivery",
      400
    );
  }
  if (!codesMatch(order.delivery_code, deliveryCode)) {
    throw new ApiError(
      "Incorrect delivery code. Ask the customer to check the code in their app.",
      422
    );
  }
}

// Moves one of the rider's own jobs to its next status (app_advance_delivery_status).
// The database decides what "next" means; `from` is the status the rider's
// screen was showing, and a mismatch is rejected (409) rather than skipping a
// step. The order update, the log row and the rider's availability are one
// transaction. Completing a delivery also requires the customer's delivery
// code (`deliveryCode`).
export async function advanceDeliveryStatus(userId, orderId, from, deliveryCode) {
  if (!from || typeof from !== "string") {
    throw new ApiError("from (the current status) is required", 400);
  }
  if (!isUuid(orderId)) throw new ApiError("Job not found", 404);

  await assertDeliveryCode(userId, orderId, deliveryCode);

  return callRpc("app_advance_delivery_status", {
    p_rider_id: userId,
    p_order_id: orderId,
    p_from: from,
  });
}


const RIDER_STATS_TIME_ZONE = "Africa/Lusaka";
const RIDER_EARNINGS_RATE = 0.25;

function getLusakaDateParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: RIDER_STATS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);

  return Object.fromEntries(
    parts
      .filter(({ type }) => type !== "literal")
      .map(({ type, value }) => [type, Number(value)])
  );
}

function lusakaMidnightToUtc(year, month, day) {
  // Zambia is UTC+02:00 throughout the year.
  return new Date(
    Date.UTC(year, month - 1, day) - 2 * 60 * 60 * 1000
  );
}

function lusakaDateKey(iso) {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: RIDER_STATS_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

const round = (value, places = 2) =>
  Math.round(value * 10 ** places) / 10 ** places;

// offset 0 = the current period, -1 = the period before it
// (yesterday / last week / last month), used for "vs previous" changes.
function getRiderStatisticsRange(period, offset = 0) {
  const { year, month, day } = getLusakaDateParts();

  // UTC is used here for calendar-date arithmetic, not as
  // the reporting timezone.
  const today = new Date(Date.UTC(year, month - 1, day));

  let startDate;
  let endDate;

  switch (period) {
    case "today": {
      startDate = new Date(today);
      startDate.setUTCDate(startDate.getUTCDate() + offset);
      endDate = new Date(startDate);
      endDate.setUTCDate(endDate.getUTCDate() + 1);
      break;
    }

    case "week": {
      // Monday is the first day of the week.
      const daysSinceMonday = (today.getUTCDay() + 6) % 7;

      startDate = new Date(today);
      startDate.setUTCDate(
        startDate.getUTCDate() - daysSinceMonday + offset * 7
      );

      endDate = new Date(startDate);
      endDate.setUTCDate(endDate.getUTCDate() + 7);
      break;
    }

    case "month": {
      startDate = new Date(Date.UTC(year, month - 1 + offset, 1));
      endDate = new Date(Date.UTC(year, month + offset, 1));
      break;
    }

    default:
      throw new ApiError(
        "period must be one of: today, week, month",
        400
      );
  }

  const toIso = (date) =>
    lusakaMidnightToUtc(
      date.getUTCFullYear(),
      date.getUTCMonth() + 1,
      date.getUTCDate()
    ).toISOString();

  // Every Lusaka calendar day in the range (YYYY-MM-DD), for the daily series.
  const days = [];
  for (
    const d = new Date(startDate);
    d < endDate;
    d.setUTCDate(d.getUTCDate() + 1)
  ) {
    days.push(d.toISOString().slice(0, 10));
  }

  return {
    start: toIso(startDate),
    end: toIso(endDate),
    days,
  };
}

// Totals for one range from the existing get_rider_statistics RPC.
async function fetchPeriodTotals(userId, range) {
  const result = await callRpc("get_rider_statistics", {
    p_rider_id: userId,
    p_start: range.start,
    p_end: range.end,
  });

  // PostgreSQL RETURNS TABLE functions normally return an array.
  const stats = Array.isArray(result) ? result[0] : result;

  if (!stats) {
    throw new ApiError("Rider statistics result was empty", 500);
  }

  return {
    earnings: Number(stats.rider_earnings ?? 0),
    delivered: Number(stats.delivered_jobs ?? 0),
    failed: Number(stats.failed_jobs ?? 0),
    cancelled: Number(stats.cancelled_jobs ?? 0),
    distance:
      stats.distance_travelled == null
        ? null
        : Number(stats.distance_travelled),
  };
}

// Per-day earnings/delivered counts and the average pickup -> delivered
// time, built from status_log ("delivered" entries inside the range).
// Earnings use RIDER_EARNINGS_RATE x delivery_fee; if get_rider_statistics
// calculates earnings differently, the daily bars can differ slightly from
// the totals, so keep the two definitions aligned.
async function getDeliveryTimings(userId, range) {
  const { data: deliveredRows, error } = await supabaseAdmin
    .from("status_log")
    .select(
      "delivery_order_id, changed_at, delivery_orders!inner(rider_id, delivery_fee)"
    )
    .eq("status", "delivered")
    .eq("delivery_orders.rider_id", userId)
    .gte("changed_at", range.start)
    .lt("changed_at", range.end);

  if (error) throw new ApiError(error.message);

  const rows = deliveredRows ?? [];
  const pickedUpAt = new Map();

  if (rows.length > 0) {
    const { data: pickups, error: pickupError } = await supabaseAdmin
      .from("status_log")
      .select("delivery_order_id, changed_at")
      .eq("status", "picked_up")
      .in(
        "delivery_order_id",
        rows.map((r) => r.delivery_order_id)
      );

    if (pickupError) throw new ApiError(pickupError.message);

    for (const p of pickups ?? []) {
      const time = new Date(p.changed_at).getTime();
      const current = pickedUpAt.get(p.delivery_order_id);
      if (current === undefined || time < current) {
        pickedUpAt.set(p.delivery_order_id, time);
      }
    }
  }

  const byDay = new Map();
  let totalMinutes = 0;
  let timedJobs = 0;

  for (const row of rows) {
    const order = Array.isArray(row.delivery_orders)
      ? row.delivery_orders[0]
      : row.delivery_orders;

    const key = lusakaDateKey(row.changed_at);
    const bucket = byDay.get(key) ?? { earnings: 0, delivered: 0 };
    bucket.earnings += Number(order?.delivery_fee ?? 0) * RIDER_EARNINGS_RATE;
    bucket.delivered += 1;
    byDay.set(key, bucket);

    const pickedUp = pickedUpAt.get(row.delivery_order_id);
    if (pickedUp !== undefined) {
      const minutes = (new Date(row.changed_at).getTime() - pickedUp) / 60000;
      if (minutes >= 0) {
        totalMinutes += minutes;
        timedJobs += 1;
      }
    }
  }

  return {
    byDay,
    avgMinutes: timedJobs > 0 ? round(totalMinutes / timedJobs, 1) : null,
  };
}

// The extras (daily series, average time) must never break the core totals
// that Home depends on, so a failure here degrades to "no extras".
async function safeTimings(userId, range) {
  try {
    return await getDeliveryTimings(userId, range);
  } catch (error) {
    console.error("Rider delivery timings failed:", error);
    return { byDay: new Map(), avgMinutes: null };
  }
}

export async function getRiderStatistics(userId, period = "today") {
  if (!["today", "week", "month"].includes(period)) {
    throw new ApiError(
      "period must be one of: today, week, month",
      400
    );
  }

  const current = getRiderStatisticsRange(period, 0);
  const previous = getRiderStatisticsRange(period, -1);

  const [totals, previousTotals, timings, previousTimings] =
    await Promise.all([
      fetchPeriodTotals(userId, current),
      fetchPeriodTotals(userId, previous),
      safeTimings(userId, current),
      safeTimings(userId, previous),
    ]);

  return {
    period,
    timezone: RIDER_STATS_TIME_ZONE,
    range: { start: current.start, end: current.end },
    earnings: {
      amount: totals.earnings,
      currency: "ZMW",
    },
    jobs: {
      delivered: totals.delivered,
      failed: totals.failed,
      cancelled: totals.cancelled,
    },
    distance_travelled: totals.distance,

    // --- analytics additions (all additive) ---
    avg_delivery_minutes: timings.avgMinutes,
    daily: current.days.map((date) => {
      const bucket = timings.byDay.get(date);
      return {
        date,
        earnings: round(bucket?.earnings ?? 0),
        delivered: bucket?.delivered ?? 0,
      };
    }),
    previous: {
      range: { start: previous.start, end: previous.end },
      earnings: { amount: previousTotals.earnings },
      jobs: {
        delivered: previousTotals.delivered,
        failed: previousTotals.failed,
        cancelled: previousTotals.cancelled,
      },
      distance_travelled: previousTotals.distance,
      avg_delivery_minutes: previousTimings.avgMinutes,
    },
  };
}


const ACTIVE_DELIVERY_STATUSES = [
  "assigned",
  "picked_up",
  "in_transit",
];

export async function saveRiderLocation({
  riderId,
  jobId,
  latitude,
  longitude,
  accuracy,
  heading,
  speed,
  recordedAt,
}) {
  if (!isUuid(jobId)) {
    throw new ApiError("Invalid delivery ID", 400);
  }

  // Confirm that this delivery belongs to the authenticated rider.
  const { data: job, error: jobError } = await supabaseAdmin
    .from("delivery_orders")
    .select("id, status")
    .eq("id", jobId)
    .eq("rider_id", riderId)
    .maybeSingle();

  if (jobError) {
    throw new ApiError(jobError.message);
  }

  if (!job) {
    throw new ApiError(
      "Delivery not found or not assigned to this rider",
      404
    );
  }

  if (!ACTIVE_DELIVERY_STATUSES.includes(job.status)) {
    throw new ApiError(
      "Location updates are only allowed for active deliveries",
      409
    );
  }

  // Prevent an older GPS reading from replacing a newer one.
  const { data: previousLocation, error: previousError } =
    await supabaseAdmin
      .from("rider_locations")
      .select("recorded_at")
      .eq("delivery_order_id", jobId)
      .maybeSingle();

  if (previousError) {
    throw new ApiError(previousError.message);
  }

  if (
    previousLocation &&
    new Date(recordedAt).getTime() <=
      new Date(previousLocation.recorded_at).getTime()
  ) {
    return {
      accepted: false,
      reason: "stale_location",
      recorded_at: previousLocation.recorded_at,
    };
  }

  const locationRecord = {
    delivery_order_id: jobId,
    rider_id: riderId,
    latitude,
    longitude,
    accuracy,
    heading,
    speed,
    recorded_at: recordedAt,
    updated_at: new Date().toISOString(),
  };

  const { data, error } = await supabaseAdmin
    .from("rider_locations")
    .upsert(locationRecord, {
      onConflict: "delivery_order_id",
    })
    .select(
      "delivery_order_id, latitude, longitude, accuracy, heading, speed, recorded_at, updated_at"
    )
    .single();

  if (error) {
    throw new ApiError(error.message);
  }

  return {
    accepted: true,
    location: data,
  };
}