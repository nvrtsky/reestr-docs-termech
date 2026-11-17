import { z } from 'zod';

import { parseTochkaAllowedRecipientsJson } from './tochka/payload.js';

const optionalUrl = z.preprocess(
  (value) => value === '' ? undefined : value,
  z.string().url().optional(),
);

const tochkaAllowedRecipientsSchema = z
  .string()
  .default('{}')
  .transform((value, context): Record<string, string[]> => {
    try {
      return parseTochkaAllowedRecipientsJson(value);
    } catch {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        fatal: true,
        message: 'TOCHKA_ALLOWED_RECIPIENTS_JSON must map customerCode values to account arrays.',
      });
      return z.NEVER;
    }
  });

const environmentSchema = z.object({
  KP_BASIS_APP_ID: z.preprocess(v => v === '' ? undefined : v, z.string().regex(/^[1-9]\d*$/).optional()),
  KP_BASIS_PORTAL: z.preprocess(v => v === '' ? undefined : v, z.string().regex(/^[a-z0-9.-]+$/).optional()),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  API_HOST: z.string().min(1).default('127.0.0.1'),
  API_PORT: z.coerce.number().int().positive().default(3001),
  WEB_ORIGIN: z.string().url().default('http://127.0.0.1:4173'),
  DATABASE_URL: z
    .string()
    .min(1)
    .default('postgresql://registry:registry@127.0.0.1:55432/registry'),
  DEVELOPMENT_PORTAL_URL: z
    .string()
    .url()
    .default('https://thermech.bitrix24.ru'),
  DEVELOPMENT_USER_ID: z.coerce.number().int().positive().default(1),
  DEVELOPMENT_ROLE: z.string().min(1).default('admin'),
  BITRIX_ALLOWED_DOMAINS: z
    .string()
    .default('thermech.bitrix24.ru')
    .transform((value) => value.split(',').map((domain) => domain.trim()).filter(Boolean)),
  BITRIX_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(1000).max(30000).default(10000),
  BITRIX_UPLOAD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .min(10000)
    .max(3600000)
    .default(600000),
  BITRIX_EVENT_APPLICATION_TOKEN: z.preprocess(
    (value) => value === '' ? undefined : value,
    z.string().min(16).optional(),
  ),
  BITRIX_SERVICE_WEBHOOK_URL: optionalUrl,
  KP_BASIS_INTEGRATION_KEY: z.preprocess(value=>value===''?undefined:value,z.string().min(32).optional()),
  TOCHKA_ALLOWED_RECIPIENTS_JSON: tochkaAllowedRecipientsSchema,
  TOCHKA_WORKER_ENABLED: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  TOCHKA_BITRIX_ENTITY_TYPE_ID: z.coerce
    .number()
    .int()
    .refine((value) => value === 1042, 'Only Bitrix entity type 1042 is supported.')
    .default(1042),
  TOCHKA_BITRIX_WORKFLOW_TEMPLATE_ID: z.coerce
    .number()
    .int()
    .refine((value) => value === 394, 'Only Bitrix workflow template 394 is supported.')
    .default(394),
}).superRefine((config, context) => {
  if (config.TOCHKA_WORKER_ENABLED && !config.BITRIX_SERVICE_WEBHOOK_URL) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['BITRIX_SERVICE_WEBHOOK_URL'],
      message: 'BITRIX_SERVICE_WEBHOOK_URL is required when the Tochka worker is enabled.',
    });
  }
  if (
    config.TOCHKA_WORKER_ENABLED
    && Object.keys(config.TOCHKA_ALLOWED_RECIPIENTS_JSON).length === 0
  ) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['TOCHKA_ALLOWED_RECIPIENTS_JSON'],
      message: 'A non-empty recipient allowlist is required when the Tochka worker is enabled.',
    });
  }
});

export type AppConfig = z.infer<typeof environmentSchema>;

export function loadConfig(environment = process.env): AppConfig {
  return environmentSchema.parse(environment);
}
