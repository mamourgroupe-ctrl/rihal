import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { join } from 'node:path';
import { z } from 'zod';
import { AuthModule } from './auth/auth.module';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { DatabaseModule } from './database/database.module';
import { DomainModule } from './domain/domain.module';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(4000),
  DATABASE_URL: z.string().url().optional(),
  DIRECT_URL: z.string().url().optional(),
  REDIS_URL: z.string().url().optional(),
  AUTH_SECRET: z
    .string()
    .min(32)
    .refine(
      (secret) => !secret.toLowerCase().includes('change-me-in-production'),
      'Replace the example secret with a private value',
    ),
  AUTH_URL: z.string().url().optional(),
  SMTP_URL: z
    .string()
    .url()
    .refine((url) => url.startsWith('smtp://') || url.startsWith('smtps://'))
    .optional(),
  SMTP_FROM: z.string().min(3).optional(),
  // Private Cloudflare R2 document storage (ADR-0007). All optional in
  // development/test (in-memory mock provider); partial configuration fails
  // startup in every environment and full configuration is required in
  // production. See object-storage.config.ts for the selection rules.
  R2_ACCOUNT_ID: z.string().trim().min(1).optional(),
  R2_ACCESS_KEY_ID: z.string().trim().min(1).optional(),
  R2_SECRET_ACCESS_KEY: z.string().trim().min(1).optional(),
  R2_BUCKET_NAME: z.string().trim().min(1).optional(),
  R2_BUCKET: z.string().trim().min(1).optional(),
  R2_ENDPOINT: z.string().trim().url().optional(),
  R2_REGION: z.enum(['auto']).optional(),
  R2_PRESIGNED_URL_TTL_SECONDS: z.coerce.number().int().min(1).max(900).default(300),
  R2_UPLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(1).max(3600).default(900),
  R2_REQUEST_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  DOCUMENT_MAX_FILE_SIZE_BYTES: z.coerce.number().int().min(1).max(1024 * 1024 * 1024).default(10 * 1024 * 1024),
}).superRefine((config, context) => {
  const bucketConfigured = config.R2_BUCKET_NAME ?? config.R2_BUCKET;
  const anyStorageConfigured = Boolean(
    config.R2_ACCOUNT_ID ||
      config.R2_ACCESS_KEY_ID ||
      config.R2_SECRET_ACCESS_KEY ||
      bucketConfigured ||
      config.R2_ENDPOINT,
  );
  if (anyStorageConfigured && (!config.R2_ACCESS_KEY_ID || !config.R2_SECRET_ACCESS_KEY || !bucketConfigured)) {
    context.addIssue({
      code: 'custom',
      path: ['R2_ACCESS_KEY_ID'],
      message: 'R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY and R2_BUCKET_NAME are all required when storage is configured',
    });
  }
  if (anyStorageConfigured && !config.R2_ENDPOINT && !config.R2_ACCOUNT_ID) {
    context.addIssue({
      code: 'custom',
      path: ['R2_ENDPOINT'],
      message: 'R2_ENDPOINT or R2_ACCOUNT_ID is required when storage is configured',
    });
  }
  if (
    config.NODE_ENV === 'production' &&
    (!config.R2_ACCESS_KEY_ID || !config.R2_SECRET_ACCESS_KEY || !bucketConfigured)
  ) {
    context.addIssue({
      code: 'custom',
      path: ['R2_BUCKET_NAME'],
      message: 'Private Cloudflare R2 document storage is required in production',
    });
  }
  if (config.NODE_ENV === 'production' && !config.AUTH_URL) {
    context.addIssue({ code: 'custom', path: ['AUTH_URL'], message: 'Required in production' });
  }
  if (config.NODE_ENV === 'production' && config.AUTH_URL && !config.AUTH_URL.startsWith('https://')) {
    context.addIssue({ code: 'custom', path: ['AUTH_URL'], message: 'Must use HTTPS in production' });
  }
  if (config.NODE_ENV === 'production' && !config.SMTP_URL) {
    context.addIssue({ code: 'custom', path: ['SMTP_URL'], message: 'Required in production for account recovery' });
  }
  if (config.NODE_ENV === 'production' && !config.SMTP_FROM) {
    context.addIssue({ code: 'custom', path: ['SMTP_FROM'], message: 'Required in production for account recovery' });
  }
});

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: join(__dirname, '../../.env'),
      validate: (config) => {
        const result = envSchema.safeParse(config);
        if (!result.success) {
          const issues = result.error.issues
            .map(({ path, message }) => `${path.join('.')}: ${message}`)
            .join('; ');
          throw new Error(`Invalid environment configuration: ${issues}`);
        }
        return result.data;
      },
    }),
    DatabaseModule,
    DomainModule,
    AuthModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
