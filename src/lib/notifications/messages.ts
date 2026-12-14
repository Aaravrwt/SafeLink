import type { LocationStatus } from '@/lib/sos/location';

export interface NotificationSessionContext {
  id: string;
  status: string;
  isTestMode: boolean;
  serverReceivedAt: string;
  locationStatus: LocationStatus;
  latitude: number | null;
  longitude: number | null;
  accuracyMeters: number | null;
  locationCapturedAt: string | null;
  channelStatuses: {
    voice: string;
    sms: string;
    email: string;
  };
}

export const VOICE_ANNOUNCEMENT_TEXT =
  'This is a SafeLink emergency alert. Saesha has triggered an emergency. Her latest location and details are in your SafeLink dashboard.';

export function formatIstTimestamp(isoDate: string): string {
  try {
    return new Intl.DateTimeFormat('en-IN', {
      timeZone: 'Asia/Kolkata',
      dateStyle: 'medium',
      timeStyle: 'medium',
      hour12: true,
    }).format(new Date(isoDate));
  } catch {
    return isoDate;
  }
}

export function formatGpsAge(capturedAt: string | null): string {
  if (!capturedAt) return 'unavailable';
  const ms = Date.now() - Date.parse(capturedAt);
  if (!Number.isFinite(ms) || ms < 0) return 'unavailable';
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  return `${minutes}m ago`;
}

export function buildDashboardUrl(appUrl: string, sessionId: string): string {
  const base = appUrl.replace(/\/+$/, '');
  return `${base}/recipient?session=${encodeURIComponent(sessionId)}`;
}

export function buildOpenStreetMapLink(
  lat: number | null,
  lon: number | null
): string | null {
  if (lat === null || lon === null) return null;
  return `https://www.openstreetmap.org/?mlat=${lat.toFixed(6)}&mlon=${lon.toFixed(6)}#map=17/${lat.toFixed(6)}/${lon.toFixed(6)}`;
}

function formatLocationStatusLabel(status: LocationStatus): string {
  switch (status) {
    case 'current':
      return 'CURRENT';
    case 'stale':
      return 'LAST KNOWN (STALE)';
    case 'last_known':
      return 'LAST KNOWN';
    case 'unavailable':
    default:
      return 'UNAVAILABLE';
  }
}

/**
 * Builds SMS body strictly following requirements:
 * - Event ID, IST time, location status (CURRENT / LAST KNOWN / UNAVAILABLE),
 *   coordinates, accuracy, GPS timestamp, and secure dashboard link.
 * - Never fabricates missing GPS values and NEVER includes 112 or any other number.
 */
export function buildEmergencySmsBody(
  ctx: NotificationSessionContext,
  appUrl: string,
  kind: 'initial' | 'unanswered_call_followup' | 'safe_followup'
): string {
  const istTime = formatIstTimestamp(ctx.serverReceivedAt);
  const dashboardUrl = buildDashboardUrl(appUrl, ctx.id);
  const testPrefix = ctx.isTestMode ? '[TEST MODE] ' : '';

  if (kind === 'safe_followup') {
    return `${testPrefix}SafeLink Update: Saesha marked herself SAFE for SOS ${ctx.id} (${istTime} IST). Dashboard: ${dashboardUrl}`;
  }

  const header =
    kind === 'unanswered_call_followup'
      ? `${testPrefix}SafeLink REMINDER (Voice call unanswered): SOS ${ctx.id}`
      : `${testPrefix}SafeLink SOS Alert: Event ${ctx.id}`;

  const locLabel = formatLocationStatusLabel(ctx.locationStatus);
  const coordsText =
    ctx.latitude !== null && ctx.longitude !== null
      ? `${ctx.latitude.toFixed(5)},${ctx.longitude.toFixed(5)}`
      : 'unavailable';
  const accText =
    ctx.accuracyMeters !== null ? `${Math.round(ctx.accuracyMeters)}m` : 'unavailable';
  const gpsTimeText = ctx.locationCapturedAt
    ? `${formatIstTimestamp(ctx.locationCapturedAt)} IST`
    : 'unavailable';

  return `${header} | Time: ${istTime} IST | Loc: ${locLabel} | Coords: ${coordsText} | Acc: ${accText} | GPS: ${gpsTimeText} | Dashboard: ${dashboardUrl}`;
}

