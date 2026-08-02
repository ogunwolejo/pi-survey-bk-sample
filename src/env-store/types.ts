export enum AppEnv {
  LOCAL = "local",
  DEVELOPMENT = "development",
  STAGING = "staging",
  PRODUCTION = "production",
  TEST = "test",
}

export enum DcsEnv {
  DEV = "dev",
  STAGING = "staging",
  PROD = "production",
}

export const OPTIONAL_ENVS: (keyof EnvStore)[] = [
  "PORT",
  "DB_HOST",
  "DB_PORT",
  "DB_USERNAME",
  "DB_PASSWORD",
  "DB_NAME",
  "REDIS_HOST",
  "REDIS_PORT",
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "RESEND_API_KEY",
  "GMAIL_SMTP_USER",
  "GMAIL_SMTP_APP_PASSWORD",
  "GMAIL_SMTP_FROM_EMAIL",
  "GMAIL_SMTP_FROM_NAME",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "BOOTSTRAP_MODE",
  "GOOGLE_MAPS_API_KEY",
  "MOBILE_SCHEME",
  "SENTRY_DSN",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
];

export interface EnvStore {
  NODE_ENV: string;

  DATABASE_URL: string;
  REDIS_URL: string;

  DB_HOST: string;
  DB_PORT: string;
  DB_USERNAME: string;
  DB_PASSWORD: string;
  DB_NAME: string;

  REDIS_HOST: string;
  REDIS_PORT: string;

  JWT_SECRET: string;
  JWT_EXPIRY: string;
  REFRESH_TOKEN_EXPIRY: string;

  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  SUPABASE_STORAGE_BUCKET: string;

  RESEND_API_KEY: string;
  RESEND_FROM_EMAIL: string;
  RESEND_FROM_NAME: string;
  GMAIL_SMTP_USER: string;
  GMAIL_SMTP_APP_PASSWORD: string;
  GMAIL_SMTP_FROM_EMAIL: string;
  GMAIL_SMTP_FROM_NAME: string;

  STRIPE_SECRET_KEY: string;
  STRIPE_WEBHOOK_SECRET: string;

  /** `testing` permits one account to represent duplicate bootstrap entries. */
  BOOTSTRAP_MODE: string;

  GOOGLE_MAPS_API_KEY: string;

  FRONTEND_URL: string;
  MOBILE_SCHEME: string;

  PORT: string;


  SENTRY_DSN: string;

  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  VAPID_SUBJECT: string;
}
