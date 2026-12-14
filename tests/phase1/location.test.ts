import { describe, expect, it } from 'vitest';
import { classifyIncomingLocation } from '@/lib/sos/location';

describe('classifyIncomingLocation', () => {
  const now = Date.parse('2026-12-12T00:00:00.000Z');

  it('marks missing location as unavailable without fabricating coordinates', () => {
    const result = classifyIncomingLocation(null, now);
    expect(result).toEqual({
      locationStatus: 'unavailable',
      latitude: null,
      longitude: null,
      accuracyMeters: null,
      capturedAt: null,
      sequenceNumber: null,
    });
  });

  it('marks reading under 60s old as current', () => {
    const result = classifyIncomingLocation(
      {
        latitude: 28.6139,
        longitude: 77.209,
        accuracy_meters: 12,
        captured_at: '2026-12-11T23:59:20.000Z',
        sequence_number: 3,
      },
      now
    );
    expect(result.locationStatus).toBe('current');
    expect(result.sequenceNumber).toBe(3);
  });

  it('marks reading between 60s and 300s old as stale', () => {
    const result = classifyIncomingLocation(
      {
        latitude: 28.6139,
        longitude: 77.209,
        accuracy_meters: 25,
        captured_at: '2026-12-11T23:57:30.000Z',
      },
      now
    );
    expect(result.locationStatus).toBe('stale');
  });

  it('marks reading over 300s old or missing captured_at as last_known', () => {
    const oldReading = classifyIncomingLocation(
      {
        latitude: 28.6139,
        longitude: 77.209,
        captured_at: '2026-12-11T23:50:00.000Z',
      },
      now
    );
    const undatedReading = classifyIncomingLocation(
      {
        latitude: 28.6139,
        longitude: 77.209,
        captured_at: null,
      },
      now
    );
    expect(oldReading.locationStatus).toBe('last_known');
    expect(undatedReading.locationStatus).toBe('last_known');
    expect(undatedReading.capturedAt).toBeNull();
  });
});
