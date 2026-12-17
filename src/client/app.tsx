import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "motion/react";
import { startTransition, useEffect, useEffectEvent, useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode, Ref, RefObject } from "react";
import {
  bootstrapResponseSchema,
  clientEventSchema,
  createRoomResponseSchema,
  FOCUS_TRANSITION_MS,
  MAX_LEVEL,
  roomIdSchema,
  serverEventSchema,
  STARTING_LIVES,
  STARTING_SCANS,
  type ClientEvent,
  type RoomState,
  type SeatId
} from "@shared/protocol";
import { useRoomStore } from "@client/store";
import { useRoomSounds, useSoundSettings, useTableSounds } from "@client/card-sound";
import { APP_VERSION, PROTOCOL_VERSION } from "@shared/version";

type RouteState =
  | { kind: "landing" }
  | { kind: "room"; roomId: string; token: string | null };

type Player = RoomState["players"]["host"];

const ROOM_TOKEN_STORAGE_PREFIX = "the-mind:room-token:";
const revealEase = [0.22, 1, 0.36, 1] as const;
const cardSpring = {
  damping: 30,
  mass: 0.8,
  stiffness: 360,
  type: "spring"
} as const;

function roomTokenStorageKey(roomId: string): string {
  return `${ROOM_TOKEN_STORAGE_PREFIX}${roomId}`;
}

function readStoredRoomToken(roomId: string): string | null {
  try {
    return window.sessionStorage.getItem(roomTokenStorageKey(roomId));
  } catch {
    return null;
  }
}

function persistRoomToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(roomTokenStorageKey(roomId), token);
  } catch {
    // Private browsing can block storage. The live URL still carries the token.
  }
}

function clearStoredRoomToken(roomId: string): void {
  try {
    window.sessionStorage.removeItem(roomTokenStorageKey(roomId));
  } catch {
    // Nothing else to clear.
  }
}

function parseRoute(url: URL): RouteState {
  const match = /^\/room\/([a-z0-9]+)$/u.exec(url.pathname);
  if (!match) {
    return { kind: "landing" };
  }

  const roomId = roomIdSchema.safeParse(match[1] ?? "");
  if (!roomId.success) {
    return { kind: "landing" };
  }

  return {
    kind: "room",
    roomId: roomId.data,
    token: url.hash ? url.hash.slice(1) : readStoredRoomToken(roomId.data)
  };
}

function selfAndOther(snapshot: RoomState) {
  const self = snapshot.players[snapshot.viewerSeatId];
  const otherSeatId: SeatId = snapshot.viewerSeatId === "host" ? "guest" : "host";
  return { other: snapshot.players[otherSeatId], self };
}

