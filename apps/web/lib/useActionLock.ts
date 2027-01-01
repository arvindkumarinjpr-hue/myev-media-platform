"use client";

import { useCallback, useRef, useState } from "react";

export interface ActionControl {
  loading: boolean;
  disabled: boolean;
}

/**
 * One action at a time on a screen full of action buttons.
 *
 * Audit remediation: the detail screens tracked a single `busyAction`
 * key, which only put a spinner on the button that was clicked. Every
 * other button stayed live, so Approve followed by Reject, or two paid
 * generations, could both be sent; and whichever finished first cleared
 * the spinner of the one still running.
 *
 * `runExclusive` refuses to start while another action is in flight (a
 * ref, so it holds even for two clicks in the same tick, before React has
 * re-rendered the buttons as disabled), and `control(key)` gives each
 * button its state: a spinner on the running one, disabled on all the
 * others.
 */
export function useActionLock() {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const inFlight = useRef(false);

  /** Runs `action` unless another is in flight. Resolves to whether it ran. */
  const runExclusive = useCallback(async (key: string, action: () => Promise<void>): Promise<boolean> => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setBusyAction(key);
    try {
      await action();
      return true;
    } finally {
      inFlight.current = false;
      setBusyAction(null);
    }
  }, []);

  /** Button props for the action `key`. `alsoDisabled` is the button's own reason to be disabled, if any. */
  const control = (key: string, alsoDisabled = false): ActionControl => ({
    loading: busyAction === key,
    disabled: alsoDisabled || (busyAction !== null && busyAction !== key),
  });

  return { runExclusive, control, locked: busyAction !== null, busyAction };
}
