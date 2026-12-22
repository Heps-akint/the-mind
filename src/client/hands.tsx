import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { FOCUS_TRANSITION_MS } from "@shared/protocol";
import { serverNow } from "@client/store";

// Letting go quicker than this was a tap, so show that it wants holding.
const TAP_MS = 400;

type Presence = "gone" | "here" | "down";

/**
 * The light over the table. Each of you is a light: amber from your side, blue
 * from theirs. It comes up when someone sits down, brightens when their hand is
 * on the table, and the two meet in the middle when you're both in.
 */
export function TableLight(props: { self: Presence; partner: Presence; meeting?: boolean; live?: boolean }) {
  return (
    <div
      aria-hidden="true"
      className={["table-light", props.meeting && "table-light-meeting", props.live && "table-light-live"].filter(Boolean).join(" ")}
    >
      <i className={`light light-partner light-${props.partner}`} />
      <i className={`light light-self light-${props.self}`} />
    </div>
  );
}

/** Two circles that slide together. Used while you hold, and at the end if you make it. */
export function HandDiscs(props: { self: boolean; partner: boolean; together: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={["discs", props.self && "discs-self", props.partner && "discs-partner", props.together && "discs-together"].filter(Boolean).join(" ")}
    >
      <i className="disc disc-partner" />
      <i className="disc disc-self" />
    </span>
  );
}

/** Draws itself closed over the countdown, starting part-way if you joined it late. */
function ClosingRing(props: { endsAt: number }) {
  const [elapsedMs] = useState(() => Math.min(FOCUS_TRANSITION_MS, Math.max(0, FOCUS_TRANSITION_MS - (props.endsAt - serverNow()))));
  return (
    <svg aria-hidden="true" className="closing-ring" viewBox="0 0 120 120">
      <circle
        cx="60"
        cy="60"
        pathLength="1"
        r="57"
        style={{ animationDelay: `${-elapsedMs}ms`, animationDuration: `${FOCUS_TRANSITION_MS}ms` } as CSSProperties}
      />
    </svg>
  );
}

/**
 * Where your hand goes. You both press and hold; the ring closes while you're
 * both down, and stops if either of you lets go. It's how the card game starts
 * every round, and it's the one moment you're both touching the same thing.
 */
export function HandSpot(props: {
  selfDown: boolean;
  partnerDown: boolean;
  closingUntil: number | null;
  onDown: () => void;
  onUp: () => void;
}) {
  const { onDown, onUp } = props;
  const [holding, setHolding] = useState(false);
  const [tapped, setTapped] = useState(false);
  const pressedAtRef = useRef(0);
  const down = holding || props.selfDown;
  const closing = props.closingUntil !== null;

  const press = () => {
    if (holding) {
      return;
    }
    pressedAtRef.current = Date.now();
    setHolding(true);
    setTapped(false);
    onDown();
  };

  const release = () => {
    if (!holding) {
      return;
    }
    setHolding(false);
    setTapped(Date.now() - pressedAtRef.current < TAP_MS);
    onUp();
  };

  const toggle = () => {
    if (holding) {
      pressedAtRef.current = 0;
      release();
    } else {
      press();
    }
  };

  const onKey = useEffectEvent((event: KeyboardEvent) => {
    const target = event.target;
    if (event.key !== " " || (target instanceof HTMLElement && ["INPUT", "TEXTAREA"].includes(target.tagName))) {
      return;
    }
    // On another button, Space should press that button.
    if (target instanceof HTMLButtonElement && !target.classList.contains("hand-spot")) {
      return;
    }
    event.preventDefault();
    if (event.type === "keyup") {
      release();
    } else if (!event.repeat) {
      press();
    }
  });
  const onAway = useEffectEvent(() => release());

  useEffect(() => {
    const keyListener = (event: KeyboardEvent) => onKey(event);
    const awayListener = () => onAway();
    window.addEventListener("keydown", keyListener);
    window.addEventListener("keyup", keyListener);
    window.addEventListener("blur", awayListener);
    return () => {
      window.removeEventListener("keydown", keyListener);
      window.removeEventListener("keyup", keyListener);
      window.removeEventListener("blur", awayListener);
    };
  }, []);

  return (
    <button
      aria-label="Hold your hand down"
      aria-pressed={down}
      className="hand-spot"
      // Screen readers press with a click that has no pointer behind it.
      onClick={(event) => {
        if (event.detail === 0) {
          toggle();
        }
      }}
      onContextMenu={(event) => event.preventDefault()}
      // Enter works as on and off, for anyone who can't hold a key or a finger down.
      onKeyDown={(event: ReactKeyboardEvent) => {
        if (event.key === "Enter") {
          event.preventDefault();
          if (!event.repeat) {
            toggle();
          }
        }
      }}
      onPointerCancel={release}
      onPointerDown={(event: ReactPointerEvent<HTMLButtonElement>) => {
        if (event.button === 0) {
          event.currentTarget.setPointerCapture(event.pointerId);
          press();
        }
      }}
      onPointerUp={release}
      type="button"
    >
      <HandDiscs partner={props.partnerDown} self={down} together={closing} />
      {props.closingUntil !== null ? <ClosingRing endsAt={props.closingUntil} key={props.closingUntil} /> : null}
      <span aria-hidden="true" className="hand-spot-label">{down ? "" : tapped ? "Keep holding" : "Hold"}</span>
    </button>
  );
}
