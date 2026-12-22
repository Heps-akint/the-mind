/*
 * The few things this device remembers between visits: your name, the last game
 * you were in, and the furthest you've got. All of it is optional. If storage is
 * blocked the game plays the same and just forgets.
 */
import { ROOM_RESUME_TTL_MS, roomIdSchema } from "@shared/protocol";

const NAME_KEY = "the-mind:name";
const LAST_ROOM_KEY = "the-mind:last-room";
const BEST_LEVEL_KEY = "the-mind:best-level";

function read(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key: string, value: string | null): void {
  try {
    if (value === null) {
      window.localStorage.removeItem(key);
    } else {
      window.localStorage.setItem(key, value);
    }
  } catch {
    // Storage can be blocked. Nothing here is needed to play.
  }
}

export function readName(): string | null {
  return read(NAME_KEY)?.trim() || null;
}

export function rememberName(name: string): void {
  write(NAME_KEY, name);
}

export interface LastRoom {
  roomId: string;
  token: string;
}

/** The last game on this device, if its room could still be open. */
export function readLastRoom(): LastRoom | null {
  try {
    const parsed = JSON.parse(read(LAST_ROOM_KEY) ?? "null") as (LastRoom & { seenAt: number }) | null;
    if (!parsed || typeof parsed.token !== "string" || !roomIdSchema.safeParse(parsed.roomId).success) {
      return null;
    }
    return Date.now() - parsed.seenAt < ROOM_RESUME_TTL_MS ? { roomId: parsed.roomId, token: parsed.token } : null;
  } catch {
    return null;
  }
}

export function rememberLastRoom(room: LastRoom): void {
  write(LAST_ROOM_KEY, JSON.stringify({ ...room, seenAt: Date.now() }));
}

export function forgetLastRoom(roomId: string): void {
  if (readLastRoom()?.roomId === roomId) {
    write(LAST_ROOM_KEY, null);
  }
}

export interface RunRecord {
  best: number;
  isNewBest: boolean;
}

/** Saves how far a finished run got, and says whether it's the furthest yet. */
export function recordRun(level: number): RunRecord {
  const stored = Number.parseInt(read(BEST_LEVEL_KEY) ?? "", 10);
  const previous = Number.isFinite(stored) ? stored : 0;
  if (level > previous) {
    write(BEST_LEVEL_KEY, String(level));
  }
  return { best: Math.max(previous, level), isNewBest: level > previous };
}
