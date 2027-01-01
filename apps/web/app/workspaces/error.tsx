"use client";

import { sessionEndedLoginPath } from "../../lib/auth-cookies";
import { Alert } from "../../components/ui/Alert";
import { Button } from "../../components/ui/Button";
import { Logo } from "../../components/shell/Logo";
import styles from "./route-message.module.css";

// A full navigation on click, deliberately not a <Link>: a link would be
// prefetched, and a prefetch of /login?reason=session is enough to make
// middleware renew or end the session before the user has asked for it.
function signInAgain() {
  window.location.assign(sessionEndedLoginPath(`${window.location.pathname}${window.location.search}`));
}

/**
 * Catches failures in the /workspaces picker page AND in the
 * /workspaces/[workspaceId] layout's own data fetch (a layout's error
 * bubbles to the parent segment's boundary). The most common cause is an
 * expired session, so signing in again is the primary action.
 *
 * "Sign in again" goes to /login?reason=session, not bare /login: with a
 * session the backend has refused but whose cookie is still present,
 * bare /login redirected straight back here.
 */
export default function WorkspacesError({ error, reset }: { error: Error; reset: () => void }) {
  return (
    <main className={styles.page}>
      <div className={styles.card}>
        <Logo size="sm" />
        <Alert tone="danger" title="Something went wrong">
          {error.message || "We couldn't load your workspaces. Your session may have expired."}
        </Alert>
        <div className={styles.actions}>
          <Button onClick={signInAgain}>Sign in again</Button>
          <Button variant="secondary" onClick={reset}>
            Retry
          </Button>
        </div>
      </div>
    </main>
  );
}
