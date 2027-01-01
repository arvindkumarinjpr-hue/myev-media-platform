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
