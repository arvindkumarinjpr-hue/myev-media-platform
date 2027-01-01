import { assertProductionSecrets, findInsecureProductionSecrets, findProductionConfigWarnings } from "./production-secrets";

const strong = "k9Xv2pLq8RtZ4mNw6YbC1dFs3GhJ5aUe7VoT0iPx";
const all = ["jwt", "credentialEncryptionKey", "database", "storage"] as const;
const good = {
  NODE_ENV: "production",
  JWT_ACCESS_SECRET: strong,
  PUBLISHING_CREDENTIAL_ENCRYPTION_KEY: "0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0",
  DATABASE_URL: "postgresql://u:p@db:5432/x",
  STORAGE_ACCESS_KEY: "a",
  STORAGE_SECRET_KEY: "b",
};

describe("production secret validation", () => {
  it("accepts a properly configured production environment", () => {
    expect(findInsecureProductionSecrets(good, all)).toEqual([]);
  });

  it("is not enforced outside production", () => {
    expect(findInsecureProductionSecrets({ NODE_ENV: "test" }, all)).toEqual([]);
    expect(findInsecureProductionSecrets({}, all)).toEqual([]);
  });

  it("is skipped only by the explicit dev opt-out", () => {
    expect(findInsecureProductionSecrets({ NODE_ENV: "production", ALLOW_INSECURE_DEV_SECRETS: "true" }, all)).toEqual([]);
    expect(findInsecureProductionSecrets({ NODE_ENV: "production", ALLOW_INSECURE_DEV_SECRETS: "1" }, all)).not.toEqual([]);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["short", "short-secret"],
    ["the compose placeholder", "dev-only-jwt-secret-do-not-use-in-production"],
    ["one repeated character", "a".repeat(64)],
  ])("rejects a %s JWT secret", (_label, value) => {
    const problems = findInsecureProductionSecrets({ ...good, JWT_ACCESS_SECRET: value }, ["jwt"]);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("JWT_ACCESS_SECRET");
  });

  it("rejects a zero-entropy credential encryption key but allows the feature to be unconfigured", () => {
    expect(findInsecureProductionSecrets({ ...good, PUBLISHING_CREDENTIAL_ENCRYPTION_KEY: "1".repeat(64) }, ["credentialEncryptionKey"])).toHaveLength(1);
    expect(findInsecureProductionSecrets({ ...good, PUBLISHING_CREDENTIAL_ENCRYPTION_KEY: undefined }, ["credentialEncryptionKey"])).toEqual([]);
  });

  it("never includes a secret value in the error", () => {
    const leaked = "dev-only-jwt-secret-do-not-use-in-production";
    expect(() => assertProductionSecrets({ ...good, JWT_ACCESS_SECRET: leaked }, all)).toThrow(/JWT_ACCESS_SECRET/);
    try {
      assertProductionSecrets({ ...good, JWT_ACCESS_SECRET: leaked }, all);
    } catch (error) {
      expect((error as Error).message).not.toContain(leaked);
    }
  });

  it("only checks what the process says it needs", () => {
    expect(findInsecureProductionSecrets({ NODE_ENV: "production", DATABASE_URL: "x" }, ["database"])).toEqual([]);
  });
});

