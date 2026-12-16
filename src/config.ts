export interface AppConfig {
  port: number;
  supabaseUrl: string | null;
  supabasePublishableKey: string | null;
  allowedOrigin: string;
  supabaseServiceRoleKey?: string | null;
  misticPayClientId?: string | null;
  misticPayClientSecret?: string | null;
  misticPayApiBase?: string | null;
  credentialsEncryptionKey?: string | null;
  xpayApiBaseUrl?: string | null;
  xpayWebhookSecret?: string | null;
}
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const rawPort = Number(env.PORT ?? 4000);
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort <= 65535 ? rawPort : 4000;
  const url = env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL ?? null;
  const key = env.SUPABASE_PUBLISHABLE_KEY ?? env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? null;
  return {
    port,
    supabaseUrl: url ? url.replace(/\/$/, "") : null,
    supabasePublishableKey: key,
    allowedOrigin: env.MBWAY_APP_ORIGIN ?? "http://localhost:3000",
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY ?? null,
    misticPayClientId: env.MISTIC_PAY_CLIENT_ID ?? env.MISTIC_PAY_ACCESS_CLIENT_ID ?? null,
    misticPayClientSecret: env.MISTIC_PAY_CLIENT_SECRET ?? env.MISTIC_PAY_ACCESS_CLIENT_SECRET ?? null,
    misticPayApiBase: (env.MISTIC_PAY_API_BASE ?? "https://api.misticpay.com/api").replace(/\/$/, ""),
    credentialsEncryptionKey: env.MBWAY_CREDENTIALS_ENCRYPTION_KEY ?? null,
    xpayApiBaseUrl: (env.XPAY_API_BASE_URL ?? "https://api.xpay.expert").replace(/\/$/, ""),
    xpayWebhookSecret: env.MBWAY_XPAY_WEBHOOK_SECRET ?? null,
  };
}
export function hasSupabaseConfig(config: AppConfig): boolean {
  return Boolean(config.supabaseUrl && config.supabasePublishableKey);
}
