import { useCallback, useLayoutEffect, useSyncExternalStore, type RefObject } from "react";

export function useWorkspaceMediaQuery(query: string) {
  const subscribe = useCallback((onChange: () => void) => {
    const media = window.matchMedia(query);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [query]);
  return useSyncExternalStore(
    subscribe,
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export function useWorkspaceSheet(open: boolean, closeButton: RefObject<HTMLButtonElement | null>) {
  useLayoutEffect(() => {
    if (!open) return;
    const workspace = document.querySelector<HTMLElement>(".workspace");
    const wasInert = workspace?.inert ?? false;
    if (workspace) workspace.inert = true;
    closeButton.current?.focus({ preventScroll: true });
    return () => {
      if (workspace) workspace.inert = wasInert;
    };
  }, [open, closeButton]);
}
