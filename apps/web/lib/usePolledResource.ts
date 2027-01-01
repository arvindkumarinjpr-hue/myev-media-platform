"use client";

import { useCallback, useRef } from "react";
import { useQuery, useQueryClient, type Query, type QueryKey } from "@tanstack/react-query";
import { ApiError, friendlyMessage } from "./errors";

const MAX_BACKOFF_MS = 30_000;

/**
 * A failure that says nothing about the resource itself — the network
 * dropped, the backend is restarting, we were rate limited — and so is
 * worth trying again. A 403/404 (or a 401, which lib/api-client.ts turns
 * into a trip to the sign-in page) will not get better by asking again.
 */
export function isTransientError(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true;
  return error.status >= 500 || error.status === 408 || error.status === 429;
}

export interface PolledResource<T> {
  data: T | null;
  /** A presentable message for the most recent failed load, or null. */
  error: string | null;
  /** True while that failure is transient and another attempt is already scheduled. */
  retrying: boolean;
  refetch: () => void;
  /** Adopt a read model returned by a mutation. Never overwritten by an older poll. */
  applyResult: (next: T) => void;
}

interface Options<T> {
  queryKey: QueryKey;
  load: () => Promise<T>;
  /** How soon to look again given the current state, or `false` when it is settled and needs no polling. */
  pollInterval: (data: T) => number | false;
}

/**
 * Loads a read model and polls it while it is still changing.
 *
 * Audit remediation — this replaces three hand-rolled setTimeout loops
 * (blog pipeline, video pipeline, research) that shared two defects:
 *
 * 1. One failed poll ended polling for good. The next poll was only ever
 *    scheduled from the success path, so a single dropped request left a
 *    pipeline on "Generating…" until the page was reloaded (and Research
 *    replaced the whole page with an error and no way to retry). A
 *    transient failure now keeps polling, backing off from the normal
 *    interval up to 30s, and reports `retrying` so the screen can say
 *    "connection problem" without discarding what it is showing.
 * 2. A poll already in flight when a mutation returned could land
 *    afterwards and put the older state back on screen — a button for an
 *    action that had just been taken. `applyResult` cancels any in-flight
 *    load before adopting the mutation's result.
 *
 * Polling stops as soon as `pollInterval` returns false, and is suspended
 * while the tab is hidden (TanStack Query only fires the interval for a
 * visible document); coming back to the tab refetches at once if the
 * resource was still changing.
 *
 * Nothing is kept after unmount (`gcTime: 0`): every visit starts from a
 * fresh load, as these screens always have, rather than flashing a cached
 * state whose action buttons may no longer apply.
 */
export function usePolledResource<T>({ queryKey, load, pollInterval }: Options<T>): PolledResource<T> {
  const queryClient = useQueryClient();
  // Consecutive failed loads, for the backoff. Reset by any success.
  const failures = useRef(0);

  const unsettled = (query: Query<T, Error, T, QueryKey>): boolean => {
    const { data, error } = query.state;
    if (error && !isTransientError(error)) return false;
    return data === undefined ? Boolean(error) : pollInterval(data) !== false;
  };

  const query = useQuery<T, Error, T, QueryKey>({
    queryKey,
    queryFn: async () => {
      try {
        const data = await load();
        failures.current = 0;
        return data;
      } catch (error) {
        failures.current += 1;
        throw error;
      }
    },
    retry: false,
    gcTime: 0,
    refetchIntervalInBackground: false,
    refetchInterval: (current) => {
      const { data, error } = current.state;
      if (error) {
        if (!unsettled(current)) return false;
        const base = (data !== undefined && pollInterval(data)) || 2_000;
        return Math.min(base * 2 ** Math.min(failures.current, 10), MAX_BACKOFF_MS);
      }
      return data === undefined ? false : pollInterval(data);
    },
    refetchOnWindowFocus: unsettled,
    refetchOnReconnect: unsettled,
  });

  // The key as a string, so the callback below is stable for as long as
  // the key's value is, whatever array instance the caller passes.
  const keyHash = JSON.stringify(queryKey);
  const applyResult = useCallback(
    (next: T) => {
      const key = JSON.parse(keyHash) as QueryKey;
      // Order matters: cancelling first restores the pre-fetch state and
      // makes the in-flight load's eventual answer a no-op; only then is
      // the mutation's (newer) result written.
      void queryClient.cancelQueries({ queryKey: key });
      failures.current = 0;
      queryClient.setQueryData<T>(key, next);
    },
    [queryClient, keyHash],
  );

  const { refetch: queryRefetch } = query;
  const refetch = useCallback(() => {
    void queryRefetch();
  }, [queryRefetch]);

  const data = query.data ?? null;
  const failed = query.error !== null;
  return {
    data,
    error: failed ? friendlyMessage(query.error) : null,
    retrying: failed && isTransientError(query.error) && (data === null || pollInterval(data) !== false),
    refetch,
    applyResult,
  };
}
