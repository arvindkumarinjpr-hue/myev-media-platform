import { pino, stdSerializers } from "pino";
import { LOG_REDACT_CENSOR, logRedactOptions, scrubUrlSecrets, serializeRequestForLog } from "./logging";

/**
 * Module 6 Phase 6.5-A — proves the API log-redaction contract with a
 * REAL pino instance using the exact `redact` options app.module.ts
 * wires into nestjs-pino, plus the real pino-http `res` serializer.
 */

const SECRET = "s3cr3t-token-abc123XYZ";

function capturingLogger() {
  const lines: unknown[] = [];
  const stream = { write: (s: string) => lines.push(JSON.parse(s)) };
  const logger = pino({ redact: logRedactOptions() }, stream as unknown as import("pino").DestinationStream);
  // `text()` serialises ONLY the fields under test (req/res/msg/reqId/
  // correlationId/responseTime), never pino's auto-added `time`/`pid`/
  // `hostname`. Those are wall-clock/PID-derived and would otherwise
  // make substring assertions like `not.toContain("22")` non-
  // deterministic — a 13-digit epoch-ms frequently contains any given
  // 2-digit run by chance (this was a real, time-correlated CI flake).
  const UNDER_TEST = ["req", "res", "msg", "reqId", "correlationId", "responseTime"] as const;
  return {
    logger,
    lines,
    text: () =>
      JSON.stringify(
        lines.map((l) => {
          const entry = l as Record<string, unknown>;
          const picked: Record<string, unknown> = {};
          for (const k of UNDER_TEST) if (k in entry) picked[k] = entry[k];
          return picked;
        }),
      ),
  };
}

describe("API log redaction", () => {
  it("replaces a request Authorization bearer token with the censor — never verbatim, never a prefix", () => {
    const { logger, text } = capturingLogger();
    logger.info({ req: { headers: { authorization: `Bearer ${SECRET}`, "user-agent": "jest" } } }, "request completed");
    expect(text()).not.toContain(SECRET);
    expect(text()).toContain(LOG_REDACT_CENSOR);
    expect(text()).toContain("jest"); // non-sensitive header still logged
  });

  it("replaces a request Cookie header (carrying refresh_token) with the censor", () => {
    const { logger, text } = capturingLogger();
    logger.info({ req: { headers: { cookie: `theme=dark; refresh_token=${SECRET}; other=1` } } }, "request completed");
    expect(text()).not.toContain(SECRET);
    expect(text()).toContain(LOG_REDACT_CENSOR);
  });

  it("replaces a Set-Cookie response header without exposing the refresh token or its length", () => {
    const { logger, text } = capturingLogger();
    logger.info(
      { res: { statusCode: 200, headers: { "set-cookie": `refresh_token=${SECRET}; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Strict; Max-Age=1209600` } } },
      "request completed",
    );
    expect(text()).not.toContain(SECRET);
    expect(text()).not.toContain(String(SECRET.length));
    expect(text()).toContain(LOG_REDACT_CENSOR);
  });

  it("redacts multiple Set-Cookie values (array form) safely", () => {
    const { logger, text } = capturingLogger();
    logger.info(
      { res: { statusCode: 200, headers: { "set-cookie": [`refresh_token=${SECRET}; HttpOnly`, `csrf=${SECRET}-2; SameSite=Lax`] } } },
      "request completed",
    );
    expect(text()).not.toContain(SECRET);
    expect(text()).toContain(LOG_REDACT_CENSOR);
  });

  it("matches header-name casing variations (Node lower-cases req.headers and res.getHeaders())", () => {
    // Node's HTTP layer normalises incoming request headers and outgoing
    // header names to lower case before the serializer ever sees them, so
    // the lower-case redact paths cover Authorization / AUTHORIZATION /
    // Set-Cookie / SET-COOKIE alike. Simulate what the serializer
    // actually receives.
    const { logger, text } = capturingLogger();
    logger.info(
      { req: { headers: { authorization: `Bearer ${SECRET}` } }, res: { statusCode: 200, headers: { "set-cookie": `refresh_token=${SECRET}` } } },
      "request completed",
    );
    expect(text()).not.toContain(SECRET);
  });

  it("leaves non-sensitive request/response headers and observability fields intact", () => {
    const { logger, lines } = capturingLogger();
    logger.info(
      {
        reqId: "req-123",
        correlationId: "corr-456",
        req: { method: "POST", url: "/api/v1/auth/login", headers: { "content-type": "application/json", "x-request-id": "req-123" } },
        res: { statusCode: 200, headers: { "content-type": "application/json", "x-frame-options": "DENY" } },
        responseTime: 42,
      },
      "request completed",
    );
    const entry = lines[0] as Record<string, unknown>;
    expect(entry.reqId).toBe("req-123");
    expect(entry.correlationId).toBe("corr-456");
    expect(entry.responseTime).toBe(42);
    expect((entry.req as { method: string }).method).toBe("POST");
    expect((entry.req as { headers: Record<string, string> }).headers["content-type"]).toBe("application/json");
    expect((entry.res as { statusCode: number }).statusCode).toBe(200);
    expect((entry.res as { headers: Record<string, string> }).headers["x-frame-options"]).toBe("DENY");
  });

  it("also holds through the real pino-http response serializer (what actually runs in production)", () => {
    const { logger, text } = capturingLogger();
    // Minimal ServerResponse stand-in exposing what pino-std-serializers' res serializer reads.
    const res = {
      headersSent: true,
      statusCode: 200,
      getHeaders: () => ({ "set-cookie": [`refresh_token=${SECRET}; HttpOnly; Secure`], "content-type": "application/json" }),
    };
    const serialized = stdSerializers.res(res as never);
    logger.info({ res: serialized }, "request completed");
    expect(text()).not.toContain(SECRET);
    expect(text()).toContain(LOG_REDACT_CENSOR);
    expect(text()).toContain("application/json");
  });
});

