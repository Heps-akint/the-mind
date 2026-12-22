import { expect, test as base, type APIRequestContext, type Browser, type Page } from "@playwright/test";
import { createRoomResponseSchema, FOCUS_TRANSITION_MS } from "@shared/protocol";
import { createPublicRoomState, createRoomEngineState } from "@shared/game-core";
import { APP_VERSION, PROTOCOL_VERSION } from "@shared/version";

// New rooms are limited per person, and locally everyone looks like the same person.
// Each test sends its own address, the way Cloudflare does for real players.
const test = base.extend({
  // eslint-disable-next-line no-empty-pattern -- Playwright needs the braces
  extraHTTPHeaders: async ({}, provide, testInfo) => {
    await provide({ "cf-connecting-ip": testInfo.testId });
  }
});

interface RenderedCard {
  value: number;
}

interface RenderedRoomState {
  phase: string;
  level: number;
  lives: number;
  pile: RenderedCard[];
  inviteLink: string | null;
  self: {
    hand: number[];
  };
  remote: {
    handCount: number;
  };
}

async function renderText(page: Page) {
  return page.evaluate<RenderedRoomState>(() => JSON.parse(window.render_game_to_text()) as RenderedRoomState);
}

async function expectRoomFitsViewport(page: Page) {
  const dimensions = await page.evaluate(() => ({
    innerHeight: window.innerHeight,
    innerWidth: window.innerWidth,
    scrollHeight: document.documentElement.scrollHeight,
    scrollWidth: document.documentElement.scrollWidth
  }));

  expect(dimensions.scrollHeight).toBeLessThanOrEqual(dimensions.innerHeight + 1);
  expect(dimensions.scrollWidth).toBeLessThanOrEqual(dimensions.innerWidth + 1);
}

async function misplayLevel(hostPage: Page, guestPage: Page) {
  const hostState = await renderText(hostPage);
  const guestState = await renderText(guestPage);
  const hostCard = hostState.self.hand[0];
  const guestCard = guestState.self.hand[0];

  expect(hostCard).toBeDefined();
  expect(guestCard).toBeDefined();

  const higherCard = Math.max(hostCard ?? 0, guestCard ?? 0);
  const activePage = hostCard === higherCard ? hostPage : guestPage;

  await activePage.locator(".hand-card-active").click();

  return {
    guestCard,
    hostCard
  };
}

/** Both players hold Space until the round goes live, then let go. */
async function holdBothHands(first: Page, second: Page) {
  for (const player of [first, second]) {
    await expect(player.locator(".hand-spot")).toBeVisible();
    await player.keyboard.down("Space");
  }
  for (const player of [first, second]) {
    await expect(player.locator(".room-live")).toBeVisible({ timeout: FOCUS_TRANSITION_MS + 3000 });
    await player.keyboard.up("Space");
  }
}

async function openRoom(
  { baseURL, browser, page, request }: { baseURL: string | undefined; browser: Browser; page: Page; request: APIRequestContext },
  deals: Record<number, { host: number[]; guest: number[] }>
) {
  const response = await request.post(`${baseURL}/api/rooms`, { data: { debugPreset: { deals, seed: 97531 } } });
  expect(response.ok()).toBeTruthy();
  const room = createRoomResponseSchema.parse(await response.json());
  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();
  await page.goto(room.hostInviteUrl);
  await guestPage.goto(room.guestInviteUrl);
  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");
  return { guestContext, guestPage, room };
}

test("host and guest can clear level 1 then trigger a level 2 misplay", async ({
  browser,
  page,
  request,
  baseURL
}) => {
  const createResponse = await request.post(`${baseURL}/api/rooms`, {
    data: {
      debugPreset: {
        seed: 123456,
        deals: {
          1: {
            host: [10],
            guest: [90]
          },
          2: {
            host: [40, 80],
            guest: [25, 60]
          }
        }
      }
    }
  });

  expect(createResponse.ok()).toBeTruthy();
  const room = createRoomResponseSchema.parse(await createResponse.json());

  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();

  await page.goto(room.hostInviteUrl);
  await guestPage.goto(room.guestInviteUrl);

  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");
  await expect.poll(async () => (await renderText(guestPage)).phase).toBe("between_levels");

  await holdBothHands(page, guestPage);

  await page.getByRole("button", { name: /10/ }).click();
  await guestPage.getByRole("button", { name: /90/ }).click();

  await expect.poll(async () => (await renderText(page)).level).toBe(2);
  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");

  await holdBothHands(page, guestPage);

  await page.getByRole("button", { name: /40/ }).click();

  await expect.poll(async () => (await renderText(page)).lives).toBe(1);
  await expect.poll(async () => (await renderText(guestPage)).lives).toBe(1);
  await expect.poll(async () => (await renderText(page)).pile.map((card) => card.value)).toEqual([
    25,
    40
  ]);

  await guestContext.close();
});

