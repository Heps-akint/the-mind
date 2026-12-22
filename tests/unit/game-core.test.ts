import { describe, expect, it } from "vitest";
import {
  bootstrapSeat,
  createPublicRoomState,
  createRoomEngineState,
  levelRewards,
  liftHand,
  maybeAdvanceTimedPhase,
  requestRematch,
  placeHand,
  requestPause,
  requestScan,
  respondScan,
  playLowestCard,
  setConnectionState,
  type DebugRoomPreset,
  type RoomEngineState
} from "@shared/game-core";

function makeLiveState(level: number, debugPreset: DebugRoomPreset): RoomEngineState {
  let state = createRoomEngineState({
    roomId: "room-a",
    seed: debugPreset.seed ?? 1234,
    now: 1,
    debugPreset
  });
  state = bootstrapSeat(state, "host", 10);
  state = bootstrapSeat(state, "guest", 20);
  state = {
    ...state,
    currentLevel: level,
    phase: "between_levels",
    // Level 1 was dealt when they sat down. Clear it so this level gets dealt instead.
    players: {
      guest: { ...state.players.guest, hand: [] },
      host: { ...state.players.host, hand: [] }
    }
  };
  state = placeHand(state, "host", 30).state;
  state = placeHand(state, "guest", 40).state;
  return maybeAdvanceTimedPhase(state, (state.transitionEndsAt ?? 40) + 1);
}