describe("scrubUrlSecrets", () => {
  const R = LOG_REDACT_CENSOR;

  it("redacts the OAuth callback values and leaves the path and other parameters byte-for-byte", () => {
    expect(scrubUrlSecrets("/api/v1/publishing/oauth/youtube/callback?code=4/0Abc-DEF&state=xyz.123&scope=a%20b")).toBe(
      `/api/v1/publishing/oauth/youtube/callback?code=${R}&state=${R}&scope=a%20b`,
    );
  });

  it("redacts discoveryToken, token and access_token", () => {
    expect(scrubUrlSecrets("/x?discoveryToken=d1&page=2")).toBe(`/x?discoveryToken=${R}&page=2`);
    expect(scrubUrlSecrets("/x?token=t1")).toBe(`/x?token=${R}`);
    expect(scrubUrlSecrets("/x?a=1&access_token=at1&b=2")).toBe(`/x?a=1&access_token=${R}&b=2`);
  });

  it("matches parameter names case-insensitively and when percent-encoded", () => {
    expect(scrubUrlSecrets("/x?CODE=1&State=2&DISCOVERYTOKEN=3")).toBe(`/x?CODE=${R}&State=${R}&DISCOVERYTOKEN=${R}`);
    expect(scrubUrlSecrets("/x?%63ode=secret")).toBe(`/x?%63ode=${R}`);
  });

  it("redacts every occurrence of a repeated parameter and an empty value", () => {
    expect(scrubUrlSecrets("/x?code=a&code=b&code=")).toBe(`/x?code=${R}&code=${R}&code=${R}`);
  });

  it("does not touch parameters that merely contain a sensitive name", () => {
    const url = "/x?codec=h264&statement=1&tokenizer=bpe&mycode=7&q=code=abc";
    expect(scrubUrlSecrets(url)).toBe(url);
  });

  it("keeps a value-less parameter, a fragment, and an absolute URL intact", () => {
    expect(scrubUrlSecrets("/x?code&a=1")).toBe("/x?code&a=1");
    expect(scrubUrlSecrets("/x?state=s1#frag?code=kept")).toBe(`/x?state=${R}#frag?code=kept`);
    expect(scrubUrlSecrets("https://api.example.test/cb?code=abc&ok=1")).toBe(`https://api.example.test/cb?code=${R}&ok=1`);
  });

  it("returns a URL with no query string unchanged, including a path that contains a sensitive word", () => {
    expect(scrubUrlSecrets("/api/v1/code/state")).toBe("/api/v1/code/state");
    expect(scrubUrlSecrets("")).toBe("");
    expect(scrubUrlSecrets("/x?")).toBe("/x?");
  });

  it("survives a malformed percent-escape without throwing", () => {
    expect(scrubUrlSecrets("/x?%E0%A4%A=1&code=abc")).toBe(`/x?%E0%A4%A=1&code=${R}`);
  });
});

describe("serializeRequestForLog", () => {
  it("scrubs both the url and the parsed query object, without mutating the live query object", () => {
    const liveQuery = { code: "abc", state: "s1", discoveryToken: "d1", channel: "youtube" };
    const out = serializeRequestForLog({ method: "GET", url: "/cb?code=abc&state=s1&discoveryToken=d1&channel=youtube", query: liveQuery, headers: { host: "h" } });
    expect(out.url).toBe(`/cb?code=${LOG_REDACT_CENSOR}&state=${LOG_REDACT_CENSOR}&discoveryToken=${LOG_REDACT_CENSOR}&channel=youtube`);
    expect(out.query).toEqual({ code: LOG_REDACT_CENSOR, state: LOG_REDACT_CENSOR, discoveryToken: LOG_REDACT_CENSOR, channel: "youtube" });
    expect(liveQuery.code).toBe("abc");
    expect(out.method).toBe("GET");
    expect(out.headers).toEqual({ host: "h" });
  });

  it("passes a request with no url/query through untouched", () => {
    const bare: { method: string; url?: string; query?: unknown } = { method: "GET" };
    expect(serializeRequestForLog(bare)).toEqual({ method: "GET" });
  });
});
