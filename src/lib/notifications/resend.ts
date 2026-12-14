import 'server-only';
import type { ProviderSendResult } from '@/lib/telephony/types';

export async function sendResendEmail(params: {
  toEmail: string;
  subject: string;
  text: string;
  html: string;
  sessionId: string;
  outboxId: string;
}): Promise<ProviderSendResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  const fromEmail = process.env.RESEND_FROM_EMAIL?.trim() || 'SafeLink <onboarding@resend.dev>';

  if (!apiKey) {
    return {
      provider: 'resend',
      providerMessageId: null,
      deliveryStatus: 'failed',
      providerRawStatus: null,
      httpStatus: null,
      errorCode: 'PROVIDER_NOT_CONFIGURED',
      errorMessage: 'RESEND_API_KEY is not configured.',
      isTransientFailure: false,
    };
  }

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': `${params.outboxId}:${Date.now()}`,
      },
      body: JSON.stringify({
        from: fromEmail,
        to: [params.toEmail],
        subject: params.subject,
        text: params.text,
        html: params.html,
        tags: [
          { name: 'session_id', value: params.sessionId },
          { name: 'outbox_id', value: params.outboxId },
        ],
      }),
      signal: AbortSignal.timeout(8000),
    });

    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) {
      return {
        provider: 'resend',
        providerMessageId: null,
        deliveryStatus: 'failed',
        providerRawStatus: null,
        httpStatus: response.status,
        errorCode: typeof json.name === 'string' ? json.name : `HTTP_${response.status}`,
        errorMessage: typeof json.message === 'string' ? json.message : 'Resend API request failed.',
        isTransientFailure: response.status === 429 || response.status >= 500,
      };
    }

    // Resend 200/202 means accepted for delivery; webhook confirms actual delivery
    return {
      provider: 'resend',
      providerMessageId: typeof json.id === 'string' ? json.id : null,
      deliveryStatus: 'accepted',
      providerRawStatus: 'accepted',
      httpStatus: response.status,
      errorCode: null,
      errorMessage: null,
      isTransientFailure: false,
    };
  } catch (err) {
    return {
      provider: 'resend',
      providerMessageId: null,
      deliveryStatus: 'failed',
      providerRawStatus: null,
      httpStatus: null,
      errorCode: 'NETWORK_ERROR',
      errorMessage: err instanceof Error ? err.message : 'Network error calling Resend API.',
      isTransientFailure: true,
    };
  }
}
