import type { BitrixWebhookApi } from './bitrix-webhook-client.js';

export class TochkaBitrixNotificationResponseError extends Error {
  readonly name = 'TochkaBitrixNotificationResponseError';
  readonly code = 'tochka_bitrix_notification_rejected';
  readonly retryable = true;
}

export class TochkaBitrixNotificationService {
  constructor(private readonly bitrix: BitrixWebhookApi) {}

  async notify(message: string): Promise<number> {
    const normalizedMessage = message.trim();
    if (!normalizedMessage) {
      throw new TochkaBitrixNotificationResponseError('Bitrix24 notification is invalid.');
    }
    const result = await this.bitrix.call<unknown>('im.notify.system.add', {
      USER_ID: this.bitrix.userId,
      MESSAGE: normalizedMessage,
      MESSAGE_OUT: normalizedMessage.replace(/\[\/?[A-Z]+(?:=[^\]]+)?\]/gi, ''),
    });
    const notificationId = typeof result === 'number' ? result : Number(result);
    if (!Number.isSafeInteger(notificationId) || notificationId <= 0) {
      throw new TochkaBitrixNotificationResponseError(
        'Bitrix24 did not confirm notification delivery.',
      );
    }
    return notificationId;
  }
}
