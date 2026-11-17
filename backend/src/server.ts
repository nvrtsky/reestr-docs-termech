import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { createDatabase } from './db/database.js';
import { logger } from './logger.js';
import {
  TOCHKA_ENTITY_TYPE_ID,
  TOCHKA_WORKFLOW_TEMPLATE_ID,
} from './tochka/bitrix-fields.js';
import { TochkaBitrixItemService } from './tochka/bitrix-item.service.js';
import { TochkaBitrixNotificationService } from './tochka/bitrix-notification.service.js';
import { BitrixWebhookClient } from './tochka/bitrix-webhook-client.js';
import { extractInvoiceNumbers } from './tochka/invoice-numbers.js';
import { TochkaBitrixSetupService } from './tochka/setup-bitrix.js';
import { TochkaRawDataRetention } from './tochka/retention.js';
import { TochkaPaymentRepository } from './tochka/tochka-payment.repository.js';
import { TochkaWorker } from './tochka/worker.js';
import { TochkaWorkflowService } from './tochka/workflow.service.js';

const config = loadConfig();
const database = createDatabase(config);
const tochkaRepository = new TochkaPaymentRepository(database.db);
const tochkaRetention = new TochkaRawDataRetention(tochkaRepository);
let tochkaWorker: TochkaWorker | undefined;

if (config.TOCHKA_WORKER_ENABLED && config.BITRIX_SERVICE_WEBHOOK_URL) {
  const bitrix = new BitrixWebhookClient({
    webhookUrl: config.BITRIX_SERVICE_WEBHOOK_URL,
    allowedDomains: config.BITRIX_ALLOWED_DOMAINS,
    timeoutMs: config.BITRIX_REQUEST_TIMEOUT_MS,
  });
  const setup = new TochkaBitrixSetupService(bitrix);

  tochkaWorker = new TochkaWorker({
    repository: tochkaRepository,
    itemService: new TochkaBitrixItemService(bitrix, extractInvoiceNumbers),
    workflowService: new TochkaWorkflowService(bitrix),
    notificationService: new TochkaBitrixNotificationService(bitrix),
    preflight: async () => {
      if (
        config.TOCHKA_BITRIX_ENTITY_TYPE_ID !== TOCHKA_ENTITY_TYPE_ID
        || config.TOCHKA_BITRIX_WORKFLOW_TEMPLATE_ID !== TOCHKA_WORKFLOW_TEMPLATE_ID
      ) {
        throw Object.assign(new Error('Configured Tochka Bitrix24 IDs are unsupported.'), {
          code: 'tochka_bitrix_id_mismatch',
          retryable: false,
        });
      }
      await setup.preflight(bitrix);
    },
  });
}

const app = createApp({
  config,
  database: database.db,
  tochkaPaymentRepository: tochkaRepository,
  readinessCheck: async () => {
    await database.checkConnection();
    tochkaWorker?.assertReady();
  },
});

const server = app.listen(config.API_PORT, config.API_HOST, () => {
  logger.info(
    { host: config.API_HOST, port: config.API_PORT },
    'Registry API is listening',
  );
});

const workerStartup = tochkaWorker?.start();
tochkaRetention.start();
let shutdownStarted = false;

async function shutdown(signal: string) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  logger.info({ signal }, 'Shutting down registry API');

  const serverClosed = new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) reject(error);
      else resolve();
    });
  });

  try {
    await tochkaWorker?.stop();
    await tochkaRetention.stop();
    await workerStartup;
    await serverClosed;
    await database.close();
    logger.info({ signal }, 'Registry API stopped');
  } catch {
    logger.error({ signal }, 'Registry API shutdown failed');
    await database.close().catch(() => undefined);
    process.exitCode = 1;
  }
}

process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
