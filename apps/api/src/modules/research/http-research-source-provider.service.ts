import { request as httpsRequest } from "node:https";
import { Injectable, Logger } from "@nestjs/common";
import { assertSafePublishingSiteUrl, createSsrfSafeLookup } from "@myev/shared";
import type { CandidateSource, CheckedSource, ResearchSourceProvider } from "./research-source-provider.interface";

const REACHABILITY_TIMEOUT_MS = 5_000;

/** Performs one HEAD request and resolves with the response status. Injectable for tests only. */
export type ResearchHeadTransport = (url: URL, timeoutMs: number) => Promise<number>;

/**
 * The production transport. `lookup` is the same DNS-pinned SSRF guard
 * the WordPress connector uses (packages/shared publishing-dns-safety):
 * the address Node connects to is the one that was validated, so a
 * hostname that resolves (or re-resolves) to a private/loopback/
 * link-local address is refused at connect time. `node:https` never
 * follows redirects on its own, so a 3xx is simply reported as a status.
 */
const defaultHeadTransport: ResearchHeadTransport = (url, timeoutMs) =>
  new Promise<number>((resolve, reject) => {
    const req = httpsRequest(
      {
        method: "HEAD",
        protocol: "https:",
        hostname: url.hostname,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        lookup: createSsrfSafeLookup() as never,
        timeout: timeoutMs,
        headers: { "user-agent": "research-source-check/1.0", accept: "*/*" },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });

/**
 * FR-RES-002 reachability check for candidate research sources.
 *
 * Audit remediation (SSRF). Source URLs come from workspace-editable
 * Knowledge Pack "trusted sources", so they are attacker-influenced
 * input. This used to be a bare `fetch(url, { redirect: "follow" })`,
 * which let any workspace member make the API server send requests to
 * internal addresses (cloud metadata, localhost admin ports, the
 * database host) and learn from the reachable/unreachable answer whether
 * they exist. Now:
 *  - only `https://` URLs with no embedded credentials and no
 *    private/loopback/link-local/internal host are ever requested;
 *  - the connection is DNS-pinned (see defaultHeadTransport);
 *  - redirects are never followed — a 3xx counts as "the server answered".
 * A rejected or failing URL is reported `reachable: false`, never thrown
 * (FR-RES-002: an unreachable source is not a hard failure).
 */
@Injectable()
export class HttpResearchSourceProvider implements ResearchSourceProvider {
  private readonly logger = new Logger(HttpResearchSourceProvider.name);
  /** Replaced only by unit tests. */
  private transport: ResearchHeadTransport = defaultHeadTransport;

  async checkReachable(sources: CandidateSource[]): Promise<CheckedSource[]> {
    return Promise.all(sources.map((source) => this.checkOne(source)));
  }

  private async checkOne(source: CandidateSource): Promise<CheckedSource> {
    let url: URL;
    try {
      assertSafePublishingSiteUrl(source.url);
      url = new URL(source.url);
    } catch {
      this.logger.warn(`Research source rejected as unsafe or malformed, excluding: ${safeHost(source.url)}`);
      return { ...source, reachable: false };
    }

    try {
      const status = await this.transport(url, REACHABILITY_TIMEOUT_MS);
      return { ...source, reachable: status > 0 && status < 500 };
    } catch (err) {
      this.logger.warn(`Research source unreachable, excluding: ${url.hostname} (${err instanceof Error ? err.message : "unknown error"})`);
      return { ...source, reachable: false };
    }
  }
}

function safeHost(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "(malformed url)";
  }
}
