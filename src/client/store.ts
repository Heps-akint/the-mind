import { create } from "zustand";
import type { BootstrapResponse, RoomState, SeatId, ServerEvent } from "@shared/protocol";
import { recordRun, type RunRecord } from "@client/memory";

export type ConnectionState =
  | "idle"
  | "bootstrapping"
  | "connecting"
  | "open"
  | "reconnecting"
  | "closed"
  | "replaced"
  | "refused";

export type BannerTone = "neutral" | "success" | "warning" | "danger";
// Drives the one-off visual that accompanies a banner (table flash, line glow).
export type BannerEffect = "life_lost" | null;

export interface BannerState {
  effect: BannerEffect;
  tone: BannerTone;
  /** Null when the table itself already says it, and only the effect is wanted. */
  text: string | null;
}

// How long the table stays as it was after something big, before asking for your hand.
// A cleared level needs time for its melody to replay over the finished line.
const LEVEL_CLEAR_HOLD_MS = 2200;
// A mistake or a star needs time to see which cards went.
const CARDS_OUT_HOLD_MS = 1900;

function tableHoldMs(event: ServerEvent): number {
  if (event.type === "level_cleared" || event.type === "game_won") {
    return LEVEL_CLEAR_HOLD_MS;
  }
  const cardsWentOut = event.type === "misplay_resolved"
    || event.type === "game_lost"
    || (event.type === "scan_state_changed" && event.resolved && event.accepted);
  return cardsWentOut ? CARDS_OUT_HOLD_MS : 0;
}

interface RoomStoreState {
  snapshot: RoomState | null;
  seatId: SeatId | null;
  connectionState: ConnectionState;
  error: string | null;
  banner: BannerState | null;
  /** Server time until which the table stays up, showing what just happened. */
  tableHoldUntilMs: number | null;
  /** Server clock minus this device's clock, so both of you go live at the same moment. */
  clockOffsetMs: number | null;
  runRecord: RunRecord | null;
  nowMs: number;
  clockMode: "real" | "virtual";
  setBootstrap: (payload: BootstrapResponse) => void;
  applyServerEvent: (event: ServerEvent) => void;
  setConnectionState: (connectionState: ConnectionState) => void;
  setError: (error: string | null) => void;
  clearBanner: () => void;
  advanceTime: (milliseconds: number) => void;
  tickRealClock: () => void;
  reset: () => void;
}

function bannerFromEvent(event: ServerEvent): BannerState | null {
  switch (event.type) {
    case "card_played":
    case "room_snapshot":
    case "player_presence_changed":
    case "level_started":
    case "level_cleared":
    case "game_won":
      return null;
    case "pause_state_changed":
      // The middle of the table already says what happened.
      return null;
    case "misplay_resolved":
      return {
        effect: "life_lost",
        tone: "danger",
        text: null
      };
    case "scan_state_changed":
      return event.resolved && !event.accepted
        ? { effect: null, tone: "neutral", text: "Star kept for later." }
        : null;
    case "game_lost":
      return {
        effect: "life_lost",
        tone: "danger",
        text: null
      };
    case "room_error":
      return {
        effect: null,
        tone: "danger",
        text: event.message
      };
  }
}

function textStateFromSnapshot(snapshot: RoomState | null, nowMs: number): string {
  if (!snapshot) {
    return JSON.stringify({
      mode: "loading",
      layout: "top=remote,bottom=self,center=pile"
    });
  }

  const self = snapshot.players[snapshot.viewerSeatId];
  const other = snapshot.players[snapshot.viewerSeatId === "host" ? "guest" : "host"];
  return JSON.stringify({
    layout: "top=remote,bottom=self,center=pile",
    phase: snapshot.phase,
    level: snapshot.currentLevel,
    lives: snapshot.lives,
    scans: snapshot.scans,
    focusRemainingMs:
      snapshot.transitionEndsAt === null ? 0 : Math.max(0, snapshot.transitionEndsAt - nowMs),
    self: {
      seatId: self.seatId,
      name: self.displayName,
      hand: self.hand,
      handCount: self.handCount,
      connected: self.connected,
      ready: self.ready
    },
    remote: {
      seatId: other.seatId,
      name: other.displayName,
      handCount: other.handCount,
      connected: other.connected,
      ready: other.ready
    },
    inviteLink: snapshot.inviteLink,
    pile: snapshot.pile.slice(-12).map((card) => ({
      seatId: card.seatId,
      value: card.value,
      resolution: card.resolution
    })),
    pendingRequest: snapshot.pendingRequest,
    summary: snapshot.summary
  });
}

