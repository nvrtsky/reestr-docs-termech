import express, { type NextFunction, type Request, type Response } from 'express';
import { ZodError } from 'zod';

import { logger } from '../logger.js';
import { canonicalJsonSha256, sha256Hex } from './canonical-json.js';
import {
  TochkaJwtVerificationError,
  type TochkaJwtVerifier,
} from './jwt-verifier.js';
import {
  isAllowedTochkaRecipient,
  normalizeTochkaIncomingPayment,
  parseTochkaIncomingPaymentPayload,
  parseTochkaWebhookDiscriminator,
  type TochkaAllowedRecipients,
} from './payload.js';
import { TochkaPaymentRepository } from './tochka-payment.repository.js';

interface TochkaEventsRouterDependencies {
  allowedRecipients: TochkaAllowedRecipients;
  repository: Pick<TochkaPaymentRepository, 'ingest'>;
  verifier: Pick<TochkaJwtVerifier, 'verify'>;
}

export function createTochkaEventsRouter({
  allowedRecipients,
  repository,
  verifier,
}: TochkaEventsRouterDependencies) {
  const router = express.Router();

  router.post(
    '/',
    requireTextPlain,
    express.text({ type: 'text/plain', limit: '16kb' }),
    async (request, response) => {
      if (typeof request.body !== 'string') {
        response.status(400).json({
          error: { code: 'invalid_webhook', message: 'Expected a compact JWT string.' },
        });
        return;
      }

      let verifiedPayload: Record<string, unknown>;
      try {
        const verified = await verifier.verify(request.body);
        verifiedPayload = verified.payload as Record<string, unknown>;
      } catch (error) {
        if (error instanceof TochkaJwtVerificationError) {
          const status = error.code === 'key_unavailable'
            ? 503
            : error.code === 'invalid_signature'
              ? 401
              : 400;
          response.status(status).json({
            error: { code: error.code, message: 'The Tochka webhook could not be verified.' },
          });
          return;
        }
        logger.error({ error: safeError(error) }, 'Tochka signature verification failed');
        response.status(503).json({
          error: { code: 'verification_unavailable', message: 'Webhook verification is unavailable.' },
        });
        return;
      }

      try {
        const discriminator = parseTochkaWebhookDiscriminator(verifiedPayload);
        if (discriminator.webhookType !== 'incomingPayment') {
          response.status(200).json({ status: 'ignored' });
          return;
        }

        const parsed = parseTochkaIncomingPaymentPayload(verifiedPayload);
        if (!isAllowedTochkaRecipient(
          parsed.customerCode,
          parsed.SideRecipient.account,
          allowedRecipients,
        )) {
          response.status(200).json({ status: 'ignored' });
          return;
        }

        const result = await repository.ingest({
          rawJwt: request.body,
          sourcePayload: parsed,
          rawJwtSha256: sha256Hex(request.body),
          payloadSha256: canonicalJsonSha256(verifiedPayload),
          normalizedPayload: normalizeTochkaIncomingPayment(parsed),
        });
        response.status(200).json({ status: result.status });
      } catch (error) {
        if (error instanceof ZodError) {
          response.status(400).json({
            error: { code: 'invalid_payload', message: 'The signed Tochka payload is invalid.' },
          });
          return;
        }
        logger.error({ error: safeError(error) }, 'Could not store a Tochka webhook');
        response.status(503).json({
          error: { code: 'inbox_unavailable', message: 'The payment inbox is unavailable.' },
        });
      }
    },
  );

  return router;
}

function requireTextPlain(request: Request, response: Response, next: NextFunction) {
  if (!request.is('text/plain')) {
    response.status(415).json({
      error: { code: 'unsupported_media_type', message: 'Expected Content-Type: text/plain.' },
    });
    return;
  }
  next();
}

function safeError(error: unknown) {
  if (error && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && /^[a-z0-9_.:-]{1,120}$/i.test(code)) {
      return { code };
    }
  }
  return { code: 'unknown_error' };
}
