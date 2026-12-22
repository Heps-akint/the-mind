import { AnimatePresence, MotionConfig, motion, useReducedMotion } from "motion/react";
import { useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, Ref, RefObject } from "react";
import {
  createRoomResponseSchema,
  MAX_LEVEL,
  roomIdSchema,
  STARTING_LIVES,
  STARTING_SCANS,
  type ClientEvent,
  type ResolvedCard,
  type RoomState,
  type SeatId
} from "@shared/protocol";
import { serverNow, useRoomStore } from "@client/store";
import { DEAL_SPACING_S, useRoomSounds, useSoundSettings, useTableSounds } from "@client/card-sound";
import { HandDiscs, HandSpot, TableLight } from "@client/hands";
import { readLastRoom, readName, rememberLastRoom, rememberName, type RunRecord } from "@client/memory";
import { describeClosestCall, describeMistake, describeStar, sentenceStart, type TableNames } from "@client/recap";
import { useRoomSession, useStayAwake } from "@client/room-session";
import { APP_VERSION } from "@shared/version";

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
    const token = window.sessionStorage.getItem(roomTokenStorageKey(roomId));
    if (token) {
      return token;
    }
  } catch {
    // Fall through to the last game this device was in.
  }
  const lastRoom = readLastRoom();
  return lastRoom?.roomId === roomId ? lastRoom.token : null;
}

