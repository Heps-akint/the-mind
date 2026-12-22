import { startTransition, useEffect, useEffectEvent, useRef, useState } from "react";
import {
  bootstrapResponseSchema,
  clientEventSchema,
  serverEventSchema,
  type ClientEvent
} from "@shared/protocol";
import { APP_VERSION, PROTOCOL_VERSION } from "@shared/version";
import { forgetLastRoom } from "@client/memory";
import { useRoomStore } from "@client/store";

const FIRST_RETRY_MS = 400;
const MAX_RETRY_MS = 8000;
// A quiet round looks exactly like a dead connection, so check the line while nothing's happening.
const HEARTBEAT_MS = 5000;
const WAKE_CHECK_MS = 2500;
// Sent by the server when the same seat is opened somewhere else.
const REPLACED_CLOSE_CODE = 4001;

/** Trying again won't help with these, so say what will. */
function refusalMessage(status: number): string | null {
  switch (status) {
    case 400:
      return "This page is out of date. Refresh it and you'll be back in.";
    case 401:
      return "That link doesn't work any more. Ask for a new one.";
    case 404:
      return "This game's gone. Rooms close a day after anyone last used them.";
    default:
      return null;
  }
}

/**
 * Keeps this seat connected to its room: joins, watches the line, and gets back
 * in by itself after a drop. The last snapshot stays put throughout, so the
 * table doesn't vanish while it reconnects.
 */
export function useRoomSession(roomId: string, token: string | null) {
  const setBootstrap = useRoomStore((state) => state.setBootstrap);
  const applyServerEvent = useRoomStore((state) => state.applyServerEvent);
  const setConnectionState = useRoomStore((state) => state.setConnectionState);
  const setError = useRoomStore((state) => state.setError);
  const reset = useRoomStore((state) => state.reset);
  const [attempt, setAttempt] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const failuresRef = useRef(0);
  const checkLineRef = useRef<((replyWithinMs: number) => void) | null>(null);

  const reconnectNow = () => setAttempt((value) => value + 1);

  // Only a different room clears the table. A reconnect keeps it.
  useEffect(() => reset, [reset, roomId, token]);

  useEffect(() => {
    if (!token) {
      return undefined;
    }

    let cancelled = false;
    let socket: WebSocket | null = null;
    let retryTimer: number | undefined;
    let replyTimer: number | undefined;
    let heartbeat: number | undefined;

    const stopTimers = () => {
      window.clearTimeout(retryTimer);
      window.clearTimeout(replyTimer);
      window.clearInterval(heartbeat);
      replyTimer = undefined;
    };

    const lost = () => {
      if (cancelled) {
        return;
      }
      cancelled = true;
      stopTimers();
      setConnectionState("closed");
      const delay = Math.min(MAX_RETRY_MS, FIRST_RETRY_MS * 2 ** failuresRef.current);
      failuresRef.current += 1;
      retryTimer = window.setTimeout(() => setAttempt((value) => value + 1), delay);
    };

    const checkLine = (replyWithinMs: number) => {
      if (cancelled || !socket || socket.readyState !== WebSocket.OPEN || replyTimer !== undefined) {
        return;
      }
      socket.send("ping");
      replyTimer = window.setTimeout(lost, replyWithinMs);
    };
    checkLineRef.current = checkLine;

    const connect = async () => {
      setConnectionState(attempt === 0 ? "bootstrapping" : "reconnecting");
      try {
        const response = await fetch(`/api/rooms/${roomId}/bootstrap`, {
          body: JSON.stringify({
            appVersion: APP_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            token
          }),
          headers: { "content-type": "application/json" },
          method: "POST"
        });
        if (cancelled) {
          return;
        }
        const refusal = refusalMessage(response.status);
        if (refusal) {
          if (response.status !== 400) {
            forgetLastRoom(roomId);
          }
          setConnectionState("refused");
          setError(refusal);
          return;
        }
        if (!response.ok) {
          lost();
          return;
        }
        const payload = bootstrapResponseSchema.parse(await response.json());
        if (cancelled) {
          return;
        }

        startTransition(() => setBootstrap(payload));
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        socket = new WebSocket(`${protocol}://${window.location.host}${payload.wsPath}`);
        socketRef.current = socket;

        socket.addEventListener("open", () => {
          if (cancelled) {
            return;
          }
          failuresRef.current = 0;
          setConnectionState("open");
          socket?.send(JSON.stringify(clientEventSchema.parse({
            lastEventId: useRoomStore.getState().snapshot?.eventId ?? null,
            type: "join_room"
          })));
          heartbeat = window.setInterval(() => checkLine(HEARTBEAT_MS), HEARTBEAT_MS);
        });

        socket.addEventListener("message", (event) => {
          if (cancelled) {
            return;
          }
          // Anything at all from the server means the line's fine.
          window.clearTimeout(replyTimer);
          replyTimer = undefined;
          if (event.data === "pong") {
            return;
          }
          applyServerEvent(serverEventSchema.parse(JSON.parse(String(event.data))));
        });

        socket.addEventListener("close", (event) => {
          if (cancelled) {
            return;
          }
          if (event.code === REPLACED_CLOSE_CODE) {
            // Reconnecting would only kick the other tab out, and it would kick us back.
            cancelled = true;
            stopTimers();
            setConnectionState("replaced");
            return;
          }
          lost();
        });
        socket.addEventListener("error", lost);
      } catch {
        lost();
      }
    };

    void connect();

    return () => {
      cancelled = true;
      stopTimers();
      checkLineRef.current = null;
      socket?.close(1000, "Leaving room");
      if (socketRef.current === socket) {
        socketRef.current = null;
      }
    };
  }, [applyServerEvent, attempt, roomId, setBootstrap, setConnectionState, setError, token]);

  // Coming back to the tab or getting signal back is the best time to check, so don't wait for a timer.
  const onWake = useEffectEvent(() => {
    if (document.visibilityState !== "visible" || !token) {
      return;
    }
    if (useRoomStore.getState().connectionState === "closed") {
      failuresRef.current = 0;
      reconnectNow();
    } else {
      checkLineRef.current?.(WAKE_CHECK_MS);
    }
  });

  useEffect(() => {
    const listener = () => onWake();
    document.addEventListener("visibilitychange", listener);
    window.addEventListener("online", listener);
    return () => {
      document.removeEventListener("visibilitychange", listener);
      window.removeEventListener("online", listener);
    };
  }, []);

  const sendEvent = (event: ClientEvent) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError("Connection dropped. Reconnecting…");
      return;
    }
    socket.send(JSON.stringify(clientEventSchema.parse(event)));
  };

  return { reconnectNow, sendEvent };
}

/**
 * Stops the screen dimming while you're sat at the table. A good round has long
 * stretches where nobody touches anything, which is exactly when phones go to sleep.
 */
export function useStayAwake(active: boolean): void {
  useEffect(() => {
    if (!active || !("wakeLock" in navigator)) {
      return undefined;
    }
    let released = false;
    let lock: WakeLockSentinel | null = null;
    const hold = () => {
      if (document.visibilityState !== "visible") {
        return;
      }
      navigator.wakeLock.request("screen").then((sentinel) => {
        if (released) {
          void sentinel.release();
        } else {
          lock = sentinel;
        }
      }).catch(() => {
        // Low battery mode can refuse. The game still plays, the screen just might dim.
      });
    };
    hold();
    // The browser drops the lock whenever the page is hidden.
    document.addEventListener("visibilitychange", hold);
    return () => {
      released = true;
      document.removeEventListener("visibilitychange", hold);
      void lock?.release();
    };
  }, [active]);
}
