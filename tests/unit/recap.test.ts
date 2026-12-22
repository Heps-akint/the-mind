import { describe, expect, it } from "vitest";
import type { ResolvedCard, SeatId } from "@shared/protocol";
import { describeClosestCall, describeMistake, describeStar } from "@client/recap";

const names = { partner: "Sam", selfSeatId: "host" as const };

function card(seatId: SeatId, value: number, timestamp: number, resolution: ResolvedCard["resolution"] = "played"): ResolvedCard {
  return { level: 3, resolution, seatId, timestamp, value };
}

describe("table recap", () => {
  it("says who jumped which cards", () => {
    const pile = [card("guest", 25, 9, "misplay_discard"), card("guest", 31, 9, "misplay_discard"), card("host", 40, 9)];
    expect(describeMistake(pile, names)).toBe("You played 40, but Sam still had 25 and 31.");
    expect(describeMistake(pile, { partner: "your partner", selfSeatId: "guest" })).toBe("Your partner played 40, but you still had 25 and 31.");
    expect(describeMistake([card("host", 40, 9)], names)).toBeNull();
  });

  it("lists only the last star's cards", () => {
    const pile = [
      card("host", 2, 1, "scan_discard"),
      card("guest", 5, 1, "scan_discard"),
      card("host", 10, 8, "scan_discard"),
      card("guest", 20, 8, "scan_discard")
    ];
    expect(describeStar(pile, names)).toBe("You threw out 10 and Sam threw out 20.");
  });

  it("picks the tightest hand-over between the two of you", () => {
    const pile = [card("host", 10, 0), card("host", 11, 500), card("guest", 40, 4000), card("host", 42, 5300)];
    expect(describeClosestCall(pile, names)).toBe("Closest call: Sam played 40, then you played 42, 1.3 seconds later.");
    expect(describeClosestCall([card("host", 10, 0), card("guest", 90, 100)], names)).toBeNull();
  });
});