function persistRoomToken(roomId: string, token: string): void {
  try {
    window.sessionStorage.setItem(roomTokenStorageKey(roomId), token);
  } catch {
    // Private browsing can block storage. The live URL still carries the token.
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
  // Each card sits under the one before it, so only its right-hand strip shows. Keep the number inside that.
  const coveredWidth = cardCount <= 1 ? 0 : Math.max(0, cardWidth - step);
  const coveredFontSize = Math.min(valueFontSize, Math.round((cardWidth - coveredWidth) * 0.72));

  return { cardHeight, cardWidth, coveredFontSize, coveredWidth, step, totalWidth, valueFontSize };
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
    rememberLastRoom({ roomId: route.roomId, token: route.token });
    if (window.location.hash) {
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${window.location.search}`);
    }
  }, [route]);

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
  const [lastRoom] = useState(readLastRoom);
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
      const payload = createRoomResponseSchema.parse(await response.json());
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
      <TableLight partner="gone" self={busy ? "down" : "here"} />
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
                  {lastRoom ? (
                    <a className={classes(buttonClass("text"), "title-resume")} href={`/room/${lastRoom.roomId}#${lastRoom.token}`}>
                      Go back to your last game
                    </a>
                  ) : null}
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
      </div>
      <div aria-hidden="true" className="partner-backs partner-backs-ghost">
        <i />
        <i />
      </div>
      <span className="partner-count">Whoever gets your link sits here</span>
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
                <h3>Look at your cards, then press and hold the amber circle</h3>
                <p>When you're both holding, a ring closes. From then on, no talking until the level's done. If either of you lets go early it just stops, so take your time.</p>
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
                <dd>You lose a life and the lower cards get thrown out. Put your hands back down and carry on with the level.</dd>
              </div>
              <div>
                <dt>If you're both stuck</dt>
                <dd>Either of you can ask to throw a star. If the other says yes, you both throw out your lowest card.</dd>
              </div>
              <div>
                <dt>If you need a second</dt>
                <dd>Either of you can pause whenever you like. You can talk while it's paused, and you both hold a hand down to start again.</dd>
              </div>
              <div>
                <dt>Lives and stars</dt>
                <dd>You start with 2 lives and 1 star. Clearing levels 2, 5 and 8 gets you a star, and levels 3, 6 and 9 get you a life.</dd>
              </div>
              <div>
                <dt>Keys</dt>
                <dd><kbd>Space</kbd> holds your hand down, then plays your lowest card. <kbd>P</kbd> pauses, <kbd>T</kbd> asks for a star and <kbd>F</kbd> goes full screen.</dd>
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

const SENT_CARD_TIMEOUT_MS = 1500;
const typingTargets = ["INPUT", "TEXTAREA"];

function RoomScreen(props: { roomId: string; token: string | null }) {
  const snapshot = useRoomStore((state) => state.snapshot);
  const connectionState = useRoomStore((state) => state.connectionState);
  const error = useRoomStore((state) => state.error);
  const banner = useRoomStore((state) => state.banner);
  const clearBanner = useRoomStore((state) => state.clearBanner);
  const tableHoldUntilMs = useRoomStore((state) => state.tableHoldUntilMs);
  const nowMs = useRoomStore((state) => state.nowMs);
  const runRecord = useRoomStore((state) => state.runRecord);
  const reducedMotion = Boolean(useReducedMotion());
  const { reconnectNow, sendEvent } = useRoomSession(props.roomId, props.token);
  const { playCardTap, playDeal } = useRoomSounds(snapshot);
  // The card you've just pressed, until the table answers. Stops a double tap playing two.
  const [sentCard, setSentCard] = useState<number | null>(null);
  const playedFromRef = useRef<DOMRect | null>(null);

  const holdingTable = tableHoldUntilMs !== null && nowMs < tableHoldUntilMs;
  const lowestCard = snapshot?.players[snapshot.viewerSeatId].hand[0] ?? null;
  const connectionInterrupted = connectionState === "closed"
    || connectionState === "reconnecting"
    || connectionState === "replaced"
    || (snapshot !== null && connectionState === "connecting");
  const live = snapshot !== null && isRoundLive(snapshot, nowMs);
  const starWaiting = snapshot?.pendingRequest?.kind === "scan";
  const canPlay = live && !starWaiting && !connectionInterrupted && lowestCard !== null;

  useStayAwake(snapshot !== null && snapshot.phase !== "waiting" && snapshot.phase !== "won" && snapshot.phase !== "lost");
  useClockTicks([snapshot?.transitionEndsAt ?? null, tableHoldUntilMs], nowMs);

  const playLowestCard = () => {
    if (!canPlay || lowestCard === null || lowestCard === sentCard) {
      return;
    }
    playedFromRef.current = document.querySelector(".hand-card-active")?.getBoundingClientRect() ?? null;
    playCardTap();
    setSentCard(lowestCard);
    sendEvent({ card: lowestCard, type: "play_lowest_card" });
  };

  useEffect(() => {
    if (sentCard === null) {
      return undefined;
    }
    const timer = window.setTimeout(() => setSentCard(null), SENT_CARD_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [sentCard]);

  useEffect(() => {
    if (!banner) {
      return undefined;
    }
    const timer = window.setTimeout(clearBanner, 2600);
    return () => window.clearTimeout(timer);
  }, [banner, clearBanner]);

  // Your name follows you into every room, so you only ever type it once.
  const viewerSeatId = snapshot?.viewerSeatId ?? null;
  const unnamed = snapshot !== null && isUnnamed(snapshot.players[snapshot.viewerSeatId]);
  const sendRememberedName = useEffectEvent(() => {
    const displayName = readName();
    if (displayName && unnamed) {
      sendEvent({ displayName, type: "set_name" });
    }
  });
  useEffect(() => {
    if (viewerSeatId !== null && connectionState === "open") {
      sendRememberedName();
    }
  }, [connectionState, viewerSeatId]);

  // The new hand is dealt once the finished table has had its moment.
  const dealKey = snapshot?.phase === "between_levels" && !holdingTable
    ? snapshot.players[snapshot.viewerSeatId].hand.join("-")
    : null;
  const dealSound = useEffectEvent((key: string) => playDeal(key.split("-").length));
  useEffect(() => {
    if (dealKey) {
      dealSound(dealKey);
    }
  }, [dealKey]);

  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    if (!snapshot || event.repeat || event.ctrlKey || event.metaKey || event.altKey
      || (target instanceof HTMLElement && typingTargets.includes(target.tagName))) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "f") {
      void toggleFullscreen();
    } else if (live && event.key === " ") {
      event.preventDefault();
      playLowestCard();
    } else if (key === "p" && live && !starWaiting) {
      sendEvent({ type: "request_pause" });
    } else if ((key === "t" || key === "s") && live && !starWaiting && snapshot.scans > 0) {
      sendEvent({ type: "request_scan" });
    }
  });
  useEffect(() => {
    const listener = (event: KeyboardEvent) => onKeyDown(event);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  if (!props.token) {
    return (
      <CenteredMessage
        action={<a className={buttonClass("secondary")} href="/">Back to the table</a>}
        body="The private part of the invite got cut off. Ask for the full link again and it should work."
        title="This link is missing a bit"
      />
    );
  }

  if (connectionState === "refused") {
    return (
      <CenteredMessage
        action={<a className={buttonClass("primary")} href="/">Back to the table</a>}
        body={error ?? "Couldn't get you into the game."}
        title="Couldn't get you in"
      />
    );
  }

  if (!snapshot) {
    const struggling = connectionState === "closed" || connectionState === "reconnecting";
    return (
      <CenteredMessage
        action={struggling ? (
          <button className={buttonClass("primary")} onClick={reconnectNow} type="button">Try now</button>
        ) : undefined}
        body={struggling ? "Can't reach the game. Check your connection, it'll keep trying." : "Finding your seat…"}
        title={struggling ? "Still trying" : "Joining the room"}
      />
    );
  }

  const { other, self } = selfAndOther(snapshot);
  const partner = partnerName(other);
  const names: TableNames = { partner, selfSeatId: snapshot.viewerSeatId };
  const gameOver = snapshot.phase === "won" || snapshot.phase === "lost";
  const focusing = snapshot.phase === "focus_transition" && !live;
  const waitingForHands = !holdingTable && (snapshot.phase === "between_levels" || snapshot.phase === "paused" || focusing);
  const showTable = holdingTable || live;
  // A cleared level comes with the next hand already dealt. Keep it back until the table's moved on.
  const nextHandWaiting = holdingTable && snapshot.phase === "between_levels";
  const visibleHand = nextHandWaiting ? [] : self.hand;
  const newLevel = !holdingTable && snapshot.phase === "between_levels";
  const canRequest = live && !starWaiting && !connectionInterrupted;
  const latest = snapshot.pile[snapshot.pile.length - 1];

  const rename = (displayName: string) => {
    rememberName(displayName);
    sendEvent({ displayName, type: "set_name" });
  };

  return (
    <section
      className={classes(
        "room-screen",
        focusing && "room-focusing",
        live && "room-live",
        snapshot.phase === "waiting" && "room-waiting",
        snapshot.phase === "won" && !showTable && "room-won",
        connectionInterrupted && "room-screen-interrupted"
      )}
    >
      <TableLight
        live={live}
        meeting={focusing || nextHandWaiting || snapshot.phase === "won"}
        partner={!other.connected ? "gone" : waitingForHands && other.ready ? "down" : "here"}
        self={waitingForHands && self.ready ? "down" : "here"}
      />
      {showTable && latest && !reducedMotion ? (
        <i
          aria-hidden="true"
          className={classes("play-light", latest.seatId === self.seatId ? "play-light-self" : "play-light-partner")}
          key={`${latest.value}-${latest.timestamp}`}
        />
      ) : null}

      <header className="room-bar">
        <p className="wordmark">The Mind</p>
        <LevelReadout level={snapshot.currentLevel} maxLevel={snapshot.maxLevel} />
        <div className="room-status">
          <ResourceIcons count={snapshot.lives} kind="life" />
          <ResourceIcons count={snapshot.scans} kind="star" />
          <SettingsMenu
            inviteLink={snapshot.inviteLink}
            name={isUnnamed(self) ? "" : self.displayName}
            onRename={rename}
          />
        </div>
      </header>

      <AnimatePresence>
        {banner?.text ? (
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
        <div aria-hidden="true" className="life-flash" key={`flash-${snapshot.lives}`} />
      ) : null}

      <section className="game-board">
        <PartnerLane handCount={nextHandWaiting ? 0 : other.handCount} player={other} />

        {connectionInterrupted ? (
          <ConnectionStrip onRetry={reconnectNow} replaced={connectionState === "replaced"} />
        ) : null}

        <div className="table-center">
          {showTable ? (
            <div className="live-table-content">
              <PileStack
                doneLevel={holdingTable && snapshot.summary?.kind === "level_cleared" ? snapshot.summary.level : null}
                names={names}
                pile={snapshot.pile}
                playedFromRef={playedFromRef}
                reducedMotion={reducedMotion}
              />
              <AnimatePresence>
                {starWaiting ? (
                  <StarRequest
                    asking={!snapshot.pendingRequest || snapshot.pendingRequest.requesterSeatId === self.seatId}
                    key="star"
                    partner={partner}
                    sendEvent={sendEvent}
                  />
                ) : null}
              </AnimatePresence>
            </div>
          ) : waitingForHands ? (
            <HandsPanel
              connected={!connectionInterrupted}
              focusing={focusing}
              names={names}
              onRename={rename}
              other={other}
              self={self}
              sendEvent={sendEvent}
              snapshot={snapshot}
            />
          ) : gameOver ? (
            <GameOver names={names} other={other} record={runRecord} self={self} sendEvent={sendEvent} snapshot={snapshot} />
          ) : (
            <WaitingForPartner onRename={rename} self={self} snapshot={snapshot} />
          )}
        </div>

        <NumberLine
          celebrating={(nextHandWaiting && snapshot.summary?.kind === "level_cleared") || snapshot.phase === "won"}
          hand={visibleHand}
          live={live}
          pile={newLevel ? [] : snapshot.pile}
          selfSeatId={snapshot.viewerSeatId}
        />

        <HandZone
          canPlay={canPlay}
          dealing={newLevel}
          hand={visibleHand}
          note={live ? `You're out of cards. It's down to ${partner} now.` : ""}
          onPlay={playLowestCard}
          sentCard={sentCard}
        />

        <div className={classes("table-actions", !live && "table-actions-idle")}>
          <button
            className={buttonClass("secondary")}
            disabled={!canRequest}
            onClick={() => sendEvent({ type: "request_pause" })}
            type="button"
          >
            Pause
          </button>
          <p className="shortcut-note">Space plays your lowest card · P pause · T star</p>
          <button
            className={buttonClass("secondary")}
            disabled={!canRequest || snapshot.scans === 0}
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

/** Wakes the screen at the exact moments something is due, instead of polling for them. */
function useClockTicks(deadlines: Array<number | null>, nowMs: number): void {
  const tick = useRoomStore((state) => state.tickRealClock);
  const next = deadlines.reduce<number | null>(
    (soonest, at) => (at !== null && at > nowMs && (soonest === null || at < soonest) ? at : soonest),
    null
  );
  useEffect(() => {
    if (next === null) {
      return undefined;
    }
    const timer = window.setTimeout(tick, Math.max(0, next - serverNow()) + 1);
    return () => window.clearTimeout(timer);
  }, [next, nowMs, tick]);
}

const seatDefaultNames: Record<SeatId, string> = { guest: "Guest", host: "Host" };

/** Nobody's name is "Guest". Until they've typed one, they're "your partner". */
function isUnnamed(player: Player): boolean {
  return player.displayName === seatDefaultNames[player.seatId];
}

function partnerName(player: Player): string {
  return isUnnamed(player) ? "your partner" : player.displayName;
}

function ConnectionStrip(props: { replaced: boolean; onRetry: () => void }) {
  return (
    <div className={classes("reconnect-strip", !props.replaced && "reconnect-strip-late")} role="status">
      <div>
        <strong>{props.replaced ? "This game's open somewhere else" : "Connection dropped"}</strong>
        <span>{props.replaced ? "You can only be in one place at a time." : "Getting you back in. Nothing's lost."}</span>
      </div>
      <button className={buttonClass("secondary")} onClick={props.onRetry} type="button">
        {props.replaced ? "Play here" : "Try now"}
      </button>
    </div>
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

function StateMessage(props: { children: ReactNode; className?: string }) {
  return (
    <motion.div
      animate={{ opacity: 1, y: 0 }}
      className={classes("state-message", props.className)}
      initial={{ opacity: 0, y: 10 }}
      transition={{ duration: 0.26, ease: revealEase }}
    >
      {props.children}
    </motion.div>
  );
}

function WaitingForPartner(props: { snapshot: RoomState; self: Player; onRename: (name: string) => void }) {
  const { inviteLink } = props.snapshot;
  return (
    <StateMessage key="waiting">
      <h2>Waiting for your partner</h2>
      <p>Send them the link. They just open it and they're in (no account needed).</p>
      {inviteLink ? <InviteButtons inviteLink={inviteLink} /> : null}
      <NameEditor key={props.self.displayName} onSubmit={props.onRename} value={isUnnamed(props.self) ? "" : props.self.displayName} />
    </StateMessage>
  );
}

/** What just happened, and what to call this moment, before you both put a hand down. */
function handsHeading(snapshot: RoomState, other: Player, names: TableNames): { title: string; lines: string[]; kicker?: string; recap?: string | null } {
  const pending = snapshot.pendingRequest;
  if (pending?.kind === "pause") {
    const mine = pending.requesterSeatId === names.selfSeatId;
    switch (pending.cause) {
      case "misplay":
        return { lines: [describeMistake(snapshot.pile, names) ?? "That card was played too early."], title: "That's a life gone" };
      case "star":
        return { lines: [describeStar(snapshot.pile, names) ?? "You both threw out your lowest card."], title: "Star thrown" };
      case "dropped":
        if (mine) {
          return { lines: ["Your connection dropped, so the round stopped. Nothing's lost."], title: "You're back" };
        }
        return other.connected
          ? { lines: ["The round stopped while they were gone. Nothing's lost."], title: `${sentenceStart(names.partner)}'s back` }
          : { lines: ["The round's stopped until they're back. Nothing's lost."], title: `${sentenceStart(names.partner)} dropped out` };
      case "asked":
        return { lines: ["You can talk now if you need to."], title: mine ? "Paused" : `${sentenceStart(names.partner)} paused` };
    }
  }

  const title = `Level ${snapshot.currentLevel}`;
  const cleared = snapshot.summary?.kind === "level_cleared" ? snapshot.summary : null;
  if (!cleared) {
    return { lines: ["Have a look at your card first."], title };
  }
  const last = snapshot.pile[snapshot.pile.length - 1];
  const beforeLast = snapshot.pile[snapshot.pile.length - 2];
  const endedOnMistake = last?.resolution === "played" && beforeLast?.resolution === "misplay_discard";
  const line = endedOnMistake ? describeMistake(snapshot.pile, names) : describeClosestCall(snapshot.pile, names);
  const reward = cleared.rewards.life ? ", and you get a life" : cleared.rewards.scan ? ", and you get a star" : "";
  return {
    kicker: endedOnMistake ? `Level ${cleared.level} done, but it cost you a life` : `Level ${cleared.level} done${reward}`,
    lines: [],
    recap: line,
    title
  };
}

/**
 * The start of every round, and the restart after every stop. It stays mounted
 * right through the countdown so your finger never loses the spot it's holding.
 */
function HandsPanel(props: {
  snapshot: RoomState;
  self: Player;
  other: Player;
  names: TableNames;
  focusing: boolean;
  connected: boolean;
  sendEvent: (event: ClientEvent) => void;
  onRename: (name: string) => void;
}) {
  const { focusing, names, other, self, snapshot } = props;
  const [tapped, setTapped] = useState(false);
  const heading = handsHeading(snapshot, other, names);
  const partner = sentenceStart(names.partner);
  const askName = isUnnamed(self) && snapshot.currentLevel === 1 && !snapshot.pendingRequest;

  // On short screens these keep their space while the ring closes, so the circles stay put.
  const quiet = focusing ? "hands-quiet" : undefined;

  let status: ReactNode;
  if (focusing) {
    status = "Keep it there until the ring closes.";
  } else if (!other.connected) {
    status = `${partner}'s away at the moment.`;
  } else if (self.ready) {
    status = `Waiting for ${names.partner} to put a hand down.`;
  } else if (tapped) {
    status = "Keep pressing until the ring closes.";
  } else if (other.ready) {
    status = `${partner}'s ready. Hold the amber circle.`;
  } else {
    status = (
      <>
        Press and hold the amber circle.
        <span className="keyboard-only"> Space works too.</span>
      </>
    );
  }

  return (
    <StateMessage className="state-message-hands" key="hands">
      <div className="hands-heading">
        {heading.kicker ? <p className={classes("state-kicker", quiet)}>{heading.kicker}</p> : null}
        <h2>{focusing ? "No more talking" : heading.title}</h2>
        {heading.lines.map((line) => <p className={quiet} key={line}>{line}</p>)}
      </div>
      <HandSpot
        closingUntil={focusing ? snapshot.transitionEndsAt : null}
        // A dropped connection takes your hand off the table, so start fresh when it's back.
        key={props.connected ? "on" : "off"}
        onDown={() => props.sendEvent({ type: "hand_down" })}
        onUp={(wasTap) => {
          setTapped(wasTap);
          props.sendEvent({ type: "hand_up" });
        }}
        partnerDown={other.ready}
        selfDown={self.ready}
      />
      <div className="hands-footer">
        <p aria-live="polite" className="hands-status">{status}</p>
        {heading.recap ? <p className={classes("hands-recap", quiet)}>{heading.recap}</p> : null}
        {askName ? <NameEditor key={self.displayName} onSubmit={props.onRename} value="" /> : null}
      </div>
    </StateMessage>
  );
}

function GameOver(props: {
  snapshot: RoomState;
  self: Player;
  other: Player;
  names: TableNames;
  record: RunRecord | null;
  sendEvent: (event: ClientEvent) => void;
}) {
  const { names, other, record, self, snapshot } = props;
  const won = snapshot.phase === "won";
  const reached = `You got to level ${snapshot.currentLevel}.`;
  const best = !record ? "" : record.isNewBest ? " That's the furthest you've been." : ` Your furthest is level ${record.best}.`;
  return (
    <StateMessage key={snapshot.phase}>
      {won ? <HandDiscs partner self together /> : null}
      <h2>{won ? "All 12 levels done" : "Out of lives"}</h2>
      {won
        ? <p>That's the whole game done. Not bad at all.</p>
        : <><p>{describeMistake(snapshot.pile, names)}</p><p>{reached}{best}</p></>}
      <button
        className={buttonClass("primary")}
        disabled={self.ready}
        onClick={() => props.sendEvent({ type: "request_rematch" })}
        type="button"
      >
        {self.ready ? `Waiting for ${names.partner}` : "Play again"}
      </button>
      {other.ready && !self.ready ? <p className="hands-status">{sentenceStart(names.partner)} wants another go.</p> : null}
    </StateMessage>
  );
}

function PartnerLane(props: { player: Player; handCount: number }) {
  // Until they've opened the link, it's the same empty seat you saw on the title table.
  if (!props.player.hasJoined) {
    return <EmptySeat />;
  }
  const visibleBacks = Math.min(props.handCount, 12);
  const name = sentenceStart(partnerName(props.player));
  return (
    <div className="partner-lane">
      <div className="partner-id">
        <i aria-hidden="true" className={classes("presence-dot", props.player.connected && "presence-here")} />
        <strong>{name}</strong>
        {props.player.connected ? null : <span>Away</span>}
      </div>
      <div aria-hidden="true" className="partner-backs">
        <AnimatePresence initial={false}>
          {Array.from({ length: visibleBacks }).map((_, index) => (
            <motion.i
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, transition: { duration: 0.1 } }}
              initial={{ opacity: 0, y: -14 }}
              key={index}
              transition={{ delay: index * DEAL_SPACING_S, duration: 0.22, ease: revealEase }}
            />
          ))}
        </AnimatePresence>
      </div>
      <span aria-label={`${name} has ${countLabel(props.handCount, "card")} left`} className="partner-count">
        {props.handCount > 0 ? countLabel(props.handCount, "card") : ""}
      </span>
    </div>
  );
}

// Cards older than this were already on the table, so they shouldn't fly in again.
const FRESH_CARD_MS = 1500;

/** Moves a card onto the pile from wherever it was held: your hand, or theirs. */
function FlyingCard(props: { card: ResolvedCard; fromSelf: boolean; still: boolean; playedFromRef: RefObject<DOMRect | null>; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const flyIn = useEffectEvent((element: HTMLDivElement) => {
    if (props.still || serverNow() - props.card.timestamp > FRESH_CARD_MS) {
      return undefined;
    }
    const source = props.fromSelf
      ? props.playedFromRef.current ?? document.querySelector(".hand-zone")?.getBoundingClientRect()
      : document.querySelector(".partner-backs")?.getBoundingClientRect();
    const target = element.getBoundingClientRect();
    if (!source || target.height === 0) {
      return undefined;
    }
    const x = source.left + source.width / 2 - (target.left + target.width / 2);
    const y = source.top + source.height / 2 - (target.top + target.height / 2);
    const scale = clampNumber(source.height / target.height, 0.15, 1);
    return element.animate(
      [{ transform: `translate(${x}px, ${y}px) scale(${scale})` }, { transform: "none" }],
      { duration: 340, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
    );
  });

  useLayoutEffect(() => {
    const flight = ref.current ? flyIn(ref.current) : undefined;
    return () => flight?.cancel();
  }, []);

  return <div className="pile-slot" ref={ref}>{props.children}</div>;
}

function PileStack(props: {
  /** Set while a finished level is having its moment. */
  doneLevel: number | null;
  pile: RoomState["pile"];
  names: TableNames;
  playedFromRef: RefObject<DOMRect | null>;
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

  const latest = props.pile[props.pile.length - 1];
  const together = props.pile.filter((card) => card.timestamp === latest?.timestamp);
  // Cards that went down in one go (a mistake or a star) spread out, so you can read every one.
  const spread = together.length > 1;
  const visible = spread ? together.slice(-5) : props.pile.slice(-4);
  const mistake = spread && latest?.resolution === "played";
  const spreadStep = Math.min(106, 230 / Math.max(1, visible.length - 1));
  const caption = !latest
    ? ""
    : mistake
      ? describeMistake(props.pile, props.names)
      : props.doneLevel !== null
        ? `Level ${props.doneLevel} done!`
      : latest.resolution === "scan_discard"
        ? describeStar(props.pile, props.names)
        : `${latest.seatId === props.names.selfSeatId ? "You" : sentenceStart(props.names.partner)} played ${latest.value}`;

  return (
    <div className={classes("pile", spread && "pile-spread")}>
      <div className="pile-stack">
        {visible.map((card, index) => {
          const depth = visible.length - 1 - index;
          const top = depth === 0;
          const fromSelf = card.seatId === props.names.selfSeatId;
          return (
            <motion.div
              animate={spread
                ? { opacity: 1, rotate: cardTilt(card.value) * 0.5, scale: 1, x: `${(index - (visible.length - 1) / 2) * spreadStep}%`, y: 0 }
                : {
                    opacity: top ? 1 : 0.92 - depth * 0.18,
                    rotate: top ? cardTilt(card.value) * 0.4 : cardTilt(card.value),
                    scale: top ? 1 : 0.9,
                    x: depth * -22,
                    y: depth * 4
                  }}
              className="pile-place"
              initial={false}
              key={`${card.value}-${card.timestamp}`}
              style={{ zIndex: 10 - depth }}
              transition={cardSpring}
            >
              <FlyingCard card={card} fromSelf={fromSelf} playedFromRef={props.playedFromRef} still={props.reducedMotion}>
                <div
                  className={classes(
                    "pile-card",
                    (top || spread) && "pile-card-top",
                    fromSelf ? "pile-card-self" : "pile-card-partner",
                    mistake && top && "pile-card-too-early"
                  )}
                >
                  {card.value}
                </div>
              </FlyingCard>
            </motion.div>
          );
        })}
      </div>
      <p
        className={classes(
          "pile-caption",
          props.doneLevel !== null && !mistake && "pile-caption-done",
          !spread && (latest?.seatId === props.names.selfSeatId ? "pile-caption-self" : "pile-caption-partner"),
          mistake && "pile-caption-danger"
        )}
        aria-live="polite"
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
  hand: number[];
  canPlay: boolean;
  dealing: boolean;
  sentCard: number | null;
  note: string;
  onPlay: () => void;
}) {
  const measureRef = useRef<HTMLDivElement | null>(null);
  const { hand } = props;
  const handLayout = useHandFanLayout(measureRef, hand.length);

  return (
    <div className="hand-zone">
      <div className="hand-measure" ref={measureRef}>
        {hand.length > 0 ? (
          <div
            aria-label={`Your hand, ${countLabel(hand.length, "card")}`}
            className="hand-fan"
            role="group"
            style={{
              minHeight: handLayout.cardHeight + 16,
              width: handLayout.totalWidth || undefined
            }}
          >
            <AnimatePresence>
              {hand.map((value, index) => {
                const isActive = index === 0;
                const style = {
                  "--card-font-size": `${isActive ? handLayout.valueFontSize : handLayout.coveredFontSize}px`,
                  height: handLayout.cardHeight,
                  marginLeft: index === 0 ? 0 : handLayout.step - handLayout.cardWidth,
                  paddingLeft: isActive ? 0 : handLayout.coveredWidth,
                  width: handLayout.cardWidth,
                  zIndex: hand.length - index
                } as CSSProperties;
                const playable = isActive && props.canPlay;
                const sent = playable && value === props.sentCard;
                return (
                  <motion.button
                    animate={{ opacity: 1, y: sent ? -34 : playable ? -10 : 0 }}
                    className={classes("hand-card", isActive ? "hand-card-active" : "hand-card-muted", playable && "hand-card-playable")}
                    disabled={!playable}
                    exit={{ opacity: 0, transition: { duration: 0.01 } }}
                    initial={{ opacity: 0, y: 60 }}
                    key={value}
                    layout
                    onClick={props.onPlay}
                    style={style}
                    transition={props.dealing ? { ...cardSpring, delay: index * DEAL_SPACING_S } : cardSpring}
                    type="button"
                    whileHover={playable && !sent ? { y: -16 } : undefined}
                    whileTap={playable && !sent ? { scale: 0.97, y: -20 } : undefined}
                  >
                    <span>{value}</span>
                    {playable ? <small>Play</small> : null}
                  </motion.button>
                );
              })}
            </AnimatePresence>
          </div>
        ) : (
          <div className="empty-hand">
            <span>{props.note}</span>
          </div>
        )}
      </div>
    </div>
  );
}

/** A pause just stops the round. A star has to be agreed, so this is the one thing that asks. */
function StarRequest(props: { asking: boolean; partner: string; sendEvent: (event: ClientEvent) => void }) {
  const title = props.asking ? "Throwing a star?" : `${sentenceStart(props.partner)} wants to throw a star`;
  return (
    <motion.div
      animate={{ opacity: 1, y: 0 }}
      aria-label={title}
      className="request-sheet"
      exit={{ opacity: 0, transition: { duration: 0.14 }, y: 8 }}
      initial={{ opacity: 0, y: 12 }}
      role="dialog"
      transition={{ duration: 0.22, ease: revealEase }}
    >
      <h3>{title}</h3>
      <p>{props.asking ? `Waiting for ${props.partner} to say yes or no.` : "If you say yes, you both throw out your lowest card."}</p>
      <div className="request-actions">
        {props.asking ? (
          <button className={buttonClass("text")} onClick={() => props.sendEvent({ accepted: false, type: "respond_scan" })} type="button">
            Never mind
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
            {props.inviteLink ? <InviteButtons compact inviteLink={props.inviteLink} /> : null}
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

/** Phones get their own share sheet, since that's where the chat with your partner is. */
function InviteButtons(props: { inviteLink: string; compact?: boolean }) {
  const [copy, setCopy] = useState<"idle" | "done" | "blocked">("idle");
  const [canShare] = useState(() => typeof navigator.share === "function" && window.matchMedia("(pointer: coarse)").matches);
  const main = props.compact ? "secondary" : "primary";
  return (
    <div className="invite-buttons">
      {canShare ? (
        <button
          className={buttonClass(main)}
          onClick={() => {
            // Closing the share sheet without picking anyone counts as an error here. It isn't one.
            navigator.share({ title: "The Mind", url: props.inviteLink }).catch(() => undefined);
          }}
          type="button"
        >
          Send the link
        </button>
      ) : null}
      <button
        className={buttonClass(canShare ? "text" : main)}
        onClick={() => {
          navigator.clipboard.writeText(props.inviteLink).then(() => {
            setCopy("done");
            window.setTimeout(() => setCopy("idle"), 1400);
          }).catch(() => setCopy("blocked"));
        }}
        type="button"
      >
        {copy === "done" ? "Copied" : "Copy link"}
      </button>
      {copy === "blocked" ? (
        <input aria-label="Invite link" className="invite-link" onFocus={(event) => event.target.select()} readOnly value={props.inviteLink} />
      ) : null}
    </div>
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
      onBlur={(event) => {
        // Leaving the field saves it. Nobody should lose their name by not pressing Save.
        if (!unchanged && !event.currentTarget.contains(event.relatedTarget)) {
          props.onSubmit(trimmed);
        }
      }}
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
          placeholder="So they know who's who"
          value={draft}
        />
        <button className={buttonClass("text")} disabled={unchanged} type="submit">Save</button>
      </div>
    </form>
  );
}

async function toggleFullscreen(): Promise<void> {
  if (!document.fullscreenElement) {
    await document.documentElement.requestFullscreen();
    return;
  }
  await document.exitFullscreen();
}