test("rematch deals fresh opening hands in the same room", async ({
  browser,
  page,
  request,
  baseURL
}) => {
  const createResponse = await request.post(`${baseURL}/api/rooms`, {
    data: {}
  });

  expect(createResponse.ok()).toBeTruthy();
  const room = createRoomResponseSchema.parse(await createResponse.json());

  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();

  await page.goto(room.hostInviteUrl);
  await guestPage.goto(room.guestInviteUrl);

  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");
  await expect.poll(async () => (await renderText(guestPage)).phase).toBe("between_levels");

  await holdBothHands(page, guestPage);

  const openingHands = await misplayLevel(page, guestPage);

  await expect.poll(async () => (await renderText(page)).level).toBe(2);
  await expect.poll(async () => (await renderText(page)).lives).toBe(1);
  await expect.poll(async () => (await renderText(guestPage)).lives).toBe(1);

  await holdBothHands(page, guestPage);

  await misplayLevel(page, guestPage);

  await expect.poll(async () => (await renderText(page)).phase).toBe("lost");
  await expect.poll(async () => (await renderText(guestPage)).phase).toBe("lost");

  await page.getByRole("button", { name: "Play again" }).click();
  await guestPage.getByRole("button", { name: "Play again" }).click();

  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");
  await expect.poll(async () => (await renderText(guestPage)).phase).toBe("between_levels");

  await holdBothHands(page, guestPage);

  const rematchHostState = await renderText(page);
  const rematchGuestState = await renderText(guestPage);
  const rematchOpeningHands = {
    hostCard: rematchHostState.self.hand[0],
    guestCard: rematchGuestState.self.hand[0]
  };

  expect(rematchOpeningHands).not.toEqual(openingHands);

  await guestContext.close();
});

test("request overlays stay inside the viewport and clear of the hand", async ({
  browser,
  page,
  request,
  baseURL
}) => {
  const createResponse = await request.post(`${baseURL}/api/rooms`, {
    data: {
      debugPreset: {
        seed: 987654,
        deals: {
          1: {
            host: [10],
            guest: [90]
          }
        }
      }
    }
  });

  expect(createResponse.ok()).toBeTruthy();
  const room = createRoomResponseSchema.parse(await createResponse.json());
  const guestContext = await browser.newContext();
  const guestPage = await guestContext.newPage();

  await page.goto(room.hostInviteUrl);
  await guestPage.goto(room.guestInviteUrl);
  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");

  await holdBothHands(page, guestPage);
  await page.getByRole("button", { name: "Throw star" }).click();

  await expect(page.locator(".request-sheet")).toBeVisible();

  const layout = await page.evaluate(() => {
    const sheet = document.querySelector(".request-sheet")?.getBoundingClientRect();
    const hand = document.querySelector(".hand-zone")?.getBoundingClientRect();

    if (!sheet || !hand) {
      throw new Error("Expected request layout was not rendered.");
    }

    return {
      handTop: hand.top,
      sheetBottom: sheet.bottom,
      sheetLeft: sheet.left,
      sheetRight: sheet.right,
      viewportWidth: window.innerWidth
    };
  });

  expect(layout.sheetLeft).toBeGreaterThanOrEqual(0);
  expect(layout.sheetRight).toBeLessThanOrEqual(layout.viewportWidth);
  expect(layout.sheetBottom).toBeLessThanOrEqual(layout.handTop);

  await guestContext.close();
});

