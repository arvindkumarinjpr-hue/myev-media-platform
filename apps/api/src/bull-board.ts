import { createHash, timingSafeEqual } from "crypto";
import { createBullBoard } from "@bull-board/api";
import { BullMQAdapter } from "@bull-board/api/bullMQAdapter";
import { ExpressAdapter } from "@bull-board/express";
import { Queue } from "bullmq";
import Redis from "ioredis";
import { boundedShutdown, type QueueName, type ShutdownOutcome } from "@myev/shared";

/**
 * Audit remediation: operators had no way to look at the queues short of
 * redis-cli. This mounts bull-board (a queue dashboard) inside the API.
 *
 * It is an operator tool, not a product surface, and it sits outside the
 * application's own auth/RBAC, so it is deliberately hard to expose by
 * accident:
 *   - OFF unless BULL_BOARD_ENABLED=true;
 *   - HTTP Basic auth, credentials from BULL_BOARD_USERNAME/_PASSWORD, and
 *     it refuses to mount with a missing username or a short password;
 *   - READ-ONLY: a job's authoritative state is its background_jobs row in
 *     Postgres. Retrying, removing or promoting a job straight in Redis
 *     from a dashboard would bypass that state machine, so those actions
 *     are disabled — use the API's own retry/cancel endpoints instead.
 *
 * Showing job payloads is acceptable: by design a payload carries only
 * public ids (job / workspace / entity references), never content, tokens
 * or credentials — the worker loads everything else from Postgres.
 */

/** Fixed, not configurable: a reverse proxy rule can rely on it. */
export const BULL_BOARD_BASE_PATH = "/ops/queues";

export const BULL_BOARD_MIN_PASSWORD_LENGTH = 16;

/**
 * The four queues that actually carry jobs today (see the manifests in
 * apps/api/src/modules/background-jobs/queue-registry.module.ts). BullMQ
 * queue names are the QueueName values themselves, under the default
 * prefix — the same names BackgroundJobsService and the workers use.
 */
export const BULL_BOARD_QUEUE_NAMES: readonly QueueName[] = ["SYSTEM", "AI", "PUBLISHING", "MEDIA"];

/**
 * The rest of the API answers with `default-src 'none'` (it only serves
 * JSON). The dashboard is an HTML app, so it gets its own policy — applied
 * to BULL_BOARD_BASE_PATH only, nothing else is loosened:
 *   - scripts: same-origin files only (no inline, no eval);
 *   - styles: same-origin plus inline (the bundled UI sets inline styles);
 *   - no third-party origin at all: the UI's Google Fonts stylesheet is
 *     intentionally NOT allowed, so it falls back to system fonts rather
 *     than telling a third party whenever an operator opens the page.
 */
export const BULL_BOARD_CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

export type BullBoardDecision =
  | { status: "disabled" }
  | { status: "misconfigured"; reason: string }
  | { status: "enabled"; username: string; password: string };

type Env = Record<string, string | undefined>;

/**
 * Pure enable/credential decision. "misconfigured" means the operator
 * asked for the dashboard but it must NOT be mounted — the caller logs the
 * reason and carries on without it (a dashboard is never worth refusing to
 * start the API over).
 */
export function resolveBullBoardConfig(env: Env): BullBoardDecision {
  if (env.BULL_BOARD_ENABLED !== "true") return { status: "disabled" };
  const username = env.BULL_BOARD_USERNAME ?? "";
  const password = env.BULL_BOARD_PASSWORD ?? "";
  if (!username.trim()) {
    return { status: "misconfigured", reason: "BULL_BOARD_ENABLED=true but BULL_BOARD_USERNAME is not set" };
  }
  // RFC 7617: a user-id containing ":" cannot be expressed in Basic auth.
  if (username.includes(":")) {
    return { status: "misconfigured", reason: "BULL_BOARD_USERNAME must not contain a colon" };
  }
  if (!password) {
    return { status: "misconfigured", reason: "BULL_BOARD_ENABLED=true but BULL_BOARD_PASSWORD is not set" };
  }
  if (password.length < BULL_BOARD_MIN_PASSWORD_LENGTH) {
    return { status: "misconfigured", reason: `BULL_BOARD_PASSWORD must be at least ${BULL_BOARD_MIN_PASSWORD_LENGTH} characters` };
  }
  return { status: "enabled", username, password };
}

// Hashing both sides first gives timingSafeEqual the equal-length inputs it
// requires without leaking the expected value's length through an early
// length check.
function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(createHash("sha256").update(a, "utf8").digest(), createHash("sha256").update(b, "utf8").digest());
}

/**
 * Pure check of an `Authorization` header value against the expected
 * credentials. Username and password are BOTH always compared (no
 * short-circuit), each in constant time.
 */
