import { pathToFileURL } from 'node:url';

import { loadConfig } from '../config.js';
import { BitrixWebhookClient } from './bitrix-webhook-client.js';
import { TochkaBitrixSetupService } from './setup-bitrix.js';

export async function runSetupBitrixCli(environment = process.env): Promise<void> {
  const config = loadConfig(environment);
  const setupWebhookUrl = environment.BITRIX_SETUP_WEBHOOK_URL?.trim();
  const runtimeWebhookUrl = config.BITRIX_SERVICE_WEBHOOK_URL;
  if (!setupWebhookUrl) {
    throw new Error('BITRIX_SETUP_WEBHOOK_URL is required for the one-time setup.');
  }
  if (!runtimeWebhookUrl) {
    throw new Error('BITRIX_SERVICE_WEBHOOK_URL is required for preflight.');
  }

  const sharedOptions = {
    allowedDomains: config.BITRIX_ALLOWED_DOMAINS,
    timeoutMs: config.BITRIX_REQUEST_TIMEOUT_MS,
  } as const;
  const setupBitrix = new BitrixWebhookClient({
    ...sharedOptions,
    webhookUrl: setupWebhookUrl,
  });
  const runtimeBitrix = new BitrixWebhookClient({
    ...sharedOptions,
    webhookUrl: runtimeWebhookUrl,
  });
  const setup = new TochkaBitrixSetupService(setupBitrix);

  const fields = await setup.provisionFields();
  const preflight = await setup.preflight(runtimeBitrix);
  process.stdout.write(
    `Bitrix fields ready: ${fields.created.length} created, ${fields.existing.length} existing.\n`,
  );
  process.stdout.write(
    `Preflight passed for entity ${preflight.entityTypeId}, workflow ${preflight.workflowTemplateId}, runtime user ${preflight.runtimeUserId}.\n`,
  );
}

function isMainModule() {
  const entrypoint = process.argv[1];
  return entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href;
}

if (isMainModule()) {
  runSetupBitrixCli().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Bitrix setup failed.';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