test("the full room remains usable without scrolling at 320 by 568", async ({
  browser,
  page,
  request,
  baseURL
}) => {
  await page.setViewportSize({ height: 568, width: 320 });

  const createResponse = await request.post(`${baseURL}/api/rooms`, {
    data: {
      debugPreset: {
        seed: 246810,
        deals: {
          1: {
            host: [18],
            guest: [72]
          }
        }
      }
    }
  });

  expect(createResponse.ok()).toBeTruthy();
  const room = createRoomResponseSchema.parse(await createResponse.json());
  const guestContext = await browser.newContext({ viewport: { height: 568, width: 320 } });
  const guestPage = await guestContext.newPage();

  await page.goto(room.hostInviteUrl);
  await guestPage.goto(room.guestInviteUrl);
  await expect.poll(async () => (await renderText(page)).phase).toBe("between_levels");
  await expectRoomFitsViewport(page);

  await holdBothHands(page, guestPage);
  await expect(page.getByRole("button", { name: /18/ })).toBeEnabled();
  await expectRoomFitsViewport(page);

  await page.getByRole("button", { name: "Throw star" }).click();
  await expect(page.locator(".request-sheet")).toBeVisible();
  await expectRoomFitsViewport(page);

  await guestContext.close();
});

test("title table fits a small phone and the rules open over it", async ({ page }) => {
  await page.setViewportSize({ height: 568, width: 320 });
  await page.goto("/");
  await expectRoomFitsViewport(page);

  const howToPlay = page.getByRole("button", { name: /^How to play/ });
  await howToPlay.click();

  const rules = page.getByRole("dialog", { name: "How to play" });
  await expect(rules).toBeVisible();
  await expect(page.getByRole("button", { name: "Close the rules" })).toBeFocused();
  // The rules scroll inside their card, so the page itself still doesn't.
  await expectRoomFitsViewport(page);

  await page.keyboard.press("Escape");
  await expect(rules).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^How to play/ })).toBeFocused();
});

test("wide title table keeps the whole hand inside the viewport", async ({ page }) => {
  await page.setViewportSize({ height: 990, width: 1920 });
  await page.goto("/");
  await expectRoomFitsViewport(page);

  for (const name of [/^Start a game/, /^How to play/]) {
    const card = page.getByRole("button", { name });
    await expect(card).toBeVisible();
    // The hand deals in from below the table, so wait for it to settle before measuring.
    await expect.poll(async () => {
      const bounds = await card.boundingBox();
      return (bounds?.y ?? Infinity) + (bounds?.height ?? 0);
    }).toBeLessThanOrEqual(990);
  }
});

test("playing the start card opens a room with an empty seat", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /^Start a game/ }).click();

  await page.waitForURL(/\/room\/[a-z0-9]+$/u);
  await expect.poll(async () => (await renderText(page)).phase).toBe("waiting");
  await expect(page.getByText("Empty seat")).toBeVisible();
});

test("the ring only closes while both hands stay down", async ({ browser, page, request, baseURL }) => {
  const { guestContext, guestPage } = await openRoom({ baseURL, browser, page, request }, { 1: { guest: [90], host: [10] } });

  const spot = page.getByRole("button", { name: "Hold the amber circle" });
  await expect(spot).toBeVisible();
  const bounds = await spot.locator(".hand-spot-label").boundingBox();
  expect(bounds).not.toBeNull();
  await spot.click();
  await expect(page.getByText("Keep pressing until the ring closes.")).toBeVisible();
  await page.mouse.move((bounds?.x ?? 0) + (bounds?.width ?? 0) / 2, (bounds?.y ?? 0) + (bounds?.height ?? 0) / 2);
  await page.mouse.down();

  // Your hand shows up on the other side of the table.
  await expect(guestPage.getByText("Your partner's ready. Hold the amber circle.")).toBeVisible();
  await guestPage.keyboard.down("Space");
  await expect(page.getByText("No more talking")).toBeVisible();

  await page.mouse.up();
  await expect.poll(async () => (await renderText(guestPage)).phase).toBe("between_levels");

  // The circles mustn't have moved, or a second press would miss.
  await page.mouse.down();
  await expect(page.locator(".room-live")).toBeVisible({ timeout: FOCUS_TRANSITION_MS + 3000 });
  await page.mouse.up();
  await guestPage.keyboard.up("Space");
  await guestContext.close();
});