describe("production config warnings (non-fatal)", () => {
  const checks = ["credentialEncryptionKey", "database", "storage", "email", "redis"] as const;
  const clean = {
    ...good,
    DATABASE_URL: "postgresql://app:Zr8%21kQ2vLx9@db.internal:5432/myev?schema=public",
    STORAGE_ACCESS_KEY: "AKIAPRODACCESSKEY01",
    STORAGE_SECRET_KEY: "wJalrXUtnFEMIK7MDENGbPxRfiCY",
    EMAIL_PROVIDER: "smtp",
    REDIS_URL: "rediss://cache.internal:6379",
  };
  const composeDatabaseUrl = "postgresql://myev:myev_dev_password@postgres:5432/myev_media?schema=public";

  it("reports nothing for a properly configured production environment", () => {
    expect(findProductionConfigWarnings(clean, checks)).toEqual([]);
  });

  it("is silent outside production and under the explicit dev opt-out", () => {
    const worst = { DATABASE_URL: composeDatabaseUrl, STORAGE_ACCESS_KEY: "myev_minio_admin", STORAGE_SECRET_KEY: "myev_minio_dev_password" };
    expect(findProductionConfigWarnings({ ...worst, NODE_ENV: "test" }, checks)).toEqual([]);
    expect(findProductionConfigWarnings(worst, checks)).toEqual([]);
    expect(findProductionConfigWarnings({ ...worst, NODE_ENV: "production", ALLOW_INSECURE_DEV_SECRETS: "true" }, checks)).toEqual([]);
    expect(findProductionConfigWarnings({ ...worst, NODE_ENV: "production" }, checks)).not.toEqual([]);
  });

  it("warns about the docker-compose database password, including when it is percent-encoded", () => {
    const plain = findProductionConfigWarnings({ ...clean, DATABASE_URL: composeDatabaseUrl }, checks);
    expect(plain).toHaveLength(1);
    expect(plain[0]).toContain("DATABASE_URL");
    expect(findProductionConfigWarnings({ ...clean, DATABASE_URL: "postgresql://other:myev%5Fdev%5Fpassword@db:5432/x" }, checks)).toHaveLength(1);
  });

  it("does not warn about a database URL that is unparseable or has a different password", () => {
    expect(findProductionConfigWarnings({ ...clean, DATABASE_URL: "not a url" }, checks)).toEqual([]);
    expect(findProductionConfigWarnings({ ...clean, DATABASE_URL: "postgresql://myev@db:5432/x" }, checks)).toEqual([]);
  });

  it("warns separately about each docker-compose storage credential", () => {
    const access = findProductionConfigWarnings({ ...clean, STORAGE_ACCESS_KEY: "myev_minio_admin" }, checks);
    expect(access).toHaveLength(1);
    expect(access[0]).toContain("STORAGE_ACCESS_KEY");
    const secret = findProductionConfigWarnings({ ...clean, STORAGE_SECRET_KEY: "myev_minio_dev_password" }, checks);
    expect(secret).toHaveLength(1);
    expect(secret[0]).toContain("STORAGE_SECRET_KEY");
  });

  it("warns when the credential encryption key is unset — which the fatal check lets through", () => {
    const env = { ...clean, PUBLISHING_CREDENTIAL_ENCRYPTION_KEY: undefined };
    expect(findInsecureProductionSecrets(env, all)).toEqual([]);
    const warnings = findProductionConfigWarnings(env, checks);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("PUBLISHING_CREDENTIAL_ENCRYPTION_KEY");
    expect(findProductionConfigWarnings({ ...clean, PUBLISHING_CREDENTIAL_ENCRYPTION_KEY: "" }, checks)).toHaveLength(1);
  });

  it.each([
    ["unset", undefined],
    ["mailpit", "mailpit"],
    ["a different casing", "SMTP"],
  ])("warns when EMAIL_PROVIDER is %s", (_label, value) => {
    const warnings = findProductionConfigWarnings({ ...clean, EMAIL_PROVIDER: value }, checks);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("EMAIL_PROVIDER");
  });

  it("warns when REDIS_URL is unset or empty", () => {
    expect(findProductionConfigWarnings({ ...clean, REDIS_URL: undefined }, checks)[0]).toContain("REDIS_URL");
    expect(findProductionConfigWarnings({ ...clean, REDIS_URL: "" }, checks)).toHaveLength(1);
  });

  it("only runs the checks the process asks for", () => {
    const bad = { NODE_ENV: "production", DATABASE_URL: composeDatabaseUrl, STORAGE_ACCESS_KEY: "myev_minio_admin", STORAGE_SECRET_KEY: "myev_minio_dev_password" };
    expect(findProductionConfigWarnings(bad, [])).toEqual([]);
    expect(findProductionConfigWarnings(bad, ["database"])).toHaveLength(1);
    expect(findProductionConfigWarnings(bad, ["storage"])).toHaveLength(2);
    // A worker does not send mail: without "email" in its list an unset EMAIL_PROVIDER is not its concern.
    expect(findProductionConfigWarnings({ ...clean, EMAIL_PROVIDER: undefined }, ["credentialEncryptionKey", "database", "storage", "redis"])).toEqual([]);
  });

  it("never includes a secret value in a warning", () => {
    const warnings = findProductionConfigWarnings(
      { NODE_ENV: "production", DATABASE_URL: composeDatabaseUrl, STORAGE_ACCESS_KEY: "myev_minio_admin", STORAGE_SECRET_KEY: "myev_minio_dev_password" },
      checks,
    ).join("\n");
    expect(warnings).not.toContain("myev_dev_password");
    expect(warnings).not.toContain("myev_minio_admin");
    expect(warnings).not.toContain("myev_minio_dev_password");
    expect(warnings).not.toContain("postgresql://");
  });

  it("never throws, whatever the environment contains", () => {
    expect(() => findProductionConfigWarnings({ NODE_ENV: "production", DATABASE_URL: "%%%", REDIS_URL: "" }, checks)).not.toThrow();
  });
});