function classes(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

function countLabel(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Where a card value sits along the 1 to 100 line, as a percentage. */
function linePosition(value: number): string {
  return `${((clampNumber(value, 1, 100) - 1) / 99) * 100}%`;
}

/** A small, stable tilt per card so the pile looks dropped by hand rather than stacked by a machine. */
function cardTilt(value: number): number {
  return ((value * 37) % 11) - 5;
}

function buttonClass(kind: "primary" | "secondary" | "text" | "ink"): string {
  return classes("ui-button", `ui-button-${kind}`);
}

function describePresence(player: Player): string {
  return player.connected ? "Here" : "Away";
}

function isRoundLive(snapshot: RoomState, nowMs: number): boolean {
  return snapshot.phase === "in_round"
    || (
      snapshot.phase === "focus_transition"
      && snapshot.transitionEndsAt !== null
      && nowMs >= snapshot.transitionEndsAt
    );
}

function useHandFanLayout(measureRef: RefObject<HTMLDivElement | null>, cardCount: number) {
  const [availableSize, setAvailableSize] = useState({ height: 180, width: 640 });

  useEffect(() => {
    const element = measureRef.current;
    if (!element) {
      return undefined;
    }

    const updateSize = () => {
      const rect = element.getBoundingClientRect();
      setAvailableSize({ height: rect.height, width: rect.width });
    };
    updateSize();

    const observer = new ResizeObserver(updateSize);
    observer.observe(element);
    return () => observer.disconnect();
  }, [measureRef]);

  const compact = availableSize.width < 560;
  const usableWidth = Math.max(availableSize.width - (compact ? 8 : 16), 0);
  const baseMaxCardWidth = compact ? 104 : 128;
  // Leave room above the cards for the active card's lift.
  const heightLimitedCardWidth = Math.floor(Math.max(44, (availableSize.height - 22) / 1.4));
  const maxCardWidth = Math.max(44, Math.min(baseMaxCardWidth, heightLimitedCardWidth));
  const minCardWidth = Math.min(compact ? 60 : 72, maxCardWidth);
  const preferredVisibleStep = compact ? 26 : 38;
  const relaxedGap = compact ? 8 : 14;
  const overlapCount = Math.max(cardCount - 1, 0);
  const cardWidth = cardCount <= 1
    ? maxCardWidth
    : clampNumber(
        Math.round(usableWidth - preferredVisibleStep * overlapCount),
        minCardWidth,
        maxCardWidth
      );
  const step = cardCount <= 1
    ? cardWidth
    : Math.max(0, Math.min(cardWidth + relaxedGap, (usableWidth - cardWidth) / overlapCount));
  const cardHeight = Math.round(cardWidth * 1.4);
  const totalWidth = cardCount === 0 ? 0 : cardWidth + step * overlapCount;
  const valueFontSize = clampNumber(Math.round(cardWidth * 0.56), cardWidth < 62 ? 26 : 32, 76);
  const useCornerValue = step < cardWidth * 0.72;

  return { cardHeight, cardWidth, step, totalWidth, useCornerValue, valueFontSize };
}

async function readJsonOrThrow(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text.trim()) {
    throw new Error("Empty response.");
  }
  return JSON.parse(text);
}

export function App() {
  const [route, setRoute] = useState<RouteState>(() => parseRoute(new URL(window.location.href)));

  useEffect(() => {
    const handleLocation = () => setRoute(parseRoute(new URL(window.location.href)));
    window.addEventListener("popstate", handleLocation);
    window.addEventListener("hashchange", handleLocation);
    return () => {
      window.removeEventListener("popstate", handleLocation);
      window.removeEventListener("hashchange", handleLocation);
    };
  }, []);

  useEffect(() => {
    if (route.kind !== "room" || !route.token) {
      return;
    }
    persistRoomToken(route.roomId, route.token);
    if (window.location.hash) {
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
    }
  }, [route]);

  useEffect(() => {
    const timer = window.setInterval(() => useRoomStore.getState().tickRealClock(), 200);
    return () => window.clearInterval(timer);
  }, []);

  return (
    // "user" turns movement off (fades stay) for anyone who's asked their system for less motion.
    <MotionConfig reducedMotion="user">
      <main className="app-shell">
        {route.kind === "landing" ? (
          <LandingScreen />
        ) : (
          <RoomScreen roomId={route.roomId} token={route.token} />
        )}
      </main>
    </MotionConfig>
  );
}

/* ------------------------------------------------------------------ */
/* Title table                                                         */
/* ------------------------------------------------------------------ */

// A clean round drawn on the title table's line: amber is you, blue is them.
const titleRound: Array<{ value: number; source: "self" | "partner" }> = [
  { source: "partner", value: 8 },
  { source: "self", value: 19 },
  { source: "self", value: 26 },
  { source: "partner", value: 41 },
  { source: "self", value: 57 },
  { source: "partner", value: 73 },
  { source: "partner", value: 88 },
  { source: "self", value: 96 }
];

// Long enough for the start card to reach the middle of the table before the page changes.
const START_CARD_SETTLE_MS = 650;

/**
 * The opening screen is the game table before anyone's sat down: an empty seat
 * across from you, the title where the pile goes, and a hand of two cards. You
 * start a game by playing a card, the same way you'll play every card after it.
 */
function LandingScreen() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);
  const reducedMotion = Boolean(useReducedMotion());
  const { playCard } = useTableSounds();
  const rulesTriggerRef = useRef<HTMLButtonElement | null>(null);

  const startGame = async () => {
    if (busy) {
      return;
    }
    setBusy(true);
    setError(null);
    playCard(50);
    const startedAt = Date.now();
    try {
      const response = await fetch("/api/rooms", {
        body: JSON.stringify({}),
        headers: { "content-type": "application/json" },
        method: "POST"
      });
      if (!response.ok) {
        throw new Error("Couldn't start a game. Check your connection and try again.");
      }
      const payload = createRoomResponseSchema.parse(await readJsonOrThrow(response));
      const settleMs = (reducedMotion ? 0 : START_CARD_SETTLE_MS) - (Date.now() - startedAt);
      if (settleMs > 0) {
        await new Promise((resolve) => window.setTimeout(resolve, settleMs));
      }
      window.location.assign(payload.hostInviteUrl);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : "Couldn't start a game. Try again.");
      setBusy(false);
    }
  };

  // Space plays the start card, the same key that plays your lowest card in a round.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (rulesOpen || event.repeat) {
      return;
    }
    const target = event.target;
    // A focused button already answers Space itself.
    if (target instanceof HTMLElement && ["A", "BUTTON", "INPUT", "TEXTAREA"].includes(target.tagName)) {
      return;
    }
    if (event.key === " ") {
      event.preventDefault();
      void startGame();
    } else if (event.key.toLowerCase() === "f") {
      void toggleFullscreen();
    }
  });

  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const closeRules = () => {
    setRulesOpen(false);
    window.requestAnimationFrame(() => rulesTriggerRef.current?.focus());
  };

  return (
    <section className={classes("title-screen", busy && "title-screen-starting")}>
      <div className="title-scene" inert={rulesOpen}>
        <header className="room-bar title-bar">
          <span aria-hidden="true" />
          <LevelReadout level={1} maxLevel={MAX_LEVEL} />
          <div className="room-status">
            <ResourceIcons count={STARTING_LIVES} kind="life" label={`You start with ${countLabel(STARTING_LIVES, "life", "lives")}`} />
            <ResourceIcons count={STARTING_SCANS} kind="star" label={`You start with ${countLabel(STARTING_SCANS, "throwing star")}`} />
            <SoundToggle />
          </div>
        </header>

        <section className="game-board title-board">
          <EmptySeat />

          <div className="table-center title-center">
            {/* Title and played card share one grid cell, so one can fade out while the other arrives.
                (popLayout would do this too, but it injects a <style> tag the CSP blocks.) */}
            <AnimatePresence initial={false}>
              {busy ? (
                <motion.div
                  animate={{ opacity: 1 }}
                  className="title-played"
                  initial={{ opacity: 1 }}
                  key="played"
                >
                  <MenuCard kind="start" onPile />
                  <p className="pile-caption pile-caption-self">Setting up your table…</p>
                </motion.div>
              ) : (
                <motion.div
                  animate={{ opacity: 1, scale: 1 }}
                  className="title-lockup"
                  exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.18 } }}
                  initial={{ opacity: 0, scale: 0.97 }}
                  key="title"
                  transition={{ duration: 0.3, ease: revealEase }}
                >
                  <h1 className="title-logo">The Mind</h1>
                  <p className="title-pitch">
                    You both get cards from 1 to 100. Play them lowest to highest without talking, and see how far you get.
                  </p>
                  {error ? <p className="inline-error" role="alert">{error}</p> : null}
                </motion.div>
              )}
            </AnimatePresence>
          </div>

          <TitleLine />

          <div className="hand-zone title-hand">
            <motion.div
              animate={{ opacity: 1, y: 0 }}
              aria-label="Your hand"
              className="menu-hand"
              initial={reducedMotion ? false : { opacity: 0, y: 56 }}
              role="group"
              transition={{ ...cardSpring, delay: 0.15 }}
            >
              {busy ? null : <MenuCard kind="start" onClick={() => void startGame()} />}
              {rulesOpen ? (
                <span aria-hidden="true" className="menu-card-gap" />
              ) : (
                <MenuCard kind="rules" onClick={() => setRulesOpen(true)} ref={rulesTriggerRef} />
              )}
            </motion.div>
          </div>

          <footer className="table-actions title-foot">
            <p className="shortcut-note">Space starts a game · F full screen</p>
            <Attribution />
          </footer>
        </section>
      </div>

      <AnimatePresence>
        {rulesOpen ? <RulesCard onClose={closeRules} /> : null}
      </AnimatePresence>
    </section>
  );
}

/** The seat across the table, before anyone's in it. Mirrors the partner lane in a room. */
function EmptySeat() {
  return (
    <div className="partner-lane seat-empty">
      <div className="partner-id">
        <i aria-hidden="true" className="presence-dot presence-empty" />
        <strong>Empty seat</strong>
        <span>Whoever gets your link sits here</span>
      </div>
      <div aria-hidden="true" className="partner-hand">
        <div className="partner-backs partner-backs-ghost">
          <i />
          <i />
        </div>
      </div>
    </div>
  );
}

