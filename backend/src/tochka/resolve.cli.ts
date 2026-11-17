import { pathToFileURL } from 'node:url';

import { loadConfig } from '../config.js';
import { createDatabase } from '../db/database.js';
import { TochkaPaymentRepository } from './tochka-payment.repository.js';

interface ResolveArguments {
  customerCode: string;
  paymentId: string;
  confirmWorkflowId?: string;
  retryWorkflow: boolean;
  acknowledgeDuplicateRisk: boolean;
}

function readValue(arguments_: string[], name: string) {
  const index = arguments_.indexOf(name);
  const value = index === -1 ? undefined : arguments_[index + 1];
  return value && !value.startsWith('--') ? value : undefined;
}

export function parseResolveArguments(arguments_: string[]): ResolveArguments {
  const customerCode = readValue(arguments_, '--customer-code');
  const paymentId = readValue(arguments_, '--payment-id');
  const confirmWorkflowId = readValue(arguments_, '--confirm-workflow-id');
  const retryWorkflow = arguments_.includes('--retry-workflow');
  const acknowledgeDuplicateRisk = arguments_.includes('--acknowledge-duplicate-risk');

  if (!customerCode || !paymentId) {
    throw new Error('--customer-code and --payment-id are required.');
  }
  if (Boolean(confirmWorkflowId) === retryWorkflow) {
    throw new Error('Choose either --confirm-workflow-id or --retry-workflow.');
  }
  if (retryWorkflow && !acknowledgeDuplicateRisk) {
    throw new Error('--retry-workflow requires --acknowledge-duplicate-risk.');
  }

  return {
    customerCode,
    paymentId,
    confirmWorkflowId,
    retryWorkflow,
    acknowledgeDuplicateRisk,
  };
}

async function main() {
  const arguments_ = parseResolveArguments(process.argv.slice(2));
  const database = createDatabase(loadConfig());
  const repository = new TochkaPaymentRepository(database.db);

  try {
    const updated = arguments_.confirmWorkflowId
      ? await repository.confirmWorkflow(
          arguments_.customerCode,
          arguments_.paymentId,
          arguments_.confirmWorkflowId,
        )
      : await repository.retryWorkflow(arguments_.customerCode, arguments_.paymentId);

    if (!updated) {
      throw new Error('No matching needs_review payment can be resolved with this operation.');
    }
    process.stdout.write(
      arguments_.confirmWorkflowId
        ? 'Workflow confirmation recorded.\n'
        : 'Payment returned to the workflow queue.\n',
    );
  } finally {
    await database.close();
  }
}

const entrypoint = process.argv[1];
if (entrypoint !== undefined && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : 'Resolution failed.'}\n`);
    process.exitCode = 1;
  });
}