const initialNow = Date.now();

export const useRoomStore = create<RoomStoreState>((set) => ({
  snapshot: null,
  seatId: null,
  connectionState: "idle",
  error: null,
  banner: null,
  tableHoldUntilMs: null,
  clockOffsetMs: null,
  runRecord: null,
  nowMs: initialNow,
  clockMode: "real",
  setBootstrap: (payload) =>
    set({
      snapshot: payload.snapshot,
      seatId: payload.seatId,
      connectionState: "connecting",
      error: null
    }),
  applyServerEvent: (event) =>
    set((state) => {
      const nextSnapshot = "snapshot" in event ? event.snapshot : (event.snapshot ?? state.snapshot);
      // Messages only ever arrive late, so the biggest gap seen is the closest to the truth.
      const clockOffsetMs = Math.max(state.clockOffsetMs ?? Number.NEGATIVE_INFINITY, event.serverTime - Date.now());
      const holdMs = tableHoldMs(event);
      const roundRestarted = nextSnapshot?.phase === "focus_transition" || nextSnapshot?.phase === "in_round";
      const runOver = event.type === "game_won" || event.type === "game_lost";

      return {
        snapshot: nextSnapshot,
        clockOffsetMs,
        nowMs: state.clockMode === "real" ? Date.now() + clockOffsetMs : state.nowMs,
        error: null,
        banner: bannerFromEvent(event) ?? state.banner,
        tableHoldUntilMs: holdMs > 0
          ? Date.now() + clockOffsetMs + holdMs
          : roundRestarted ? null : state.tableHoldUntilMs,
        runRecord: runOver && nextSnapshot
          ? recordRun(nextSnapshot.currentLevel)
          : nextSnapshot?.phase === "won" || nextSnapshot?.phase === "lost" ? state.runRecord : null
      };
    }),
  setConnectionState: (connectionState) =>
    set({
      connectionState
    }),
  setError: (error) =>
    set({
      error,
      banner: error
        ? {
            effect: null,
            tone: "danger",
            text: error
          }
        : null
    }),
  clearBanner: () =>
    set({
      banner: null
    }),
  advanceTime: (milliseconds) =>
    set((state) => ({
      clockMode: "virtual",
      nowMs: state.nowMs + milliseconds
    })),
  tickRealClock: () =>
    set((state) =>
      state.clockMode === "real"
        ? {
            nowMs: Date.now() + (state.clockOffsetMs ?? 0)
          }
        : state
    ),
  reset: () =>
    set({
      snapshot: null,
      seatId: null,
      connectionState: "idle",
      error: null,
      banner: null,
      tableHoldUntilMs: null,
      clockOffsetMs: null,
      runRecord: null,
      nowMs: Date.now(),
      clockMode: "real"
    })
}));

/** The server's clock, as best this device can tell. */
export function serverNow(): number {
  const { clockMode, clockOffsetMs, nowMs } = useRoomStore.getState();
  return clockMode === "virtual" ? nowMs : Date.now() + (clockOffsetMs ?? 0);
}

export function installClientTestHooks(): void {
  window.render_game_to_text = () => textStateFromSnapshot(useRoomStore.getState().snapshot, serverNow());
  window.advanceTime = (milliseconds: number) => {
    useRoomStore.getState().advanceTime(milliseconds);
  };
}

declare global {
  interface Window {
    render_game_to_text: () => string;
    advanceTime: (milliseconds: number) => void;
  }
}