/** The 1 to 100 line with a finished round on it. The dots go down in order, then light up once. */
function TitleLine() {
  return (
    <div aria-hidden="true" className="number-line title-line">
      <div className="line-scale">
        <span>1</span>
        <div className="line-track">
          {titleRound.map((play, index) => (
            <i
              className={classes("line-dot", `line-dot-${play.source}`)}
              key={play.value}
              style={{ "--order": index, left: linePosition(play.value) } as CSSProperties}
            />
          ))}
        </div>
        <span>100</span>
      </div>
    </div>
  );
}

/**
 * A menu option drawn as a card in your hand. The start card shares a layout id
 * with its copy on the pile, so playing it moves it to the middle of the table.
 */
function MenuCard({ kind, onClick, onPile = false, ref }: {
  kind: "start" | "rules";
  onClick?: () => void;
  onPile?: boolean;
  ref?: Ref<HTMLButtonElement>;
}) {
  const start = kind === "start";
  const corner = start ? "1" : "?";
  const face = (
    <>
      <span aria-hidden="true" className="menu-card-corner">{corner}</span>
      <strong>{start ? "Start a game" : "How to play"}</strong>
      <small>{start ? "You'll get a link to send" : "All the rules on one card"}</small>
      <span aria-hidden="true" className="menu-card-corner menu-card-corner-end">{corner}</span>
    </>
  );

  if (onPile) {
    return (
      <motion.div
        animate={{ rotate: -4 }}
        className="menu-card menu-card-start menu-card-on-pile"
        layoutId="start-card"
        transition={cardSpring}
      >
        {face}
      </motion.div>
    );
  }

  return (
    <motion.button
      animate={{ opacity: 1, y: start ? -10 : 0 }}
      className={classes("menu-card", start ? "menu-card-start" : "menu-card-rules")}
      initial={false}
      layout
      layoutId={start ? "start-card" : "rules-card"}
      onClick={onClick}
      ref={ref}
      transition={cardSpring}
      type="button"
      whileHover={{ y: start ? -18 : -8 }}
      whileTap={{ scale: 0.97, y: start ? -4 : 0 }}
    >
      {face}
    </motion.button>
  );
}

/** The rules, grown out of the "How to play" card in your hand. */
function RulesCard(props: { onClose: () => void }) {
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const titleId = useId();
  const { onClose } = props;

  useEffect(() => {
    closeRef.current?.focus({ preventScroll: true });
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <motion.div
      animate={{ opacity: 1 }}
      className="rules-backdrop"
      exit={{ opacity: 0, transition: { duration: 0.2 } }}
      initial={{ opacity: 0 }}
      onClick={onClose}
      transition={{ duration: 0.2 }}
    >
      <motion.section
        aria-labelledby={titleId}
        aria-modal="true"
        className="rules-card"
        layoutId="rules-card"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        transition={cardSpring}
      >
        <motion.div
          animate={{ opacity: 1, transition: { delay: 0.16, duration: 0.2 } }}
          className="rules-card-body"
          exit={{ opacity: 0, transition: { duration: 0.06 } }}
          initial={{ opacity: 0 }}
        >
          <header className="rules-card-head">
            <h2 id={titleId}>How to play</h2>
            <button aria-label="Close the rules" className="rules-close" onClick={onClose} ref={closeRef} type="button">
              <svg aria-hidden="true" viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18" /></svg>
            </button>
          </header>
          <p className="rules-card-intro">
            There are 12 levels. You get one card each on level 1, two on level 2, and so on up to 12. Cards go from 1 to 100 and you can't see each other's.
          </p>
          <div className="rules-card-columns">
            <ol className="rules-card-steps">
              <li>
                <h3>Start a game and send the link</h3>
                <p>One of you starts a game and sends the other the link. They just open it and they're in (no account or anything).</p>
              </li>
              <li>
                <h3>Both press Ready, then stop talking</h3>
                <p>You'll hear a bowl and see a ring close. From then on, no talking until the level's done.</p>
              </li>
              <li>
                <h3>Play your lowest card when it feels right</h3>
                <p>You can only ever play your lowest card. If it's low, don't sit on it too long. If it's high, give it a bit.</p>
              </li>
              <li>
                <h3>Get both hands empty</h3>
                <p>Every card has to be higher than the last one played. Empty both hands and that's the level done.</p>
              </li>
            </ol>
            <dl className="rules-card-extra">
              <div>
                <dt>If a card's played too early</dt>
                <dd>You lose a life. Any lower cards still in your hands get thrown out, so you can carry on with the level.</dd>
              </div>
              <div>
                <dt>If you're both stuck</dt>
                <dd>Either of you can ask to throw a star. If the other says yes, you both throw out your lowest card.</dd>
              </div>
              <div>
                <dt>Lives and stars</dt>
                <dd>You start with 2 lives and 1 star. Clearing levels 2, 5 and 8 gets you a star, and levels 3, 6 and 9 get you a life.</dd>
              </div>
              <div>
                <dt>Keys</dt>
                <dd><kbd>Space</kbd> plays your lowest card, <kbd>P</kbd> pauses, <kbd>T</kbd> asks for a star and <kbd>F</kbd> goes full screen.</dd>
              </div>
            </dl>
          </div>
          <button className={buttonClass("ink")} onClick={onClose} type="button">Back to the table</button>
        </motion.div>
      </motion.section>
    </motion.div>
  );
}

function SpeakerIcon(props: { on: boolean }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24">
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" />
      {props.on ? (
        <path className="icon-stroke" d="M15.5 9a4 4 0 0 1 0 6M18 6.5a7.5 7.5 0 0 1 0 11" />
      ) : (
        <path className="icon-stroke" d="M16 9.5l5 5m0-5l-5 5" />
      )}
    </svg>
  );
}

function SoundToggle() {
  const effects = useSoundSettings((state) => state.effects);
  const setEffects = useSoundSettings((state) => state.setEffects);
  return (
    <button
      aria-label="Sound"
      aria-pressed={effects}
      className={classes("icon-button", !effects && "icon-button-muted")}
      onClick={() => setEffects(!effects)}
      title={effects ? "Sound on" : "Sound off"}
      type="button"
    >
      <SpeakerIcon on={effects} />
    </button>
  );
}

