import type { ReactNode } from "react";
import { cx } from "../../lib/cx";
import { ExternalLinkIcon } from "./icons";
import styles from "./ExternalLink.module.css";

interface ExternalLinkProps {
  href: string;
  children: ReactNode;
  className?: string;
}

/** True only for absolute http(s) URLs — the only kind that is safe to put in an href taken from data. */
export function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Outbound link — opens in a new tab safely, shows an external-link icon, and announces the new-tab behaviour to assistive tech.
 *
 * Audit remediation: `href` comes from stored data (research sources, AI
 * output, published URLs), and it was rendered as a link whatever it
 * was — including `javascript:` and `data:` URLs, which run in this
 * app's origin when clicked. Anything that is not http(s) is now shown as
 * plain text.
 */
export function ExternalLink({ href, children, className }: ExternalLinkProps) {
  if (!isHttpUrl(href)) {
    return <span className={className}>{children}</span>;
  }
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer noopener"
      className={cx(styles.link, className)}
    >
      <span className={styles.label}>{children}</span>
      <ExternalLinkIcon className={styles.icon} aria-hidden="true" />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

/** Best-effort readable label for a URL — the hostname without a leading www. */
export function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}
