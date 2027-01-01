/**
 * Audit remediation — refuse to boot a production process on missing or
 * placeholder secrets.
 *
 * Every secret used to default to "" (or to whatever the local compose
 * file carried), so a production container with a forgotten env var
 * started happily: an empty JWT secret signs tokens anyone can forge, and
 * a well-known credential-encryption key encrypts nothing. Failing at boot
 * turns a silent, exploitable misconfiguration into a loud deploy error.
 *
 * Only enforced when NODE_ENV=production. The local docker-compose stack
 * runs production builds with throwaway dev secrets on purpose and opts
 * out with ALLOW_INSECURE_DEV_SECRETS=true — a flag that must never be set
 * on a real deployment.
 *
 * Never logs or returns a secret's value: problems name the variable only.
 */
export type ProductionSecretRequirement = "jwt" | "credentialEncryptionKey" | "database" | "storage";

const PLACEHOLDER = /(dev-only|do-not-use|changeme|change-me|example|placeholder|password|secret123)/i;
export const MIN_JWT_SECRET_LENGTH = 32;

function isRepeatedCharacter(value: string): boolean {
  return value.length > 0 && new Set(value).size === 1;
}

export function findInsecureProductionSecrets(
  env: Record<string, string | undefined>,
  required: readonly ProductionSecretRequirement[],
): string[] {
  if (env.NODE_ENV !== "production" || env.ALLOW_INSECURE_DEV_SECRETS === "true") return [];
  const problems: string[] = [];

  if (required.includes("jwt")) {
    const secret = env.JWT_ACCESS_SECRET ?? "";
    if (secret.length === 0) problems.push("JWT_ACCESS_SECRET is not set.");
    else if (secret.length < MIN_JWT_SECRET_LENGTH) problems.push(`JWT_ACCESS_SECRET is shorter than ${MIN_JWT_SECRET_LENGTH} characters.`);
    else if (PLACEHOLDER.test(secret) || isRepeatedCharacter(secret)) problems.push("JWT_ACCESS_SECRET looks like a development placeholder.");
  }

  if (required.includes("credentialEncryptionKey")) {
    // Optional feature: only validated when configured. Its own format
    // (64 hex chars) is checked where it is used; this catches the
    // "valid format, zero entropy" case a format check cannot.
    const key = env.PUBLISHING_CREDENTIAL_ENCRYPTION_KEY ?? "";
    if (key.length > 0 && (isRepeatedCharacter(key) || new Set(key.toLowerCase()).size < 8)) {
      problems.push("PUBLISHING_CREDENTIAL_ENCRYPTION_KEY is a low-entropy / placeholder key.");
    }
  }

  if (required.includes("database") && !(env.DATABASE_URL ?? "")) problems.push("DATABASE_URL is not set.");

  if (required.includes("storage")) {
    if (!(env.STORAGE_ACCESS_KEY ?? "")) problems.push("STORAGE_ACCESS_KEY is not set.");
    if (!(env.STORAGE_SECRET_KEY ?? "")) problems.push("STORAGE_SECRET_KEY is not set.");
  }

  return problems;
}

/** Throws (naming variables only, never values) when a production process has unusable secrets. */
export function assertProductionSecrets(
  env: Record<string, string | undefined>,
  required: readonly ProductionSecretRequirement[],
): void {
  const problems = findInsecureProductionSecrets(env, required);
  if (problems.length > 0) {
    throw new Error(`Refusing to start in production with insecure configuration:\n - ${problems.join("\n - ")}`);
  }
}

/**
 * Audit remediation (re-audit) — NON-FATAL production configuration
 * warnings.
 *
 * The fatal check above is deliberately narrow, and it has gaps: the
 * DATABASE_URL and STORAGE_* keys only have to be non-empty (so the
 * credentials published in docker/docker-compose.yml pass), an unset
 * PUBLISHING_CREDENTIAL_ENCRYPTION_KEY passes silently, and the mail and
 * Redis settings are not looked at. Turning those into new fatal
 * conditions would make an existing deployment refuse to boot on its next
 * restart — a worse outcome than the gap. They are reported here instead,
 * for the caller to LOG; nothing in this function throws.
 *
 * Same scope rules as the fatal check: production only, skipped by the
 * explicit ALLOW_INSECURE_DEV_SECRETS=true opt-out (the local compose
 * stack, where these values are the expected ones). Same secrecy rule:
 * a warning names the variable, never its value.
 */
export type ProductionConfigCheck = ProductionSecretRequirement | "email" | "redis";

/** The literal development credentials committed in docker/docker-compose.yml. Public knowledge — never acceptable on a real deployment. */
const COMPOSE_DEV_STORAGE_ACCESS_KEY = "myev_minio_admin";
const COMPOSE_DEV_STORAGE_SECRET_KEY = "myev_minio_dev_password";
const COMPOSE_DEV_DATABASE_PASSWORD = "myev_dev_password";

function databaseUrlPassword(databaseUrl: string): string | null {
  try {
    return decodeURIComponent(new URL(databaseUrl).password);
  } catch {
    return null;
  }
}

export function findProductionConfigWarnings(
  env: Record<string, string | undefined>,
  checks: readonly ProductionConfigCheck[],
): string[] {
  if (env.NODE_ENV !== "production" || env.ALLOW_INSECURE_DEV_SECRETS === "true") return [];
  const warnings: string[] = [];

  if (checks.includes("database") && databaseUrlPassword(env.DATABASE_URL ?? "") === COMPOSE_DEV_DATABASE_PASSWORD) {
    warnings.push("DATABASE_URL uses the development database password published in docker-compose.yml. Rotate it.");
  }

  if (checks.includes("storage")) {
    if (!(env.STORAGE_ACCESS_KEY ?? "") || !(env.STORAGE_SECRET_KEY ?? "")) {
      warnings.push("STORAGE_ACCESS_KEY / STORAGE_SECRET_KEY are not set: object storage reads and writes will fail.");
    }
    if (env.STORAGE_ACCESS_KEY === COMPOSE_DEV_STORAGE_ACCESS_KEY) {
      warnings.push("STORAGE_ACCESS_KEY is the development access key published in docker-compose.yml. Rotate it.");
    }
    if (env.STORAGE_SECRET_KEY === COMPOSE_DEV_STORAGE_SECRET_KEY) {
      warnings.push("STORAGE_SECRET_KEY is the development secret key published in docker-compose.yml. Rotate it.");
    }
  }

  if (checks.includes("credentialEncryptionKey") && !(env.PUBLISHING_CREDENTIAL_ENCRYPTION_KEY ?? "")) {
    warnings.push("PUBLISHING_CREDENTIAL_ENCRYPTION_KEY is not set: publishing channel credentials cannot be stored or used.");
  }

  if (checks.includes("email") && env.EMAIL_PROVIDER !== "smtp") {
    warnings.push('EMAIL_PROVIDER is not "smtp": invitation, activation and password-reset emails go to the development mail catcher, not to real inboxes.');
  }

  if (checks.includes("redis") && !(env.REDIS_URL ?? "")) {
    warnings.push("REDIS_URL is not set: queues, rate limiting and caches have no Redis to connect to.");
  }

  return warnings;
}
