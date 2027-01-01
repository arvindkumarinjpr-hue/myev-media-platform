"use client";

import { useState, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

/**
 * One TanStack Query client per browser session of the signed-in area.
 *
 * Adopted narrowly, for the screens that poll (see lib/usePolledResource.ts)
 * — the rest of the app keeps its plain load-on-mount fetches. The
 * defaults are therefore conservative: nothing refetches on its own, and
 * nothing is retried behind the caller's back, unless a hook asks for it.
 *
 * Created in state, not at module scope, so a server render never shares
 * one client (and one user's cached data) between requests.
 */
export function QueryProvider({ children }: { children: ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: { retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false },
        },
      }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
