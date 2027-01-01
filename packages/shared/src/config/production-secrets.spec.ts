import { assertProductionSecrets, findInsecureProductionSecrets } from "./production-secrets";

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
