import {
  BULL_BOARD_CONTENT_SECURITY_POLICY,
  BULL_BOARD_MIN_PASSWORD_LENGTH,
  createBullBoardGuard,
  isAuthorizedBasicAuth,
  mountBullBoard,
  resolveBullBoardConfig,
} from "./bull-board";

const USERNAME = "ops";
const PASSWORD = "unit-test-only-pass-0123456789";

function basic(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}

describe("resolveBullBoardConfig", () => {
  it("is disabled unless BULL_BOARD_ENABLED is exactly 'true'", () => {
    expect(resolveBullBoardConfig({})).toEqual({ status: "disabled" });
    for (const value of ["", "false", "1", "TRUE", "yes"]) {
      expect(resolveBullBoardConfig({ BULL_BOARD_ENABLED: value, BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: PASSWORD })).toEqual({ status: "disabled" });
    }
  });

  it("is enabled with a username and a long enough password", () => {
    expect(resolveBullBoardConfig({ BULL_BOARD_ENABLED: "true", BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: PASSWORD })).toEqual({
      status: "enabled",
      username: USERNAME,
      password: PASSWORD,
    });
  });

  it("accepts a password of exactly the minimum length and rejects one character fewer", () => {
    const atMinimum = "x".repeat(BULL_BOARD_MIN_PASSWORD_LENGTH);
    expect(resolveBullBoardConfig({ BULL_BOARD_ENABLED: "true", BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: atMinimum }).status).toBe("enabled");
    expect(resolveBullBoardConfig({ BULL_BOARD_ENABLED: "true", BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: atMinimum.slice(1) }).status).toBe("misconfigured");
  });

  it.each([
    ["missing username", { BULL_BOARD_PASSWORD: PASSWORD }],
    ["blank username", { BULL_BOARD_USERNAME: "   ", BULL_BOARD_PASSWORD: PASSWORD }],
    ["username containing a colon", { BULL_BOARD_USERNAME: "ops:admin", BULL_BOARD_PASSWORD: PASSWORD }],
    ["missing password", { BULL_BOARD_USERNAME: USERNAME }],
    ["empty password", { BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: "" }],
    ["short password", { BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: "short-password" }],
  ])("is misconfigured (never enabled) with a %s", (_label, credentials) => {
    const decision = resolveBullBoardConfig({ BULL_BOARD_ENABLED: "true", ...credentials });
    expect(decision.status).toBe("misconfigured");
  });

  it("never puts the password in the misconfiguration reason", () => {
    const decision = resolveBullBoardConfig({ BULL_BOARD_ENABLED: "true", BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: "short-password" });
    expect(decision.status === "misconfigured" && decision.reason).not.toContain("short-password");
  });
});

describe("isAuthorizedBasicAuth", () => {
  const expected = { username: USERNAME, password: PASSWORD };

  it("accepts the exact credentials", () => {
    expect(isAuthorizedBasicAuth(basic(USERNAME, PASSWORD), expected)).toBe(true);
  });

  it("accepts a lowercase scheme and a password containing colons", () => {
    const withColons = { username: USERNAME, password: "a:b:c-0123456789abcdef" };
    expect(isAuthorizedBasicAuth(basic(USERNAME, withColons.password).replace("Basic", "basic"), withColons)).toBe(true);
  });

  it.each([
    ["no header", undefined],
    ["an empty header", ""],
    ["another scheme", "Bearer abc"],
    ["a wrong password", basic(USERNAME, `${PASSWORD}x`)],
    ["a password prefix", basic(USERNAME, PASSWORD.slice(0, -1))],
    ["a wrong username", basic("root", PASSWORD)],
    ["an empty username and password", basic("", "")],
    ["a payload without a separator", `Basic ${Buffer.from(USERNAME).toString("base64")}`],
    ["a payload that is not base64", "Basic %%%"],
  ])("rejects %s", (_label, header) => {
    expect(isAuthorizedBasicAuth(header, expected)).toBe(false);
  });
});

describe("createBullBoardGuard", () => {
  function run(authorization?: string) {
    const headers: Record<string, string> = {};
    const res = {
      statusCode: 200,
      body: undefined as string | undefined,
      setHeader: (name: string, value: string) => {
        headers[name] = value;
      },
      end(body?: string) {
        this.body = body;
      },
    };
    const next = jest.fn();
    createBullBoardGuard({ username: USERNAME, password: PASSWORD })({ headers: { authorization } }, res, next);
    return { res, headers, next };
  }

  it("answers 401 with a Basic challenge and does not continue without credentials", () => {
    const { res, headers, next } = run();
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
    expect(headers["WWW-Authenticate"]).toMatch(/^Basic realm=/);
  });

  it("answers 401 for wrong credentials", () => {
    const { res, next } = run(basic(USERNAME, "definitely-the-wrong-password"));
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });

  it("continues for correct credentials, with the dashboard's own CSP and no-store", () => {
    const { res, headers, next } = run(basic(USERNAME, PASSWORD));
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(200);
    expect(headers["Content-Security-Policy"]).toBe(BULL_BOARD_CONTENT_SECURITY_POLICY);
    expect(headers["Cache-Control"]).toBe("no-store");
  });

  it("keeps the dashboard CSP free of inline/eval script and of any third-party origin", () => {
    expect(BULL_BOARD_CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(BULL_BOARD_CONTENT_SECURITY_POLICY).toContain("frame-ancestors 'none'");
    expect(BULL_BOARD_CONTENT_SECURITY_POLICY).not.toMatch(/script-src[^;]*unsafe/);
    expect(BULL_BOARD_CONTENT_SECURITY_POLICY).not.toMatch(/https?:|\*/);
  });
});

describe("mountBullBoard (nothing is mounted unless enabled and valid)", () => {
  // redisUrl is never used on these paths: no connection is opened.
  const base = { redisUrl: "redis://unused.invalid:6379", redisShutdownDeadlineMs: 100 };

  it("mounts nothing and logs nothing when disabled", () => {
    const app = { use: jest.fn() };
    const logger = { log: jest.fn(), error: jest.fn() };
    expect(mountBullBoard(app, { ...base, env: {}, logger })).toBeUndefined();
    expect(app.use).not.toHaveBeenCalled();
    expect(logger.error).not.toHaveBeenCalled();
  });

  it("mounts nothing, logs exactly one error and does not throw when enabled with a short password", () => {
    const app = { use: jest.fn() };
    const logger = { log: jest.fn(), error: jest.fn() };
    const env = { BULL_BOARD_ENABLED: "true", BULL_BOARD_USERNAME: USERNAME, BULL_BOARD_PASSWORD: "short-password" };
    expect(mountBullBoard(app, { ...base, env, logger })).toBeUndefined();
    expect(app.use).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error.mock.calls[0][0]).not.toContain("short-password");
  });
});
