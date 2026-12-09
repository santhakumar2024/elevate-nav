const API_BASE = (import.meta.env.VITE_API_URL || 'http://localhost:4000').replace(/\/+$/, '');

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

async function requestJson(path, options = {}) {
  const url = `${API_BASE}${path}`;
  const response = await fetch(url, {
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  });

  let payload = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }

  if (!response.ok) {
    const msg =
      (payload && typeof payload.error === 'string' && payload.error) ||
      `Request failed with status ${response.status}`;
    throw new ApiError(response.status, msg, payload);
  }

  return payload;
}

export function getHealth() {
  return requestJson('/api/health', { method: 'GET' });
}

export function getScenarios() {
  return requestJson('/api/scenarios', { method: 'GET' });
}

export function compareRoutes(origin, destination, destinationName = null) {
  const cleanPoint = (pt) => {
    const out = { lat: Number(pt.lat), lng: Number(pt.lng) };
    if (pt.layer !== null && pt.layer !== undefined) {
      out.layer = Number(pt.layer);
    }
    return out;
  };
  return requestJson('/api/compare', {
    method: 'POST',
    body: JSON.stringify({
      origin: cleanPoint(origin),
      destination: cleanPoint(destination),
      ...(destinationName ? { destinationName } : {}),
    }),
  });
}

export function comparePois(origin = null) {
  return requestJson('/api/pois/compare', {
    method: 'POST',
    body: JSON.stringify(origin ? { origin } : {}),
  });
}

export function computeRoute(origin, destination, mode) {
  return requestJson('/api/route', {
    method: 'POST',
    body: JSON.stringify({ origin, destination, mode }),
  });
}

export function searchLocations(query = '', biasPoint = null) {
  const params = new URLSearchParams();
  if (query) params.set('q', query);
  if (
    biasPoint &&
    Number.isFinite(biasPoint.lat) &&
    Number.isFinite(biasPoint.lng)
  ) {
    params.set('lat', String(biasPoint.lat));
    params.set('lng', String(biasPoint.lng));
  }
  const qs = params.toString();
  return requestJson(`/api/locations${qs ? `?${qs}` : ''}`, { method: 'GET' });
}

export function checkCoverage(lat, lng) {
  return requestJson(
    `/api/coverage?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    { method: 'GET' }
  );
}

export function reverseLocation(lat, lng) {
  return requestJson(
    `/api/reverse?lat=${encodeURIComponent(lat)}&lng=${encodeURIComponent(lng)}`,
    { method: 'GET' }
  );
}