export function buildEmergencyEmailPayload(
  ctx: NotificationSessionContext,
  appUrl: string,
  kind: 'initial' | 'unanswered_call_followup' | 'safe_followup'
): { subject: string; text: string; html: string } {
  const istTime = formatIstTimestamp(ctx.serverReceivedAt);
  const dashboardUrl = buildDashboardUrl(appUrl, ctx.id);
  const mapUrl = buildOpenStreetMapLink(ctx.latitude, ctx.longitude);
  const locLabel = formatLocationStatusLabel(ctx.locationStatus);
  const coordsText =
    ctx.latitude !== null && ctx.longitude !== null
      ? `${ctx.latitude.toFixed(6)}, ${ctx.longitude.toFixed(6)}`
      : 'unavailable';
  const accText =
    ctx.accuracyMeters !== null ? `${Math.round(ctx.accuracyMeters)} meters` : 'unavailable';
  const gpsTimeText = ctx.locationCapturedAt
    ? `${formatIstTimestamp(ctx.locationCapturedAt)} IST (${formatGpsAge(ctx.locationCapturedAt)})`
    : 'unavailable';
  const testPrefix = ctx.isTestMode ? '[TEST MODE] ' : '';

  if (kind === 'safe_followup') {
    const subject = `${testPrefix}SafeLink Update — I'm Safe — ${ctx.id}`;
    const text = [
      `${testPrefix}SafeLink Follow-Up`,
      `Event ID: ${ctx.id}`,
      `Status: Saesha reported I'm safe`,
      `Time (IST): ${istTime}`,
      `Dashboard: ${dashboardUrl}`,
    ].join('\n');
    const html = `<p><strong>${testPrefix}SafeLink Follow-Up</strong></p><p>Saesha reported <strong>I'm safe</strong> for SOS <code>${ctx.id}</code>.</p><p>Time (IST): ${istTime}</p><p><a href="${dashboardUrl}">Open SafeLink Dashboard</a></p>`;
    return { subject, text, html };
  }

  const subject = `${testPrefix}URGENT — SafeLink SOS Activated — ${ctx.id}`;
  const text = [
    `${testPrefix}URGENT — SafeLink SOS Activated`,
    `Event ID: ${ctx.id}`,
    `Triggered (IST): ${istTime}`,
    `Location Status: ${locLabel}`,
    `Coordinates: ${coordsText}`,
    `Accuracy: ${accText}`,
    `GPS Timestamp / Age: ${gpsTimeText}`,
    `Map Link: ${mapUrl ?? 'unavailable'}`,
    `Communication Statuses: voice=${ctx.channelStatuses.voice}, sms=${ctx.channelStatuses.sms}, email=${ctx.channelStatuses.email}`,
    `Dashboard: ${dashboardUrl}`,
  ].join('\n');

  const html = `
    <div style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;padding:16px;border:1px solid #e5e7eb;border-radius:12px;">
      <h2 style="color:#dc2626;margin-top:0;">${testPrefix}URGENT — SafeLink SOS Activated</h2>
      <p><strong>Event ID:</strong> <code>${ctx.id}</code></p>
      <p><strong>Triggered (IST):</strong> ${istTime}</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:12px 0;" />
      <p><strong>Location Status:</strong> ${locLabel}</p>
      <p><strong>Coordinates:</strong> ${coordsText}</p>
      <p><strong>Accuracy:</strong> ${accText}</p>
      <p><strong>GPS Timestamp / Age:</strong> ${gpsTimeText}</p>
      <p><strong>Map:</strong> ${mapUrl ? `<a href="${mapUrl}">View on OpenStreetMap</a>` : 'unavailable'}</p>
      <hr style="border:none;border-top:1px solid #e5e7eb;margin:12px 0;" />
      <p><strong>Channel Statuses:</strong> voice=${ctx.channelStatuses.voice}, sms=${ctx.channelStatuses.sms}, email=${ctx.channelStatuses.email}</p>
      <p style="margin-top:16px;">
        <a href="${dashboardUrl}" style="display:inline-block;background:#dc2626;color:#ffffff;padding:12px 20px;border-radius:8px;text-decoration:none;font-weight:700;">
          Open SafeLink Dashboard &amp; Acknowledge
        </a>
      </p>
    </div>
  `.trim();

  return { subject, text, html };
}
