export type LocationStatus = 'current' | 'stale' | 'last_known' | 'unavailable';

export interface IncomingLocationInput {
  latitude: number;
  longitude: number;
  accuracy_meters?: number | null;
  captured_at?: string | null;
  sequence_number?: number;
}

export interface ClassifiedLocation {
  locationStatus: LocationStatus;
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  capturedAt: string | null;
  sequenceNumber: number | null;
}

/**
 * Classifies GPS freshness truthfully without fabricating missing timestamps or values:
 * - < 60s old -> current
 * - 60s..300s old -> stale
 * - > 300s old or missing captured_at -> last_known
 * - missing coordinates -> unavailable
 */
export function classifyIncomingLocation(
  location: IncomingLocationInput | null | undefined,
  nowMs: number = Date.now()
): ClassifiedLocation {
  if (!location) {
    return {
      locationStatus: 'unavailable',
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      capturedAt: null,
      sequenceNumber: null,
    };
  }

  const capturedMs = location.captured_at ? Date.parse(location.captured_at) : Number.NaN;
  let locationStatus: LocationStatus = 'last_known';

  if (Number.isFinite(capturedMs)) {
    const ageSeconds = (nowMs - capturedMs) / 1000;
    if (ageSeconds <= 60 && ageSeconds >= -30) {
      locationStatus = 'current';
    } else if (ageSeconds > 60 && ageSeconds <= 300) {
      locationStatus = 'stale';
    } else {
      locationStatus = 'last_known';
    }
  }

  return {
    locationStatus,
    latitude: location.latitude,
    longitude: location.longitude,
    accuracyMeters: location.accuracy_meters ?? null,
    capturedAt: Number.isFinite(capturedMs) ? new Date(capturedMs).toISOString() : null,
    sequenceNumber: location.sequence_number ?? 0,
  };
}
