function fail(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

function validPoint(point) {
  return Array.isArray(point) && point.length === 2 &&
    point.every(Number.isFinite) && Math.abs(point[0]) <= 180 &&
    Math.abs(point[1]) <= 90;
}

async function getRoadDistance(origin, destination) {
  if (!validPoint(origin) || !validPoint(destination)) {
    throw fail("Valid pickup and delivery coordinates are required");
  }
  if (!process.env.ORS_API_KEY) {
    throw fail("Delivery routing is not configured", 503);
  }
  let response, data;
  try {
    response = await fetch("https://api.heigit.org/openrouteservice/v2/directions/driving-car/json", {
      method: "POST",
      headers: { Authorization: process.env.ORS_API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ coordinates: [origin, destination] }),
      signal: AbortSignal.timeout(10000),
    });
    if (response.ok) data = await response.json();
  } catch {
    throw fail("Delivery routing is temporarily unavailable. Please try again.", 503);
  }
  if (!response.ok) {
  const errorData = await response.json().catch(() => ({}));

  console.error("OpenRouteService error:", {
    status: response.status,
    code: errorData.error?.code,
    message: errorData.error?.message,
  });

  throw fail(
    "Unable to calculate a road route. Check the locations or try again.",
    503
  );
}
  const meters = data?.routes?.[0]?.summary?.distance;
  if (!Number.isFinite(meters) || meters < 0) {
    throw fail("No valid road route was returned", 422);
  }
  return meters;
}

function calculateDeliveryFee(distanceMeters, settings) {
  const { deliveryBaseFee: baseFee, deliveryIncludedKm: includedKm,
    deliveryPerKm: perKm, deliveryMaxKm: maxKm } = settings;
  if (![baseFee, includedKm, perKm, maxKm].every(v => Number.isFinite(v) && v >= 0) || maxKm < 1 || includedKm > maxKm) {
    throw fail("Invalid delivery pricing settings", 503);
  }
  if (!Number.isFinite(distanceMeters) || distanceMeters < 0) throw fail("Invalid route distance");
  if (distanceMeters > maxKm * 1000) throw fail(`Delivery exceeds the ${maxKm} km service limit`, 422);
  const feeBututs = Math.round((baseFee + Math.max(0, distanceMeters / 1000 - includedKm) * perKm) * 100);
  if (!Number.isSafeInteger(feeBututs)) throw fail("Invalid delivery fee", 503);
  return { deliveryFee: feeBututs / 100, deliveryPricing: { mode: "distance", distanceMeters, baseFee, includedKm, perKm, maxKm, provider: "openrouteservice" } };
}

module.exports = { getRoadDistance, calculateDeliveryFee };