export function isAuthorizedBasicAuth(authorizationHeader: string | undefined, expected: { username: string; password: string }): boolean {
  if (typeof authorizationHeader !== "string") return false;
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(authorizationHeader.trim());
  if (!match) return false;
  const decoded = Buffer.from(match[1], "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  if (separator === -1) return false;
  const usernameOk = safeEqual(decoded.slice(0, separator), expected.username);
  const passwordOk = safeEqual(decoded.slice(separator + 1), expected.password);
  return usernameOk && passwordOk;
}

interface GuardRequest {
  headers: { authorization?: string };
}
interface GuardResponse {
  setHeader(name: string, value: string): void;
  statusCode: number;
  end(body?: string): void;
}

/**
 * Express middleware for BULL_BOARD_BASE_PATH: sets the dashboard's own
 * response headers, then lets only authenticated requests through.
 */
export function createBullBoardGuard(expected: { username: string; password: string }) {
  return (req: GuardRequest, res: GuardResponse, next: () => void): void => {
    // Overrides the API-wide `default-src 'none'` for this path only. The
    // other API-wide headers (nosniff, X-Frame-Options: DENY, HSTS, ...)
    // are left exactly as main.ts set them.
    res.setHeader("Content-Security-Policy", BULL_BOARD_CONTENT_SECURITY_POLICY);
    // Queue contents must not sit in a shared or browser cache.
    res.setHeader("Cache-Control", "no-store");
    if (isAuthorizedBasicAuth(req.headers.authorization, expected)) {
      next();
      return;
    }
    res.statusCode = 401;
    res.setHeader("WWW-Authenticate", 'Basic realm="MYEV queue dashboard", charset="UTF-8"');
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.end("Authentication required.");
  };
}

export interface BullBoardHandle {
  /** Closes the dashboard's own Queue handles and Redis connection. Never rejects. */
  close(): Promise<ShutdownOutcome>;
}

interface BullBoardLogger {
  log(message: string): void;
  error(message: string): void;
}

interface MountOptions {
  env: Env;
  redisUrl: string;
  redisShutdownDeadlineMs: number;
  logger: BullBoardLogger;
}

/**
 * Mounts the dashboard on `app` when enabled and correctly configured.
 * Returns a handle the caller MUST close on shutdown, or undefined when
 * nothing was mounted (disabled, or misconfigured — logged once).
 *
 * Call it before the application starts listening and AFTER the API-wide
 * security-headers middleware, so that this path's own CSP wins.
 */
export function mountBullBoard(app: { use(...args: unknown[]): unknown }, options: MountOptions): BullBoardHandle | undefined {
  const decision = resolveBullBoardConfig(options.env);
  if (decision.status === "disabled") return undefined;
  if (decision.status === "misconfigured") {
    options.logger.error(`Queue dashboard NOT mounted: ${decision.reason}.`);
    return undefined;
  }

  // The dashboard's own connection and Queue handles — not borrowed from
  // BackgroundJobsService, whose queues are private and created lazily, so
  // this file owns (and closes) exactly what it opened.
  // maxRetriesPerRequest: null is what BullMQ requires of a connection.
  const connection = new Redis(options.redisUrl, { maxRetriesPerRequest: null });
  // Without listeners, ioredis and BullMQ each print every failed
  // reconnect attempt of a Redis outage straight to stderr. Deliberately
  // silent here: BackgroundJobsService already logs the same outage for
  // the same Redis, and the dashboard just shows errors until it is back.
  connection.on("error", () => undefined);
  const queues = BULL_BOARD_QUEUE_NAMES.map((name) => {
    const queue = new Queue(name, { connection });
    queue.on("error", () => undefined);
    return queue;
  });

  const serverAdapter = new ExpressAdapter();
  serverAdapter.setBasePath(BULL_BOARD_BASE_PATH);
  createBullBoard({
    queues: queues.map((queue) => new BullMQAdapter(queue, { readOnlyMode: true })),
    serverAdapter,
  });

  app.use(BULL_BOARD_BASE_PATH, createBullBoardGuard(decision), serverAdapter.getRouter());
  options.logger.log(`Queue dashboard mounted at ${BULL_BOARD_BASE_PATH} (read-only, HTTP Basic auth).`);

  return {
    // Same bounded graceful-then-forced pattern as BackgroundJobsService's
    // own Redis shutdown: a hung Redis must not hang process exit.
    close: () =>
      boundedShutdown(
        async () => {
          await Promise.all(queues.map((queue) => queue.close()));
          await connection.quit();
        },
        () => {
          for (const queue of queues) queue.close().catch(() => undefined);
          connection.disconnect();
        },
        options.redisShutdownDeadlineMs,
      ),
  };
}
