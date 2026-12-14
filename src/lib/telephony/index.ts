import { TwilioTelephonyAdapter } from '@/lib/telephony/twilio';
import type { TelephonyProvider } from '@/lib/telephony/types';

export type {
  DeliveryStatus,
  NormalizedTelephonyWebhookEvent,
  PlaceVoiceCallParams,
  ProviderSendResult,
  SendSmsParams,
  TelephonyProvider,
} from '@/lib/telephony/types';

/**
 * Provider-agnostic telephony factory.
 * Swap in an India-compatible adapter here by matching TELEPHONY_PROVIDER.
 */
export function getTelephonyProvider(): TelephonyProvider {
  const configured = (process.env.TELEPHONY_PROVIDER ?? 'twilio').trim().toLowerCase();
  switch (configured) {
    case 'twilio':
    default:
      return new TwilioTelephonyAdapter();
  }
}