test("the win and rematch fit above the last number line", async ({ page, baseURL }) => {
  // Reopen a completed game without waiting for twelve rounds of countdowns.
  const now = Date.now();
  const roomId = "abc234";
  const state = createRoomEngineState({ now, roomId, seed: 42 });
  state.phase = "won";
  state.currentLevel = 12;
  state.lives = 5;
  state.scans = 4;
  state.summary = { kind: "game_won", level: 12, message: "All 12 levels down." };
  state.players.guest.joinedAt = now;
  state.players.guest.connected = true;
  state.pile = Array.from({ length: 24 }, (_, index) => ({
    level: 12, resolution: "played", seatId: index % 2 ? "guest" : "host", timestamp: now, value: 8 + index * 4
  }));
  const tokens = { guest: "guest-token-123456", host: "host-token-123456" };
  const snapshot = createPublicRoomState(state, "host", baseURL!, tokens, now);
  await page.route("**/bootstrap", (route) => route.fulfill({
    json: { appVersion: APP_VERSION, protocolVersion: PROTOCOL_VERSION, roomId, seatId: "host", canReconnect: true, wsPath: "/test-win", snapshot }
  }));
  await page.routeWebSocket("**/test-win", (socket) => {
    socket.onMessage((data) => { if (data === "ping") socket.send("pong"); });
  });
  await page.goto(`/room/${roomId}#${tokens.host}`);
  await expect(page.getByRole("button", { name: "Play again" })).toBeVisible();
  for (const [width, height] of [[402, 682], [320, 568], [568, 320]] as const) {
    await page.setViewportSize({ width, height });
    const line = await page.locator(".number-line").boundingBox();
    const result = await page.locator(".state-message").evaluate((panel) => ({
      bottom: Math.max(...Array.from(panel.children, (child) => child.getBoundingClientRect().bottom)),
      overflow: panel.scrollHeight - panel.clientHeight
    }));
    expect(result.overflow).toBeLessThanOrEqual(1);
    expect(result.bottom).toBeLessThan(line!.y);
    expect(line!.x + line!.width).toBeLessThanOrEqual(width);
  }
});

test("a double tap plays one card, and pressing with no cards does nothing", async ({ browser, page, request, baseURL }) => {
  const { guestContext, guestPage } = await openRoom(
    { baseURL, browser, page, request },
    { 1: { guest: [90], host: [10] }, 2: { guest: [95, 96], host: [1, 2] } }
  );
  await holdBothHands(page, guestPage);

  await page.getByRole("button", { name: /^10/ }).click();
  await expect.poll(async () => (await renderText(page)).self.hand).toEqual([]);
  await page.keyboard.press("Space");
  await page.keyboard.press("Space");
  await page.waitForTimeout(300);
  await expect(page.locator(".reconnect-strip")).toHaveCount(0);
  await guestPage.getByRole("button", { name: /^90/ }).click();
  await expect.poll(async () => (await renderText(page)).level).toBe(2);

  await holdBothHands(page, guestPage);
  await page.locator(".hand-card-active").dblclick();
  await page.waitForTimeout(400);
  const state = await renderText(page);
  expect(state.self.hand).toEqual([2]);
  expect(state.pile.map((card) => card.value)).toEqual([1]);
  await guestContext.close();
});

test("losing a player stops the round, and they get their cards back", async ({ browser, page, request, baseURL }) => {
  const { guestContext, guestPage } = await openRoom({ baseURL, browser, page, request }, { 1: { guest: [90], host: [10] } });
  await holdBothHands(page, guestPage);

  await guestPage.goto("about:blank");
  await expect(page.getByText("Your partner dropped out")).toBeVisible();
  await expect(page.getByRole("button", { name: /^10/ })).toBeDisabled();

  await guestPage.goBack();
  await expect(page.getByText("Your partner's back")).toBeVisible();
  await expect.poll(async () => (await renderText(guestPage)).self.hand).toEqual([90]);
  await holdBothHands(page, guestPage);
  await page.getByRole("button", { name: /^10/ }).click();
  await expect.poll(async () => (await renderText(guestPage)).pile.map((card) => card.value)).toEqual([10]);
  await guestContext.close();
});
