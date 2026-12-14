import crypto from 'node:crypto';
import type {
  DeliveryStatus,
  NormalizedTelephonyWebhookEvent,
  PlaceVoiceCallParams,
  ProviderSendResult,
  SendSmsParams,
  TelephonyProvider,
} from '@/lib/telephony/types';

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function mapTwilioStatus(rawStatus: string | null | undefined): DeliveryStatus {
  switch ((rawStatus ?? '').toLowerCase()) {
    case 'queued':
      return 'queued';
    case 'sending':
    case 'sent':
    case 'ringing':
    case 'initiated':
      return 'submitted';
    case 'accepted':
    case 'scheduled':
      return 'accepted';
    case 'delivered':
    case 'completed':
    case 'in-progress':
      // Note: 'completed'/'in-progress' for voice means call connected/finished, NOT acknowledged
      return rawStatus?.toLowerCase() === 'delivered' ? 'delivered' : 'accepted';
    case 'failed':
    case 'undelivered':
    case 'busy':
    case 'no-answer':
    case 'canceled':
      return 'failed';
    default:
      return 'unknown';
  }
}

function isTransientHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

export class TwilioTelephonyAdapter implements TelephonyProvider {
  readonly name = 'twilio';

  private getConfig() {
    const accountSid = process.env.TWILIO_ACCOUNT_SID?.trim();
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
    const fromNumber = process.env.TWILIO_FROM_NUMBER?.trim();
    const messagingServiceSid = process.env.TWILIO_MESSAGING_SERVICE_SID?.trim();
    return { accountSid, authToken, fromNumber, messagingServiceSid };
  }

  isConfigured(): boolean {
    const { accountSid, authToken, fromNumber } = this.getConfig();
    return Boolean(accountSid && authToken && fromNumber);
  }

  private getAuthHeader(): string {
    const { accountSid, authToken } = this.getConfig();
    return `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString('base64')}`;
  }