describe("game core", () => {
  it("maps level rewards correctly", () => {
    expect(levelRewards(1)).toEqual({ life: false, scan: false });
    expect(levelRewards(2)).toEqual({ life: false, scan: true });
    expect(levelRewards(3)).toEqual({ life: true, scan: false });
    expect(levelRewards(8)).toEqual({ life: false, scan: true });
    expect(levelRewards(9)).toEqual({ life: true, scan: false });
  });

  it("resolves a misplay by burning a life and discarding lower hidden cards", () => {
    const state = makeLiveState(2, {
      deals: {
        2: {
          host: [40, 80],
          guest: [25, 60]
        }
      }
    });

    const update = playLowestCard(state, "host", 100);

    expect(update.eventType).toBe("misplay_resolved");
    expect(update.state.lives).toBe(1);
    expect(update.state.players.host.hand).toEqual([80]);
    expect(update.state.players.guest.hand).toEqual([60]);
    expect(update.state.pile.map((card) => card.value)).toEqual([25, 40]);
    expect(update.state.summary).toMatchObject({
      kind: "misplay",
      playedCard: 40,
      livesRemaining: 1
    });
  });

  it("stops for a pause until both hands go back down", () => {
    const state = makeLiveState(1, { deals: { 1: { host: [33], guest: [64] } } });

    const paused = requestPause(state, "host", 5000).state;
    expect(paused.phase).toBe("paused");
    expect(paused.pendingRequest).toEqual({ cause: "asked", kind: "pause", requesterSeatId: "host" });

    // Asking for the pause isn't the same as being ready to carry on.
    const oneDown = placeHand(paused, "guest", 5100).state;
    expect(oneDown.phase).toBe("paused");
    const bothDown = placeHand(oneDown, "host", 5200).state;
    expect(bothDown.phase).toBe("focus_transition");

    const live = maybeAdvanceTimedPhase(bothDown, bothDown.transitionEndsAt ?? 0);
    expect(live.phase).toBe("in_round");
    expect(live.pendingRequest).toBeNull();
    expect(live.players.host.hand).toEqual([33]);
  });

  it("deals the hand before anyone commits, and only starts once both hands stay down", () => {
    let state = createRoomEngineState({ roomId: "room-a", seed: 1234, now: 1 });
    state = bootstrapSeat(state, "host", 10);
    state = bootstrapSeat(state, "guest", 20);
    expect(state.phase).toBe("between_levels");
    expect(state.players.host.hand).toHaveLength(1);
    const dealt = [...state.players.host.hand];

    state = placeHand(state, "host", 1000).state;
    state = placeHand(state, "guest", 1100).state;
    expect(state.phase).toBe("focus_transition");

    // Letting go part-way stops the countdown, and leaves the other hand where it is.
    state = liftHand(state, "host", 2000).state;
    expect(state.phase).toBe("between_levels");
    expect(state.transitionEndsAt).toBeNull();
    expect(state.players.host.ready).toBe(false);
    expect(state.players.guest.ready).toBe(true);
    expect(maybeAdvanceTimedPhase(state, 9999).phase).toBe("between_levels");

    state = placeHand(state, "host", 3000).state;
    const endsAt = state.transitionEndsAt ?? 0;
    // Letting go after the ring closes is just letting go.
    state = liftHand(state, "host", endsAt + 20).state;
    expect(state.phase).toBe("in_round");
    expect(state.players.host.hand).toEqual(dealt);
  });

  it("stops after a mistake and after a star, but not when the level's over", () => {
    const deals = { 2: { guest: [25, 60], host: [40, 80] } };
    const mistake = playLowestCard(makeLiveState(2, { deals }), "host", 5000).state;
    expect(mistake.phase).toBe("paused");
    expect(mistake.pendingRequest).toMatchObject({ cause: "misplay", kind: "pause" });

    const asked = requestScan(makeLiveState(2, { deals }), "host", 5000).state;
    const star = respondScan(asked, "guest", true, 5100).state;
    expect(star.phase).toBe("paused");
    expect(star.pendingRequest).toMatchObject({ cause: "star", kind: "pause" });

    const lastCards = playLowestCard(makeLiveState(1, { deals: { 1: { guest: [10], host: [90] } } }), "host", 5000).state;
    expect(lastCards.phase).toBe("between_levels");
    expect(lastCards.lives).toBe(1);
  });

  it("never plays a card you weren't looking at", () => {
    const state = makeLiveState(2, { deals: { 2: { guest: [95, 96], host: [1, 2] } } });
    const once = playLowestCard(state, "host", 5000, 1).state;
    const twice = playLowestCard(once, "host", 5010, 1).state;
    expect(twice.players.host.hand).toEqual([2]);
    expect(twice.pile.map((card) => card.value)).toEqual([1]);
  });

  it("stops the round when someone's connection drops", () => {
    const state = makeLiveState(1, { deals: { 1: { guest: [64], host: [33] } } });
    const dropped = setConnectionState(state, "guest", false, 5000).state;
    expect(dropped.phase).toBe("paused");
    expect(dropped.pendingRequest).toMatchObject({ cause: "dropped", requesterSeatId: "guest" });

    // Dropping during the countdown takes that hand off the table.
    const counting = placeHand(placeHand(dropped, "host", 6000).state, "guest", 6000).state;
    const droppedAgain = setConnectionState(counting, "guest", false, 6500).state;
    expect(droppedAgain.phase).toBe("paused");
    expect(droppedAgain.players.host.ready).toBe(true);
    expect(droppedAgain.players.guest.ready).toBe(false);
  });

  it("resolves a scan vote by discarding each lowest card once", () => {
    const state = makeLiveState(2, {
      deals: {
        2: {
          host: [10, 90],
          guest: [20, 95]
        }
      }
    });

    const requested = requestScan(state, "host", 60).state;
    const resolved = respondScan(requested, "guest", true, 70);

    expect(resolved.eventType).toBe("scan_state_changed");
    expect(resolved.state.scans).toBe(0);
    expect(resolved.state.players.host.hand).toEqual([90]);
    expect(resolved.state.players.guest.hand).toEqual([95]);
    expect(resolved.state.pile.map((card) => card.value)).toEqual([10, 20]);
    expect(resolved.state.summary).toMatchObject({
      kind: "scan",
      scansRemaining: 0
    });
  });

  it("hides the other player's cards in public snapshots", () => {
    const state = makeLiveState(1, {
      deals: {
        1: {
          host: [11],
          guest: [88]
        }
      }
    });

    const hostView = createPublicRoomState(
      state,
      "host",
      "https://example.com",
      {
        host: "host-token",
        guest: "guest-token"
      },
      90
    );

    expect(hostView.players.host.hand).toEqual([11]);
    expect(hostView.players.guest.hand).toEqual([]);
    expect(hostView.inviteLink).toBe("https://example.com/room/room-a#guest-token");
  });

  it("deals a fresh shuffle on rematch in the same room", () => {
    let state = createRoomEngineState({
      roomId: "room-a",
      seed: 1234,
      now: 1
    });
    state = bootstrapSeat(state, "host", 10);
    state = bootstrapSeat(state, "guest", 20);
    state = placeHand(state, "host", 30).state;
    const started = placeHand(state, "guest", 40).state;
    const firstRun = maybeAdvanceTimedPhase(started, started.transitionEndsAt ?? 0);
    const firstHands = {
      host: [...firstRun.players.host.hand],
      guest: [...firstRun.players.guest.hand]
    };

    const lostState: RoomEngineState = {
      ...firstRun,
      phase: "lost",
      lives: 0,
      pendingRequest: null,
      transitionEndsAt: null
    };

    const hostRequested = requestRematch(lostState, "host", 50).state;
    const rematched = requestRematch(hostRequested, "guest", 60).state;

    expect(rematched.phase).toBe("between_levels");
    expect(rematched.seed).not.toBe(lostState.seed);

    const rematchReadyHost = placeHand(rematched, "host", 70).state;
    const rematchStarted = placeHand(rematchReadyHost, "guest", 80).state;

    expect({
      host: rematchStarted.players.host.hand,
      guest: rematchStarted.players.guest.hand
    }).not.toEqual(firstHands);
  });
});


