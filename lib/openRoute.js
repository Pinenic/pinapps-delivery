// Server-side road routing via OpenRouteService (https://openrouteservice.org).
//
// Used when an order is created so distance_km and estimated_minutes are
// derived from the pickup and drop-off coordinates ON THE SERVER. Clients
// can never set these values themselves.
//
// Env:
//   OPENROUTESERVICE_API_KEY   required (free tier: ~2,000 directions/day,
//                              40/min — see your ORS dashboard)
//   OPENROUTESERVICE_BASE_URL  optional, for a self-hosted instance
//   ORS_TIMEOUT_MS             optional, default 5000
//
// A routing failure must never block an order, so every failure path logs
// and returns null; the order is then saved without distance/time.

const BASE_URL =
  process.env.OPENROUTESERVICE_BASE_URL || "https://api.heigit.org/openrouteservice";
const TIMEOUT_MS = Number(process.env.ORS_TIMEOUT_MS) || 5000;

let warnedAboutMissingKey = false;

/**
 * @param {{lat:number,lng:number}} from
 * @param {{lat:number,lng:number}} to
 * @returns {Promise<{distanceKm:number, durationMinutes:number} | null>}
 */
export async function getDrivingRoute(from, to) {
  const apiKey = process.env.OPENROUTESERVICE_API_KEY;
  if (!apiKey) {
    if (!warnedAboutMissingKey) {
      console.warn(
        "OPENROUTESERVICE_API_KEY is not set; orders will have no distance/ETA"
      );
      warnedAboutMissingKey = true;
    }
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

  try {
    const response = await fetch(`${BASE_URL}/v2/directions/cycling-regular/json`, {
      method: "POST",
      headers: {
        Authorization: apiKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        // ORS expects [longitude, latitude].
        coordinates: [
          [from.lng, from.lat],
          [to.lng, to.lat],
        ],
        units: "km",
        // Snap each point to a road within 1 km (default is 350 m).
        radiuses: [1000, 1000],
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const detail = (await response.text()).slice(0, 300);
      console.error("OpenRouteService error", response.status, detail);
      return null;
    }

    const json = await response.json();
    const summary = json?.routes?.[0]?.summary;

    if (
      !summary ||
      !Number.isFinite(summary.distance) ||
      !Number.isFinite(summary.duration)
    ) {
      console.error("OpenRouteService returned no route summary");
      return null;
    }

    return {
      distanceKm: Math.round(summary.distance * 100) / 100,
      durationMinutes: Math.max(1, Math.round(summary.duration / 60)),
    };
  } catch (error) {
    console.error(
      "OpenRouteService request failed:",
      error?.name === "AbortError" ? `timed out after ${TIMEOUT_MS}ms` : error
    );
    return null;
  } finally {
    clearTimeout(timer);
  }
}