function Attribution() {
  return (
    <p className="attribution">
      Unofficial fan-made version of <cite>The Mind</cite>. The game itself isn't mine, I just built a way to play it online.
      <span aria-label={`Version ${APP_VERSION}`}>v{APP_VERSION}</span>
    </p>
  );
}

function CenteredMessage(props: { title: string; body: string; action?: ReactNode }) {
  return (
    <section className="message-screen">
      <div className="message-block">
        <p className="title-logo title-logo-small">The Mind</p>
        <h1>{props.title}</h1>
        <p>{props.body}</p>
        {props.action ? <div className="message-action">{props.action}</div> : null}
      </div>
      <Attribution />
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Room                                                                */
/* ------------------------------------------------------------------ */

function RoomScreen(props: { roomId: string; token: string | null }) {
  const snapshot = useRoomStore((state) => state.snapshot);
  const connectionState = useRoomStore((state) => state.connectionState);
  const error = useRoomStore((state) => state.error);
  const banner = useRoomStore((state) => state.banner);
  const clearBanner = useRoomStore((state) => state.clearBanner);
  const levelAdvanceHoldUntilMs = useRoomStore((state) => state.levelAdvanceOverlayHoldUntilMs);
  const nowMs = useRoomStore((state) => state.nowMs);
  const reducedMotion = Boolean(useReducedMotion());
  const { reconnectNow, sendEvent } = useRoomSession(props.roomId, props.token);
  const { playCardTap } = useRoomSounds(snapshot);

  useEffect(() => {
    if (!banner) {
      return undefined;
    }
    const timer = window.setTimeout(clearBanner, 2600);
    return () => window.clearTimeout(timer);
  }, [banner, clearBanner]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!snapshot) {
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement && ["INPUT", "TEXTAREA"].includes(target.tagName)) {
        return;
      }

      const key = event.key.toLowerCase();
      const live = isRoundLive(snapshot, Date.now());
      if (key === "f") {
        void toggleFullscreen();
      } else if (live && event.key === " ") {
        event.preventDefault();
        playCardTap();
        sendEvent({ type: "play_lowest_card" });
      } else if (key === "p" && live && snapshot.pendingRequest === null) {
        sendEvent({ type: "request_pause" });
      } else if ((key === "t" || key === "s") && live && snapshot.pendingRequest === null && snapshot.scans > 0) {
        sendEvent({ type: "request_scan" });
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [playCardTap, sendEvent, snapshot]);

  if (!props.token) {
    return (
      <CenteredMessage
        action={<a className={buttonClass("secondary")} href="/">Back to the table</a>}
        body="The private part of the invite got cut off. Ask for the full link again and it should work."
        title="This link is missing a bit"
      />
    );
  }

  if (!snapshot) {
    const failed = connectionState === "error" || connectionState === "closed";
    return (
      <CenteredMessage
        action={failed ? (
          <button className={buttonClass("primary")} onClick={reconnectNow} type="button">Try again</button>
        ) : undefined}
        body={error ?? "Finding your seat…"}
        title={error ? "Couldn't get you in" : "Joining the room"}
      />
    );
  }

  const { other, self } = selfAndOther(snapshot);
  const focusRemainingMs = snapshot.transitionEndsAt === null
    ? 0
    : Math.max(0, snapshot.transitionEndsAt - nowMs);
  const isFocusing = snapshot.phase === "focus_transition" && focusRemainingMs > 0;
  const isRoundInteractive = isRoundLive(snapshot, nowMs);
  const canRequest = isRoundInteractive && snapshot.pendingRequest === null;
  const canRequestStar = canRequest && snapshot.scans > 0;
  const isHoldingLevelClear = levelAdvanceHoldUntilMs !== null && nowMs < levelAdvanceHoldUntilMs;
  const connectionInterrupted = connectionState === "closed"
    || connectionState === "error"
    || connectionState === "reconnecting";
  const showTable = !(
    snapshot.phase === "waiting"
    || (snapshot.phase === "between_levels" && !isHoldingLevelClear)
    || isFocusing
    || snapshot.phase === "won"
    || snapshot.phase === "lost"
  );
  const playLowestCard = () => {
    playCardTap();
    sendEvent({ type: "play_lowest_card" });
  };

  return (
    <section
      className={classes(
        "room-screen",
        `room-phase-${snapshot.phase}`,
        isFocusing && "room-focusing",
        connectionInterrupted && "room-screen-interrupted"
      )}
    >
      <header className="room-bar">
        <p className="wordmark">The Mind</p>
        <LevelReadout level={snapshot.currentLevel} maxLevel={snapshot.maxLevel} />
        <div className="room-status">
          <ResourceIcons count={snapshot.lives} kind="life" />
          <ResourceIcons count={snapshot.scans} kind="star" />
          {snapshot.inviteLink && !other.hasJoined ? (
            <span className="room-bar-invite"><CopyInviteButton inviteLink={snapshot.inviteLink} /></span>
          ) : null}
          <SettingsMenu
            inviteLink={snapshot.inviteLink}
            name={self.displayName}
            onRename={(displayName) => sendEvent({ displayName, type: "set_name" })}
          />
        </div>
      </header>

      <AnimatePresence>
        {banner ? (
          <motion.div
            animate={{ opacity: 1, y: 0 }}
            aria-live="polite"
            className={classes("event-banner", `event-banner-${banner.tone}`)}
            exit={{ opacity: 0, y: -8, transition: { duration: 0.16 } }}
            initial={{ opacity: 0, y: -14 }}
            key={`${banner.tone}-${banner.text}`}
            role="status"
            transition={{ duration: 0.22, ease: revealEase }}
          >
            <i aria-hidden="true" />
            <strong>{banner.text}</strong>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {banner?.effect === "life_lost" && !reducedMotion ? (
        <div aria-hidden="true" className="life-flash" key={`flash-${banner.text}`} />
      ) : null}

      <section className="game-board">
        <PartnerLane phase={snapshot.phase} player={other} />

        {connectionInterrupted ? (
          <div className="reconnect-strip" role="status">
            <div>
              <strong>Connection dropped</strong>
              <span>Trying to get you back in. The table stays as it was.</span>
            </div>
            <button className={buttonClass("secondary")} onClick={reconnectNow} type="button">Retry now</button>
          </div>
        ) : null}

        <div className="table-center">
          {showTable ? (
            <div className="live-table-content">
              <PileStack
                partnerName={other.displayName}
                pile={snapshot.pile}
                reducedMotion={reducedMotion}
                selfSeatId={snapshot.viewerSeatId}
                summary={snapshot.summary}
              />
              <AnimatePresence>
                {snapshot.pendingRequest ? (
                  <PendingRequestPanel
                    key={snapshot.pendingRequest.kind}
                    selfSeatId={snapshot.viewerSeatId}
                    sendEvent={sendEvent}
                    snapshot={snapshot}
                  />
                ) : null}
              </AnimatePresence>
            </div>
          ) : (
            <TableState
              focusRemainingMs={focusRemainingMs}
              onRename={(displayName) => sendEvent({ displayName, type: "set_name" })}
              other={other}
              self={self}
              sendEvent={sendEvent}
              snapshot={snapshot}
            />
          )}
        </div>

        <NumberLine
          celebrating={isHoldingLevelClear || snapshot.phase === "won"}
          hand={self.hand}
          live={isRoundInteractive}
          pile={snapshot.pile}
          selfSeatId={snapshot.viewerSeatId}
        />

        <HandZone
          isRoundInteractive={isRoundInteractive && snapshot.pendingRequest === null && !connectionInterrupted}
          onPlay={playLowestCard}
          partnerName={other.displayName}
          phase={snapshot.phase}
          self={self}
        />

        <div className="table-actions">
          <button
            className={buttonClass("secondary")}
            disabled={!canRequest}
            onClick={() => sendEvent({ type: "request_pause" })}
            type="button"
          >
            Pause
          </button>
          <p className="shortcut-note">Space plays your lowest card · P pause · T star · F full screen</p>
          <button
            className={buttonClass("secondary")}
            disabled={!canRequestStar}
            onClick={() => sendEvent({ type: "request_scan" })}
            type="button"
          >
            Throw star
          </button>
        </div>
      </section>
    </section>
  );
}

function LevelReadout(props: { level: number; maxLevel: number }) {
  return (
    <div className="level-readout" aria-label={`Level ${props.level} of ${props.maxLevel}`}>
      <strong>Level {props.level}</strong>
      <span className="level-track" aria-hidden="true">
        {Array.from({ length: props.maxLevel }, (_, index) => (
          <i
            className={classes(index + 1 < props.level && "level-done", index + 1 === props.level && "level-current")}
            key={index}
          />
        ))}
      </span>
      <span className="level-of">of {props.maxLevel}</span>
    </div>
  );
}

function ResourceIcons(props: { kind: "life" | "star"; count: number; label?: string }) {
  const label = props.label
    ?? (props.kind === "life" ? countLabel(props.count, "life", "lives") : countLabel(props.count, "throwing star"));
  const shown = Math.min(props.count, 5);
  return (
    <div aria-label={label} className={classes("resource", `resource-${props.kind}`)} role="img" title={label}>
      {Array.from({ length: shown }, (_, index) => (
        <motion.svg
          animate={{ opacity: 1, scale: 1 }}
          initial={{ opacity: 0, scale: 0.4 }}
          key={index}
          transition={{ duration: 0.24, ease: revealEase }}
          viewBox="0 0 24 24"
        >
          {props.kind === "life" ? (
            <path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.6a4.3 4.3 0 0 1 7.5 2.7c0 5.6-7.5 10.2-7.5 10.2Z" />
          ) : (
            <path d="M12 2.5l2.6 6.9 6.9 2.6-6.9 2.6L12 21.5l-2.6-6.9L2.5 12l6.9-2.6Z" />
          )}
        </motion.svg>
      ))}
      {props.count === 0 ? <span className="resource-none">0</span> : null}
      {props.count > 5 ? <span className="resource-extra">+{props.count - 5}</span> : null}
    </div>
  );
}

function TableState(props: {
  snapshot: RoomState;
  self: Player;
  other: Player;
  focusRemainingMs: number;
  sendEvent: (event: ClientEvent) => void;
  onRename: (name: string) => void;
}) {
  const { other, self, snapshot } = props;

  let content: ReactNode;
  let key: string;

  if (snapshot.phase === "waiting") {
    key = "waiting";
    content = (
      <>
        <h2>{other.hasJoined ? "You're both here" : "Waiting for your partner"}</h2>
        <p>
          {other.hasJoined
            ? "Setting things up…"
            : "Send them the link. They just open it and they're in (no account needed)."}
        </p>
        {snapshot.inviteLink && !other.hasJoined ? <CopyInviteButton inviteLink={snapshot.inviteLink} primary /> : null}
        <NameEditor key={self.displayName} onSubmit={props.onRename} value={self.displayName} />
      </>
    );
  } else if (snapshot.phase === "focus_transition") {
    key = "focus";
    const progress = clampNumber(props.focusRemainingMs / FOCUS_TRANSITION_MS, 0, 1);
    content = (
      <>
        <div className="focus-ring" style={{ "--focus-progress": progress } as CSSProperties}>
          <svg aria-hidden="true" viewBox="0 0 120 120">
            <circle className="focus-ring-track" cx="60" cy="60" r="54" />
            <circle className="focus-ring-fill" cx="60" cy="60" pathLength="1" r="54" />
          </svg>
          <strong>{Math.max(1, Math.ceil(props.focusRemainingMs / 1000))}</strong>
        </div>
        <h2>No more talking</h2>
        <p>Cards are live once the ring closes.</p>
      </>
    );
  } else if (snapshot.phase === "won" || snapshot.phase === "lost") {
    key = snapshot.phase;
    const won = snapshot.phase === "won";
    const reached = snapshot.summary && "level" in snapshot.summary ? snapshot.summary.level : snapshot.currentLevel;
    content = (
      <>
        <h2>{won ? "All 12 levels done" : "Out of lives"}</h2>
        <p>{won ? "That's the whole game done. Not bad at all." : `You got to level ${reached}. Want another go?`}</p>
        <ReadinessRow other={other} self={self} />
        <button
          className={buttonClass("primary")}
          disabled={self.ready}
          onClick={() => props.sendEvent({ type: "request_rematch" })}
          type="button"
        >
          {self.ready ? `Waiting for ${other.displayName}` : "Play again"}
        </button>
      </>
    );
  } else {
    key = `ready-${snapshot.currentLevel}`;
    const cleared = snapshot.summary?.kind === "level_cleared" ? snapshot.summary : null;
    content = (
      <>
        {cleared ? <p className="state-kicker">Level {cleared.level} done</p> : null}
        <h2>Level {snapshot.currentLevel}</h2>
        <p>You each get {countLabel(snapshot.currentLevel, "card")} this time.</p>
        {cleared && (cleared.rewards.life || cleared.rewards.scan) ? (
          <div className="reward-row">
            {cleared.rewards.life ? <span className="reward reward-life">+1 life</span> : null}
            {cleared.rewards.scan ? <span className="reward reward-star">+1 throwing star</span> : null}
          </div>
        ) : null}
        <ReadinessRow other={other} self={self} />
        <button
          className={buttonClass("primary")}
          disabled={!snapshot.canStartLevel}
          onClick={() => props.sendEvent({ type: "ready_for_level" })}
          type="button"
        >
          {self.ready ? `Waiting for ${other.displayName}` : "Ready"}
        </button>
      </>
    );
  }

  return (
    <motion.div
      animate={{ opacity: 1, y: 0 }}
      className={classes("state-message", key === "focus" && "state-message-focus")}
      initial={{ opacity: 0, y: 10 }}
      key={key}
      transition={{ duration: 0.26, ease: revealEase }}
    >
      {content}
    </motion.div>
  );
}

function ReadinessRow(props: { self: Player; other: Player }) {
  return (
    <ul className="readiness" aria-label="Who is ready">
      <li className={classes("readiness-self", props.self.ready && "is-ready")}>
        <i aria-hidden="true" />{props.self.ready ? "You're ready" : "You're not ready yet"}
      </li>
      <li className={classes("readiness-partner", props.other.ready && "is-ready")}>
        <i aria-hidden="true" />{props.other.displayName} {props.other.ready ? "is ready" : props.other.connected ? "isn't ready yet" : "is away"}
      </li>
    </ul>
  );
}

function PartnerLane(props: { player: Player; phase: RoomState["phase"] }) {
  // Until they've opened the link, it's the same empty seat you saw on the title table.
  if (!props.player.hasJoined) {
    return <EmptySeat />;
  }
  const visibleBacks = Math.min(props.player.handCount, 8);
  const presence = describePresence(props.player);
  return (
    <div className="partner-lane">
      <div className="partner-id">
        <i aria-hidden="true" className={classes("presence-dot", props.player.connected && "presence-here")} />
        <strong>{props.player.displayName}</strong>
        <span>{presence}</span>
      </div>
      <div className="partner-hand" aria-label={`${props.player.displayName} holds ${countLabel(props.player.handCount, "hidden card")}`}>
        <div className="partner-backs" aria-hidden="true">
          <AnimatePresence initial={false}>
            {Array.from({ length: visibleBacks }).map((_, index) => (
              <motion.i
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 18 }}
                initial={{ opacity: 0, y: -10 }}
                key={index}
                transition={{ duration: 0.22, ease: revealEase }}
              />
            ))}
          </AnimatePresence>
        </div>
        {props.player.handCount > 0 || props.phase === "in_round" ? (
          <span>{countLabel(props.player.handCount, "card")}</span>
        ) : null}
      </div>
    </div>
  );
}

function PileStack(props: {
  pile: RoomState["pile"];
  selfSeatId: SeatId;
  partnerName: string;
  summary: RoomState["summary"];
  reducedMotion: boolean;
}) {
  if (props.pile.length === 0) {
    return (
      <div className="empty-pile">
        <i aria-hidden="true" />
        <span>Whoever's got the lowest card goes first.</span>
      </div>
    );
  }

  const visible = props.pile.slice(-4);
  const latest = visible[visible.length - 1];
  const misplayed = props.summary?.kind === "misplay" && latest?.value === props.summary.playedCard;
  let caption = "";
  if (latest) {
    const who = latest.seatId === props.selfSeatId ? "You" : props.partnerName;
    if (misplayed) {
      caption = `${latest.value} was played too early`;
    } else if (latest.resolution === "scan_discard") {
      caption = "Thrown out with a star";
    } else if (latest.resolution === "misplay_discard") {
      caption = "Thrown out after the mistake";
    } else {
      caption = `${who} played ${latest.value}`;
    }
  }

  return (
    <div className="pile">
      <div className="pile-stack">
        {visible.map((card, index) => {
          const depth = visible.length - 1 - index;
          const fromSelf = card.seatId === props.selfSeatId;
          return (
            <motion.div
              animate={{
                opacity: depth === 0 ? 1 : 0.92 - depth * 0.18,
                rotate: depth === 0 ? cardTilt(card.value) * 0.4 : cardTilt(card.value),
                scale: depth === 0 ? 1 : 0.9,
                x: depth * -22,
                y: depth * 4
              }}
              aria-label={`${card.value}`}
              className={classes(
                "pile-card",
                depth === 0 && "pile-card-top",
                fromSelf ? "pile-card-self" : "pile-card-partner",
                card.resolution === "misplay_discard" && "pile-card-misplay",
                card.resolution === "scan_discard" && "pile-card-star",
                depth === 0 && misplayed && "pile-card-too-early"
              )}
              initial={props.reducedMotion ? false : { opacity: 0, scale: 0.94, y: fromSelf ? 70 : -70 }}
              key={`${card.value}-${card.timestamp}-${card.resolution}`}
              style={{ zIndex: 10 - depth }}
              transition={cardSpring}
            >
              {card.value}
            </motion.div>
          );
        })}
      </div>
      <p
        className={classes(
          "pile-caption",
          latest?.seatId === props.selfSeatId ? "pile-caption-self" : "pile-caption-partner",
          misplayed && "pile-caption-danger"
        )}
        key={caption}
      >
        {caption}
      </p>
    </div>
  );
}

/**
 * The 1 to 100 line under the pile. Played cards mark where the count has
 * reached; your own cards hang beneath it. The shaded stretch between the
 * last card and your lowest is the gap you are counting through.
 */
function NumberLine(props: {
  pile: RoomState["pile"];
  hand: number[];
  selfSeatId: SeatId;
  live: boolean;
  celebrating: boolean;
}) {
  const played = props.pile;
  const latest = played[played.length - 1];
  const lowest = props.hand[0];
  const gapStart = latest ? latest.value : 1;
  const showGap = props.live && lowest !== undefined && lowest > gapStart;
  let playedIndex = 0;

  return (
    <div aria-hidden="true" className={classes("number-line", props.celebrating && "number-line-celebrate")}>
      <div className="line-scale">
        <span>1</span>
        <div className="line-track">
          {showGap ? (
            <i
              className="line-gap"
              style={{
                left: linePosition(gapStart),
                width: `calc(${linePosition(lowest)} - ${linePosition(gapStart)})`
              }}
            />
          ) : null}
          {played.map((card) => {
            const order = card.resolution === "played" ? playedIndex++ : playedIndex;
            return (
              <i
                className={classes(
                  "line-dot",
                  card.seatId === props.selfSeatId ? "line-dot-self" : "line-dot-partner",
                  card.resolution === "misplay_discard" && "line-dot-misplay",
                  card.resolution === "scan_discard" && "line-dot-star",
                  card === latest && "line-dot-latest"
                )}
                key={`${card.value}-${card.timestamp}`}
                style={{ "--order": order, left: linePosition(card.value) } as CSSProperties}
              />
            );
          })}
          {latest ? (
            <b className="line-marker" style={{ left: linePosition(latest.value) }}>{latest.value}</b>
          ) : null}
          {props.hand.map((value, index) => (
            <i
              className={classes("line-tick", index === 0 && "line-tick-next")}
              key={value}
              style={{ left: linePosition(value) }}
            >
              {index === 0 ? <b>{value}</b> : null}
            </i>
          ))}
        </div>
        <span>100</span>
      </div>
    </div>
  );
}

function HandZone(props: {
  self: Player;
  partnerName: string;
  phase: RoomState["phase"];
  isRoundInteractive: boolean;
  onPlay: () => void;
}) {
  const measureRef = useRef<HTMLDivElement | null>(null);
  const handLayout = useHandFanLayout(measureRef, props.self.hand.length);
  const roundStarted = props.phase === "in_round" || props.phase === "paused" || props.phase === "focus_transition";

  return (
    <div className="hand-zone">
      <div className="hand-measure" ref={measureRef}>
        {props.self.hand.length > 0 ? (
          <div
            aria-label={`Your hand, ${countLabel(props.self.handCount, "card")}`}
            className="hand-fan"
            role="group"
            style={{
              minHeight: handLayout.cardHeight + 16,
              width: handLayout.totalWidth || undefined
            }}
          >
            <AnimatePresence initial={false}>
              {props.self.hand.map((value, index) => {
                const isActive = index === 0;
                const style = {
                  "--card-font-size": `${handLayout.valueFontSize}px`,
                  height: handLayout.cardHeight,
                  marginLeft: index === 0 ? 0 : handLayout.step - handLayout.cardWidth,
                  width: handLayout.cardWidth,
                  zIndex: props.self.hand.length - index
                } as CSSProperties;
                const playable = isActive && props.isRoundInteractive;
                return (
                  <motion.button
                    animate={{ opacity: 1, y: playable ? -10 : 0 }}
                    className={classes("hand-card", isActive ? "hand-card-active" : "hand-card-muted", playable && "hand-card-playable")}
                    disabled={!playable}
                    exit={{ opacity: 0, transition: { duration: 0.12 }, y: -60 }}
                    initial={{ opacity: 0, y: 40 }}
                    key={value}
                    layout
                    onClick={props.onPlay}
                    style={style}
                    transition={cardSpring}
                    type="button"
                    whileHover={playable ? { y: -16 } : undefined}
                    whileTap={playable ? { scale: 0.97, y: -4 } : undefined}
                  >
                    <span className={handLayout.useCornerValue && !isActive ? "card-corner-value" : ""}>{value}</span>
                    {playable ? <small>Play</small> : null}
                  </motion.button>
                );
              })}
            </AnimatePresence>
          </div>
        ) : (
          <div className="empty-hand">
            <span>{roundStarted ? `You're out of cards. It's down to ${props.partnerName} now.` : "Your cards go here."}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function PendingRequestPanel(props: {
  snapshot: RoomState;
  selfSeatId: SeatId;
  sendEvent: (event: ClientEvent) => void;
}) {
  const pending = props.snapshot.pendingRequest;
  if (!pending) {
    return null;
  }

  const partnerName = props.snapshot.players[props.selfSeatId === "host" ? "guest" : "host"].displayName;
  const isAwaitingViewer = !pending.approvals[props.selfSeatId];
  const isPause = pending.kind === "pause";
  // Whoever asked has already said yes, so the other person is the one who answers.
  const title = isPause
    ? isAwaitingViewer ? `${partnerName} paused` : "Paused"
    : isAwaitingViewer ? `${partnerName} wants to throw a star` : "Throwing a star?";
  const body = isAwaitingViewer
    ? isPause
      ? "You can talk now if you need to. Carry on when you're both ready."
      : "If you say yes, you both throw out your lowest card."
    : isPause
      ? `Waiting for ${partnerName} to carry on.`
      : `Waiting for ${partnerName} to say yes or no.`;

  return (
    <motion.div
      animate={{ opacity: 1, y: 0 }}
      className={classes("request-sheet", !isPause && "request-sheet-star")}
      exit={{ opacity: 0, transition: { duration: 0.14 }, y: 8 }}
      initial={{ opacity: 0, y: 12 }}
      role="dialog"
      aria-label={title}
      transition={{ duration: 0.22, ease: revealEase }}
    >
      <h3>{title}</h3>
      <p>{body}</p>
      {isAwaitingViewer ? (
        <div className="request-actions">
          {isPause ? (
            <button className={buttonClass("primary")} onClick={() => props.sendEvent({ type: "resume_round" })} type="button">
              Carry on
            </button>
          ) : (
            <>
              <button className={buttonClass("primary")} onClick={() => props.sendEvent({ accepted: true, type: "respond_scan" })} type="button">
                Throw it
              </button>
              <button className={buttonClass("text")} onClick={() => props.sendEvent({ accepted: false, type: "respond_scan" })} type="button">
                Not yet
              </button>
            </>
          )}
        </div>
      ) : null}
    </motion.div>
  );
}

function SettingsMenu(props: { name: string; inviteLink: string | null; onRename: (name: string) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const effects = useSoundSettings((state) => state.effects);
  const roomTone = useSoundSettings((state) => state.roomTone);
  const setEffects = useSoundSettings((state) => state.setEffects);
  const setRoomTone = useSoundSettings((state) => state.setRoomTone);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    const onPointer = (event: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="settings" ref={rootRef}>
      <button
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label="Settings"
        className={classes("icon-button", !effects && "icon-button-muted")}
        onClick={() => setOpen((value) => !value)}
        type="button"
      >
        <SpeakerIcon on={effects} />
      </button>
      <AnimatePresence>
        {open ? (
          <motion.div
            animate={{ opacity: 1, y: 0 }}
            aria-label="Settings"
            className="settings-panel"
            exit={{ opacity: 0, transition: { duration: 0.12 }, y: -4 }}
            initial={{ opacity: 0, y: -6 }}
            role="dialog"
            transition={{ duration: 0.18, ease: revealEase }}
          >
            <NameEditor key={props.name} onSubmit={props.onRename} value={props.name} />
            <Switch checked={effects} label="Sound" onChange={setEffects} />
            <Switch
              checked={roomTone && effects}
              disabled={!effects}
              hint="A low hum while you play"
              label="Room tone"
              onChange={setRoomTone}
            />
            {props.inviteLink ? <CopyInviteButton inviteLink={props.inviteLink} /> : null}
          </motion.div>
        ) : null}
      </AnimatePresence>
    </div>
  );
}

function Switch(props: { label: string; hint?: string; checked: boolean; disabled?: boolean; onChange: (value: boolean) => void }) {
  return (
    <button
      aria-checked={props.checked}
      className="switch-row"
      disabled={props.disabled}
      onClick={() => props.onChange(!props.checked)}
      role="switch"
      type="button"
    >
      <span>
        <strong>{props.label}</strong>
        {props.hint ? <small>{props.hint}</small> : null}
      </span>
      <i aria-hidden="true" className="switch-track"><b /></i>
    </button>
  );
}

function CopyInviteButton(props: { inviteLink: string; primary?: boolean }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      className={buttonClass(props.primary ? "primary" : "secondary")}
      onClick={() => {
        void navigator.clipboard.writeText(props.inviteLink).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1400);
        });
      }}
      type="button"
    >
      {copied ? "Copied" : "Copy link"}
    </button>
  );
}

function NameEditor(props: { value: string; onSubmit: (nextValue: string) => void }) {
  const [draft, setDraft] = useState(props.value);
  const inputId = useId();
  const trimmed = draft.trim();
  const unchanged = trimmed === props.value || trimmed.length === 0;
  return (
    <form
      className="name-editor"
      onSubmit={(event) => {
        event.preventDefault();
        if (!unchanged) {
          props.onSubmit(trimmed);
        }
      }}
    >
      <label htmlFor={inputId}>Your name</label>
      <div>
        <input
          autoComplete="nickname"
          id={inputId}
          maxLength={24}
          onChange={(event) => setDraft(event.target.value)}
          value={draft}
        />
        <button className={buttonClass("text")} disabled={unchanged} type="submit">Save</button>
      </div>
    </form>
  );
}

function useRoomSession(roomId: string, token: string | null) {
  const setBootstrap = useRoomStore((state) => state.setBootstrap);
  const applyServerEvent = useRoomStore((state) => state.applyServerEvent);
  const setConnectionState = useRoomStore((state) => state.setConnectionState);
  const setError = useRoomStore((state) => state.setError);
  const reset = useRoomStore((state) => state.reset);
  const [connectNonce, setConnectNonce] = useState(0);
  const socketRef = useRef<WebSocket | null>(null);
  const retryRef = useRef<number | null>(null);
  const requestRef = useRef(0);
  const intentionalCloseRef = useRef(false);

  useEffect(() => {
    if (!token) {
      return undefined;
    }

    let cancelled = false;
    requestRef.current += 1;
    const currentAttempt = requestRef.current;
    intentionalCloseRef.current = false;
    if (retryRef.current !== null) {
      window.clearTimeout(retryRef.current);
      retryRef.current = null;
    }

    setConnectionState(connectNonce === 0 ? "bootstrapping" : "reconnecting");
    setError(null);

    const bootstrapAndConnect = async () => {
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
        if (!response.ok) {
          if (response.status === 401 || response.status === 404) {
            clearStoredRoomToken(roomId);
          }
          throw new Error(
            response.status === 400
              ? "This page is out of date. Refresh it, then open the link again."
              : response.status === 401
                ? "That link doesn't work any more. Ask for a new one."
                : "Couldn't get you into the game. Try again in a sec."
          );
        }
        const payload = bootstrapResponseSchema.parse(await readJsonOrThrow(response));
        if (cancelled || currentAttempt !== requestRef.current) {
          return;
        }

        startTransition(() => setBootstrap(payload));
        setConnectionState("connecting");
        const protocol = window.location.protocol === "https:" ? "wss" : "ws";
        const socket = new WebSocket(`${protocol}://${window.location.host}${payload.wsPath}`);
        socketRef.current = socket;

        socket.addEventListener("open", () => {
          if (cancelled || currentAttempt !== requestRef.current) {
            return;
          }
          setConnectionState("open");
          socket.send(JSON.stringify(clientEventSchema.parse({
            lastEventId: useRoomStore.getState().snapshot?.eventId ?? null,
            type: "join_room"
          })));
        });

        socket.addEventListener("message", (event) => {
          const parsed = serverEventSchema.parse(JSON.parse(String(event.data)));
          startTransition(() => applyServerEvent(parsed));
        });

        socket.addEventListener("close", () => {
          if (cancelled || intentionalCloseRef.current || currentAttempt !== requestRef.current) {
            return;
          }
          setConnectionState("closed");
          retryRef.current = window.setTimeout(() => setConnectNonce((value) => value + 1), 1000);
        });

        socket.addEventListener("error", () => {
          if (cancelled || intentionalCloseRef.current || currentAttempt !== requestRef.current) {
            return;
          }
          setConnectionState("error");
          retryRef.current = window.setTimeout(() => setConnectNonce((value) => value + 1), 1000);
        });
      } catch (caughtError) {
        if (cancelled || currentAttempt !== requestRef.current) {
          return;
        }
        setConnectionState("error");
        setError(caughtError instanceof Error ? caughtError.message : "Couldn't get you into the game. Try again in a sec.");
      }
    };

    void bootstrapAndConnect();

    return () => {
      cancelled = true;
      intentionalCloseRef.current = true;
      requestRef.current += 1;
      if (retryRef.current !== null) {
        window.clearTimeout(retryRef.current);
      }
      socketRef.current?.close(1000, "Leaving room");
      socketRef.current = null;
      reset();
    };
  }, [applyServerEvent, connectNonce, reset, roomId, setBootstrap, setConnectionState, setError, token]);

  const sendEvent = (event: ClientEvent) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      setError("Connection dropped. Reconnecting…");
      return;
    }
    socket.send(JSON.stringify(clientEventSchema.parse(event)));
  };

  return {
    reconnectNow: () => setConnectNonce((value) => value + 1),
    sendEvent
  };
}

async function toggleFullscreen(): Promise<void> {
  if (!document.fullscreenElement) {
    await document.documentElement.requestFullscreen();
    return;
  }
  await document.exitFullscreen();
}
