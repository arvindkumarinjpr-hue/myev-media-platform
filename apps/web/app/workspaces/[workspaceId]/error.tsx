"use client";

import Link from "next/link";
import { sessionEndedLoginPath } from "../../../lib/auth-cookies";
import { Alert } from "../../../components/ui/Alert";
import { Button } from "../../../components/ui/Button";
import styles from "./error.module.css";

// A full navigation on click, deliberately not a <Link>: a link would be
// prefetched, and a prefetch of /login?reason=session is enough to make
// middleware renew or end the session before the user has asked for it.
function signInAgain() {
  window.location.assign(sessionEndedLoginPath(`${window.location.pathname}${window.location.search}`));
}

// Next.js strips custom Error properties (like an ApiError's .status) when
// crossing the server/client boundary in production — only .message
// survives reliably — so this can't distinguish "session expired" from
// any other failure. Offering both actions covers both causes without
// guessing. "Sign in again" uses /login?reason=session so a refused
// session whose cookie is still present cannot be bounced back here.
export default function WorkspaceError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <div className={styles.wrap}>
      <Alert tone="danger" title="Couldn't load this workspace">
        {error.message || "Something went wrong. This can happen if your session expired."}
      </Alert>
      <div className={styles.actions}>
        <Button variant="secondary" onClick={reset}>
          Try again
        </Button>
        <Button variant="ghost" onClick={signInAgain}>
          Sign in again
        </Button>
        <Link href="/workspaces" className={styles.link}>
          All workspaces
        </Link>
      </div>
    </div>
  );
}
