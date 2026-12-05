"use client";

import { useCallback, useLayoutEffect, useState } from "react";

type TransientSlot<T> = { key: string | null; value: T | null };

export function reconcileWorkspaceTransientSlot<T>(slot: TransientSlot<T>, key: string | null): TransientSlot<T> {
  return slot.key === key ? slot : { key, value: null };
}

export function useWorkspaceTransientSlot<T>(key: string | null, onDismiss?: () => void) {
  const [slot, setSlot] = useState<TransientSlot<T>>({ key, value: null });
  const current = reconcileWorkspaceTransientSlot(slot, key);
  // Invalidate before rendering so returning to a previous key cannot revive its slot.
  if (current !== slot) setSlot(current);

  useLayoutEffect(() => () => onDismiss?.(), [key, onDismiss]);

  const show = useCallback((value: T) => {
    if (key !== null) setSlot((previous) => previous.key === key ? { key, value } : previous);
  }, [key]);
  const dismiss = useCallback(() => {
    setSlot({ key, value: null });
    onDismiss?.();
  }, [key, onDismiss]);

  return { value: current.value, show, dismiss };
}
