import { Alert } from "./Alert";

/**
 * Shown while a polled screen cannot reach the server but is still
 * trying (lib/usePolledResource.ts). Non-blocking on purpose: whatever is
 * already on screen stays there, and the notice goes away by itself when
 * a load succeeds.
 */
export function ConnectionNotice({ hasData }: { hasData: boolean }) {
  return (
    <Alert tone="warning" role="status">
      Connection problem — retrying automatically.{hasData ? " Showing the last loaded state." : ""}
    </Alert>
  );
}
