/*
 * Turns the pile into the things you'd actually say to each other afterwards:
 * who jumped the gun, what went out with the star, and how close it got.
 */
import type { ResolvedCard, SeatId } from "@shared/protocol";

export interface TableNames {
  selfSeatId: SeatId;
  /** Mid-sentence, e.g. "Sam" or "your partner". */
  partner: string;
}

export function sentenceStart(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function subject(card: ResolvedCard, names: TableNames): string {
  return card.seatId === names.selfSeatId ? "you" : names.partner;
}

function listValues(cards: ResolvedCard[]): string {
  const values = cards.map((card) => String(card.value));
  return values.length <= 1 ? (values[0] ?? "") : `${values.slice(0, -1).join(", ")} and ${values[values.length - 1] ?? ""}`;
}

/** The most recent mistake on the pile: the card played, and the lower ones it jumped. */
export function lastMistake(pile: ResolvedCard[]): { played: ResolvedCard; jumped: ResolvedCard[] } | null {
  for (let index = pile.length - 1; index > 0; index -= 1) {
    const played = pile[index];
    if (played?.resolution !== "played" || pile[index - 1]?.resolution !== "misplay_discard") {
      continue;
    }
    const jumped: ResolvedCard[] = [];
    for (let back = index - 1; pile[back]?.resolution === "misplay_discard"; back -= 1) {
      jumped.unshift(pile[back]);
    }
    return { jumped, played };
  }
  return null;
}

/** "You played 40, but Sam still had 25." */
export function describeMistake(pile: ResolvedCard[], names: TableNames): string | null {
  const mistake = lastMistake(pile);
  if (!mistake) {
    return null;
  }
  // You always play your own lowest card, so every card jumped was in the other hand.
  const holder = mistake.jumped[0];
  return holder
    ? `${sentenceStart(subject(mistake.played, names))} played ${mistake.played.value}, but ${subject(holder, names)} still had ${listValues(mistake.jumped)}.`
    : null;
}

/** The cards that went out with the last star, e.g. "You threw out 10 and Sam threw out 20." */
export function describeStar(pile: ResolvedCard[], names: TableNames): string | null {
  const last = pile[pile.length - 1];
  if (last?.resolution !== "scan_discard") {
    return null;
  }
  const thrown = pile.filter((card) => card.resolution === "scan_discard" && card.timestamp === last.timestamp);
  return `${sentenceStart(thrown.map((card) => `${subject(card, names)} threw out ${card.value}`).join(" and "))}.`;
}

/** The two cards nearest in value that you played one after the other, one each. */
export function closestCall(pile: ResolvedCard[]): { first: ResolvedCard; second: ResolvedCard; seconds: number } | null {
  let closest: { first: ResolvedCard; second: ResolvedCard } | null = null;
  for (let index = 1; index < pile.length; index += 1) {
    const first = pile[index - 1];
    const second = pile[index];
    if (!first || !second || first.resolution !== "played" || second.resolution !== "played" || first.seatId === second.seatId) {
      continue;
    }
    if (!closest || second.value - first.value < closest.second.value - closest.first.value) {
      closest = { first, second };
    }
  }
  return closest ? { ...closest, seconds: (closest.second.timestamp - closest.first.timestamp) / 1000 } : null;
}

// Further apart than this and it wasn't close, so there's nothing to say.
const CLOSE_GAP = 8;

/** "Closest call: you played 41, then Sam played 43, 0.8 seconds later." */
export function describeClosestCall(pile: ResolvedCard[], names: TableNames): string | null {
  const call = closestCall(pile);
  if (!call || call.second.value - call.first.value > CLOSE_GAP) {
    return null;
  }
  const gap = call.seconds < 10 ? `${Math.max(0.1, call.seconds).toFixed(1)} seconds` : `${Math.round(call.seconds)} seconds`;
  return `Closest call: ${subject(call.first, names)} played ${call.first.value}, then ${subject(call.second, names)} played ${call.second.value}, ${gap} later.`;
}
