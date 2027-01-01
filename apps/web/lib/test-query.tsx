import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider, notifyManager } from "@tanstack/react-query";

// TanStack Query batches its notifications onto a real setTimeout(0) it
// captured at import time, which Jest's fake timers cannot advance. A
// promise microtask (which fake timers leave alone, unlike
// queueMicrotask) keeps component tests deterministic in both timer modes.
notifyManager.setScheduler((callback) => void Promise.resolve().then(callback));

/** Wraps `ui` in a fresh QueryClient — the test counterpart of components/QueryProvider.tsx. */
export function withQueryClient(ui: ReactElement): ReactElement {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false } } });
  return <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
}