  async sendSms(params: SendSmsParams): Promise<ProviderSendResult> {
    const { accountSid, fromNumber, messagingServiceSid } = this.getConfig();
    if (!this.isConfigured() || !accountSid || !fromNumber) {
      return {
        provider: this.name,
        providerMessageId: null,
        deliveryStatus: 'failed',
        providerRawStatus: null,
        httpStatus: null,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, or TWILIO_FROM_NUMBER is missing.',
        isTransientFailure: false,
      };
    }

    const form = new URLSearchParams();
    form.set('To', params.toE164);
    if (messagingServiceSid) {
      form.set('MessagingServiceSid', messagingServiceSid);
    } else {
      form.set('From', fromNumber);
    }
    form.set('Body', params.body);
    if (params.statusCallbackUrl) {
      form.set('StatusCallback', params.statusCallbackUrl);
    }

    try {
      const response = await fetch(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Messages.json`,
        {
          method: 'POST',
          headers: {
            Authorization: this.getAuthHeader(),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: form.toString(),
          signal: AbortSignal.timeout(8000),
        }
      );

      const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok) {
        return {
          provider: this.name,
          providerMessageId: null,
          deliveryStatus: 'failed',
          providerRawStatus: null,
          httpStatus: response.status,
          errorCode: json.code ? String(json.code) : `HTTP_${response.status}`,
          errorMessage: typeof json.message === 'string' ? json.message : 'Twilio SMS request failed.',
          isTransientFailure: isTransientHttpStatus(response.status),
        };
      }

      const rawStatus = typeof json.status === 'string' ? json.status : 'queued';
      return {
        provider: this.name,
        providerMessageId: typeof json.sid === 'string' ? json.sid : null,
        deliveryStatus: rawStatus === 'accepted' ? 'accepted' : 'submitted',
        providerRawStatus: rawStatus,
        httpStatus: response.status,
        errorCode: null,
        errorMessage: null,
        isTransientFailure: false,
      };
    } catch (err) {
      return {
        provider: this.name,
        providerMessageId: null,
        deliveryStatus: 'failed',
        providerRawStatus: null,
        httpStatus: null,
        errorCode: 'NETWORK_ERROR',
        errorMessage: err instanceof Error ? err.message : 'Network error calling Twilio SMS API.',
        isTransientFailure: true,
      };
    }
  }

  async placeVoiceCall(params: PlaceVoiceCallParams): Promise<ProviderSendResult> {
    const { accountSid, fromNumber } = this.getConfig();
    if (!this.isConfigured() || !accountSid || !fromNumber) {
      return {
        provider: this.name,
        providerMessageId: null,
        deliveryStatus: 'failed',
        providerRawStatus: null,
        httpStatus: null,
        errorCode: 'PROVIDER_NOT_CONFIGURED',
        errorMessage: 'TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, or TWILIO_FROM_NUMBER is missing.',
        isTransientFailure: false,
      };
    }

    const spoken = escapeXml(params.announcementText);
    const twiml = params.dtmfAckUrl
      ? `<?xml version="1.0" encoding="UTF-8"?><Response><Gather numDigits="1" timeout="8" action="${escapeXml(params.dtmfAckUrl)}" method="POST"><Say voice="alice">${spoken} Press 1 to acknowledge this emergency alert.</Say></Gather><Say voice="alice">${spoken}</Say></Response>`
      : `<?xml version="1.0" encoding="UTF-8"?><Response><Say voice="alice">${spoken}</Say><Pause length="1"/><Say voice="alice">${spoken}</Say></Response>`;

    const form = new URLSearchParams();
    form.set('To', params.toE164);
    form.set('From', fromNumber);
    form.set('Twiml', twiml);
    if (params.statusCallbackUrl) {
      form.set('StatusCallback', params.statusCallbackUrl);
      form.append('StatusCallbackEvent', 'initiated');
      form.append('StatusCallbackEvent', 'ringing');
      form.append('StatusCallbackEvent', 'answered');
      form.append('StatusCallbackEvent', 'completed');
    }

    try {
      const endpoint = `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}/Calls.json`;
      let response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          Authorization: this.getAuthHeader(),
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(8000),
      });

      let json = (await response.json().catch(() => ({}))) as Record<string, unknown>;

      // Some Twilio trial accounts disallow inline Twiml / StatusCallbackEvent parameters.
      // Retry with minimal standard (To, From, Url) pointing to our TwiML webhook endpoint.
      if (
        response.status === 400 &&
        typeof json.message === 'string' &&
        json.message.toLowerCase().includes('trial accounts') &&
        params.statusCallbackUrl
      ) {
        const origin = new URL(params.statusCallbackUrl).origin;
        const minimalForm = new URLSearchParams();
        minimalForm.set('To', params.toE164);
        minimalForm.set('From', fromNumber);
        minimalForm.set(
          'Url',
          `${origin}/api/webhooks/twilio-twiml?session_id=${encodeURIComponent(params.sessionId)}`
        );

        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            Authorization: this.getAuthHeader(),
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: minimalForm.toString(),
          signal: AbortSignal.timeout(8000),
        });
        json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      }

      if (!response.ok) {
        return {
          provider: this.name,
          providerMessageId: null,
          deliveryStatus: 'failed',
          providerRawStatus: null,
          httpStatus: response.status,
          errorCode: json.code ? String(json.code) : `HTTP_${response.status}`,
          errorMessage: typeof json.message === 'string' ? json.message : 'Twilio Voice request failed.',
          isTransientFailure: isTransientHttpStatus(response.status),
        };
      }

      const rawStatus = typeof json.status === 'string' ? json.status : 'queued';
      return {
        provider: this.name,
        providerMessageId: typeof json.sid === 'string' ? json.sid : null,
        deliveryStatus: 'submitted',
        providerRawStatus: rawStatus,
        httpStatus: response.status,
        errorCode: null,
        errorMessage: null,
        isTransientFailure: false,
      };
    } catch (err) {
      return {
        provider: this.name,
        providerMessageId: null,
        deliveryStatus: 'failed',
        providerRawStatus: null,
        httpStatus: null,
        errorCode: 'NETWORK_ERROR',
        errorMessage: err instanceof Error ? err.message : 'Network error calling Twilio Voice API.',
        isTransientFailure: true,
      };
    }
  }

  verifyWebhookSignature(params: {
    url: string;
    rawBody: string;
    formParams: Record<string, string>;
    headers: Headers;
  }): boolean {
    const authToken = process.env.TWILIO_AUTH_TOKEN?.trim();
    const signature = params.headers.get('x-twilio-signature');
    if (!authToken || !signature) {
      return false;
    }

    const sortedKeys = Object.keys(params.formParams).sort();
    let dataToSign = params.url;
    for (const key of sortedKeys) {
      dataToSign += key + params.formParams[key];
    }

    const expected = crypto
      .createHmac('sha1', authToken)
      .update(dataToSign, 'utf8')
      .digest('base64');

    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    if (a.length !== b.length) {
      return false;
    }
    return crypto.timingSafeEqual(a, b);
  }

  parseWebhookEvent(params: {
    url: URL;
    formParams: Record<string, string>;
    jsonBody: Record<string, unknown> | null;
  }): NormalizedTelephonyWebhookEvent {
    const f = params.formParams;
    const rawStatus = f.CallStatus ?? f.MessageStatus ?? f.SmsStatus ?? null;
    const isVoice = Boolean(f.CallSid || f.CallStatus || f.Digits);
    const channel: 'sms' | 'voice' = isVoice ? 'voice' : 'sms';
    const providerMessageId = f.CallSid ?? f.MessageSid ?? f.SmsSid ?? null;
    const dtmfDigit = f.Digits ?? null;
    const sessionId = params.url.searchParams.get('session_id');
    const eventSeq = f.SequenceNumber ?? rawStatus ?? (dtmfDigit ? `dtmf-${dtmfDigit}` : 'event');

    const unansweredOrFailed =
      isVoice &&
      ['busy', 'no-answer', 'failed', 'canceled'].includes((rawStatus ?? '').toLowerCase());

    return {
      provider: this.name,
      providerEventId: `${providerMessageId ?? 'unknown'}:${eventSeq}`,
      eventType: dtmfDigit ? 'voice.dtmf' : `${channel}.${rawStatus ?? 'status'}`,
      channel,
      providerMessageId,
      deliveryStatus: mapTwilioStatus(rawStatus),
      rawStatus,
      sessionId,
      dtmfDigit,
      isUnansweredOrFailedCall: unansweredOrFailed,
      payload: f,
    };
  }
}
