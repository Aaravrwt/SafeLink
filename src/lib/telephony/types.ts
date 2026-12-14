export type DeliveryStatus =
  | 'queued'
  | 'submitted'
  | 'accepted'
  | 'delivered'
  | 'failed'
  | 'unknown';

export interface SendSmsParams {
  toE164: string;
  body: string;
  sessionId: string;
  outboxId: string;
  statusCallbackUrl?: string;
}

export interface PlaceVoiceCallParams {
  toE164: string;
  announcementText: string;
  sessionId: string;
  outboxId: string;
  dtmfAckUrl?: string;
  statusCallbackUrl?: string;
}

export interface ProviderSendResult {
  provider: string;
  providerMessageId: string | null;
  deliveryStatus: Exclude<DeliveryStatus, 'queued'>;
  providerRawStatus: string | null;
  httpStatus: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  isTransientFailure: boolean;
}

export interface NormalizedTelephonyWebhookEvent {
  provider: string;
  providerEventId: string;
  eventType: string;
  channel: 'sms' | 'voice';
  providerMessageId: string | null;
  deliveryStatus: DeliveryStatus;
  rawStatus: string | null;
  sessionId: string | null;
  dtmfDigit: string | null;
  isUnansweredOrFailedCall: boolean;
  payload: Record<string, unknown>;
}

export interface TelephonyProvider {
  readonly name: string;
  isConfigured(): boolean;
  sendSms(params: SendSmsParams): Promise<ProviderSendResult>;
  placeVoiceCall(params: PlaceVoiceCallParams): Promise<ProviderSendResult>;
  verifyWebhookSignature(params: {
    url: string;
    rawBody: string;
    formParams: Record<string, string>;
    headers: Headers;
  }): boolean;
  parseWebhookEvent(params: {
    url: URL;
    formParams: Record<string, string>;
    jsonBody: Record<string, unknown> | null;
  }): NormalizedTelephonyWebhookEvent;
}
