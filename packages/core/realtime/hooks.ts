"use client";

import { useEffect, useSyncExternalStore } from "react";
import type { WSEventType } from "../types";
import { useOptionalWS, useWS, type WSStatus } from "./provider";

const noopSubscribe = () => () => {};
const getNullStatus = (): WSStatus | null => null;

type EventHandler = (payload: unknown, actorId?: string, actorType?: string) => void;

/**
 * Hook that subscribes to a WebSocket event and calls the handler.
 * Automatically unsubscribes on cleanup.
 */
export function useWSEvent(event: WSEventType, handler: EventHandler) {
  const { subscribe } = useWS();

  useEffect(() => {
    const unsub = subscribe(event, handler);
    return unsub;
  }, [event, handler, subscribe]);
}

/**
 * Hook that registers a callback to run on WebSocket reconnection.
 * Useful for refetching component-local data after a network interruption.
 */
export function useWSReconnect(callback: () => void) {
  const { onReconnect } = useWS();

  useEffect(() => {
    const unsub = onReconnect(callback);
    return unsub;
  }, [callback, onReconnect]);
}

/** Live connection state of the workspace WebSocket. */
export function useWSStatus(): WSStatus {
  const { subscribeStatus, getStatus } = useWS();
  return useSyncExternalStore(subscribeStatus, getStatus, () => "offline");
}

/** Like `useWSStatus`, returning null instead of throwing outside `WSProvider`. */
export function useOptionalWSStatus(): WSStatus | null {
  const ctx = useOptionalWS();
  return useSyncExternalStore(
    ctx?.subscribeStatus ?? noopSubscribe,
    ctx?.getStatus ?? getNullStatus,
    getNullStatus,
  );
}
