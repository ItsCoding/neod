// The Terminal's start screen, "+", its picker, the quick starts and the phone's sheets (card 14, 3.5 to 3.9).
// With E2E_PICTURES=<folder> every new screen is also saved there, light and dark.
import type { Locator, Page } from "@playwright/test";
import {
	expect,
	pinDomTerminalRenderer,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { headerFits, lettersShown } from "../fixtures/phone-header.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,docker,terminal,settings,desktop",
	},
});

const PICTURES = process.env.E2E_PICTURES;

/** The screen as it is, in light and in dark. */
async function picture(page: Page, name: string) {
	if (!PICTURES) return;
	const width = page.viewportSize()?.width ?? 0;
	// The app's reduced-motion rule gives every element a transition of 0.01 ms, so an inherited colour follows a theme
	// switch one level a frame: a picture can be taken halfway. No transitions while the pictures are taken.
	const still = await page.addStyleTag({
		content: "*, *::before, *::after { transition-property: none !important; }",
	});
	for (const scheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme: scheme, reducedMotion: "reduce" });
		await page.waitForTimeout(350);
		await page.screenshot({
			path: `${PICTURES}/${name}-${width}-${scheme}.png`,
		});
	}
	await page.emulateMedia({ colorScheme: "dark", reducedMotion: null });
	await still.evaluate((el) => (el as Element).remove());
}

/** The text's contrast against the background behind it (WCAG). */
const contrast = (text: Locator) =>
	text.evaluate((el) => {
		const rgb = (value: string) =>
			(value.match(/[\d.]+/g) ?? []).map(Number) as number[];
		const light = (value: number[]) => {
			const [r, g, b] = value.slice(0, 3).map((c) => {
				const v = c / 255;
				return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
			});
			return 0.2126 * (r ?? 0) + 0.7152 * (g ?? 0) + 0.0722 * (b ?? 0);
		};
		let behind: Element | null = el;
		let back = [0, 0, 0, 0];
		while (behind && (back[3] ?? 1) === 0) {
			back = rgb(getComputedStyle(behind).backgroundColor);
			behind = behind.parentElement;
		}
		const [a, b] = [light(rgb(getComputedStyle(el).color)), light(back)];
		return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
	});

/** Readable in both themes, also right after the theme was switched with the page open. */
async function readable(page: Page, texts: Locator[]) {
	for (const colorScheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme });
		for (const text of texts)
			await expect.poll(() => contrast(text)).toBeGreaterThanOrEqual(4.5);
	}
}

/** Nothing sticks out to the side: what is wider than its box is cut or scrolls sideways. */
async function noSideways(page: Page) {
	const wide = await page.evaluate(() => {
		const found: string[] = [];
		for (const el of document.querySelectorAll<HTMLElement>(
			".trm-start, .trm-start *, .trm-pick, .trm-pick *, .trm-pf, .trm-pf *, .trm-panel *, .trm-switch, .trm-switch *",
		)) {
			const style = getComputedStyle(el);
			if (style.overflowX !== "visible") continue;
			if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1)
				found.push(`${el.tagName}.${el.className}`);
		}
		return found;
	});
	expect(wide).toEqual([]);
}

const terminal = (page: Page) => appFrame(page, "terminal");
const tabNames = (page: Page) =>
	page.locator(".wm-bar .trm-tab .trm-tab-n").allTextContents();
const plus = (page: Page) =>
	page.locator(".wm-bar").getByRole("button", { name: "New session" });
const arrow = (page: Page) =>
	page
		.locator(".wm-bar")
		.getByRole("button", { name: "Choose where to start a session" });
const connected = (page: Page) =>
	expect(page.locator(".trm-status")).toContainText("Controller");
/** The place field of the start screen or of the options. */
const where = (of: Locator) => of.getByRole("button", { name: /^Where:/ });
const chosenOption = (page: Page) =>
	page.locator('[role="option"][aria-selected="true"]');

test("a session where Claude Code asks something stands first, under Waiting for you", async ({
	page,
	server,
	context,
}) => {
	// the mock host runs no Claude Code: the look neod takes is answered here
	await page.route(/\/trpc\/[^?]*terminal\.claude\.probe/, async (route) => {
		const response = await route.fetch();
		const url = new URL(route.request().url());
		const names = decodeURIComponent(url.pathname).split("/trpc/")[1];
		const answers = (await response.json()) as unknown[];
		for (const [at, name] of (names ?? "").split(",").entries())
			if (name === "terminal.claude.probe")
				answers[at] = {
					result: { data: { present: true, state: "waiting" } },
				};
		await route.fulfill({ response, json: answers });
	});
	await pinDomTerminalRenderer(context);
	await firstRunSetup(page, server);
	await page.goto("/terminal/new");
	const options = page.getByRole("dialog", { name: "New terminal session" });
	await options.getByLabel("Session name").fill("review");
	await options
		.getByRole("button", { name: /^(Create|Start) session$/ })
		.click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	await page.goto("/terminal/sessions");
	const waiting = page.getByRole("region", { name: "Waiting for you" });
	await expect(waiting.getByRole("listitem")).toContainText("review");
	await expect(waiting).toContainText("Claude Code asks you something");
	await expect(page.getByRole("region", { name: "Open" })).toHaveCount(0);
	await noSideways(page);
	await picture(page, "15-start-waiting");
});

test.describe("desktop", () => {
	test.beforeEach(({ isMobile }) => {
		test.skip(Boolean(isMobile), "the desktop's windows");
	});

	test.use({ viewport: { width: 1280, height: 800 } });

	test("the start screen, + on the target in front, the picker, the keys and a quick start", async ({
		page,
		server,
		context,
	}) => {
		// one walk through every screen, each saved twice when pictures are asked for
		test.slow();
		await pinDomTerminalRenderer(context);
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		const search = terminal(page).getByRole("searchbox", {
			name: "Search sessions, machines and commands",
		});
		await expect(search).toBeFocused();
		await expect(terminal(page).getByText("No sessions yet")).toBeVisible();
		await noSideways(page);
		await picture(page, "01-start-empty");

		// Where: this host is chosen, "Start session" starts it and opens it as a tab
		await expect(where(terminal(page))).toContainText("This host");
		await terminal(page).getByRole("button", { name: "Start session" }).click();
		await connected(page);
		await expect.poll(() => tabNames(page)).toHaveLength(1);

		// "+" takes the same target, and a double click starts one
		await plus(page).dblclick();
		await expect.poll(() => tabNames(page)).toHaveLength(2);
		await connected(page);
		await page.waitForTimeout(500);
		expect(await tabNames(page)).toHaveLength(2);

		// the arrow: the picker, its containers
		await arrow(page).click();
		const list = page.getByRole("listbox", {
			name: "Where to start a session",
		});
		await expect(
			list.getByRole("option", { name: /Same as this tab/ }),
		).toBeVisible();
		await noSideways(page);
		await picture(page, "02-picker");
		await list.getByRole("option", { name: /Containers…/ }).click();
		const places = page.getByRole("listbox", { name: "Places" });
		await expect(
			page.getByRole("combobox", { name: "Search places" }),
		).toBeFocused();
		await noSideways(page);
		await picture(page, "03-picker-containers");
		const container = places.getByRole("option").first();
		const containerName = (await container.locator("b").textContent()) ?? "";
		await container.click();
		await expect.poll(() => tabNames(page)).toHaveLength(3);
		await connected(page);

		// "+" on a container's tab opens another shell in that container
		await plus(page).click();
		await expect.poll(() => tabNames(page)).toHaveLength(4);
		expect((await tabNames(page))[3]).toContain(containerName);
		await connected(page);

		// the keys, also with the terminal focused
		await page.locator(".xterm-helper-textarea").focus();
		const url = page.url();
		await page.keyboard.press("Alt+Shift+BracketLeft");
		await expect(page).not.toHaveURL(url);
		await page.keyboard.press("Alt+Shift+BracketRight");
		await expect(page).toHaveURL(url);
		await page.keyboard.press("Alt+Shift+KeyP");
		await expect(list).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(list).toBeHidden();
		await page.keyboard.press("Alt+Shift+KeyT");
		await expect.poll(() => tabNames(page)).toHaveLength(5);
		await connected(page);
		// closing a running one asks
		await page.keyboard.press("Alt+Shift+KeyX");
		const ask = page.getByRole("dialog", { name: "Close terminal" });
		await expect(ask).toBeVisible();
		await ask.getByRole("button", { name: /^Kill/ }).click();
		await expect.poll(() => tabNames(page)).toHaveLength(4);

		// the options beside the start screen, kept as a quick start
		await arrow(page).click();
		await page
			.getByRole("option", { name: "New session with options…" })
			.click();
		const options = page.getByRole("dialog", { name: "New terminal session" });
		await expect(options.getByLabel("Session name")).toBeFocused();
		await where(options).click();
		await page.getByRole("option", { name: /^This host/ }).click();
		await expect(where(options)).toContainText("This host");
		await options.getByLabel("Session name").fill("Logs");
		await options.getByLabel("Start directory").fill("/srv");
		// a command that stays, so the session does
		await options
			.getByLabel("Start command")
			.fill("echo quick-start-ran; exec sleep 600");
		await options
			.getByRole("checkbox", { name: /Keep as a quick start/ })
			.check();
		await noSideways(page);
		await readable(page, [
			options.getByRole("heading", { name: "New terminal session" }),
			options.locator(".trm-keep b"),
		]);
		await picture(page, "04-options");
		await options.getByRole("button", { name: "Create session" }).click();
		await connected(page);

		// the start screen with all its parts
		await page
			.locator(".wm-bar")
			.getByRole("button", { name: "Choose where to start a session" })
			.click();
		await page.getByRole("option", { name: "Start screen" }).click();
		const quick = terminal(page).getByRole("region", { name: "Quick starts" });
		await expect(quick.getByRole("button", { name: /^Logs/ })).toBeVisible();
		const open = terminal(page).getByRole("region", { name: "Open" });
		await expect(open).toBeVisible();
		// ended by the owner above: it is nowhere
		await expect(
			terminal(page).getByRole("region", { name: "Recent" }),
		).toHaveCount(0);
		await noSideways(page);
		await picture(page, "05-start");
		await open.getByRole("listitem").first().hover();
		await picture(page, "06-start-row");
		await quick.scrollIntoViewIfNeeded();
		await picture(page, "07-start-quick");

		// the search says what Enter does
		await arrow(page).click();
		await page.getByRole("option", { name: "Start screen" }).click();
		await search.fill("logs");
		await expect(terminal(page).getByText(/^Enter opens Logs/)).toBeVisible();
		await picture(page, "08-start-search");
		await search.fill("");

		// a quick start written somewhere else is shown before it runs
		await page.evaluate(() =>
			localStorage.removeItem("neo-terminal-seen-quick-starts"),
		);
		await quick.getByRole("button", { name: /^Logs/ }).click();
		const confirm = page.getByRole("dialog", { name: "Run “Logs”?" });
		await expect(confirm).toContainText("echo quick-start-ran");
		await picture(page, "09-quick-start-ask");
		await confirm.getByRole("button", { name: "Start and run" }).click();
		await connected(page);

		// the shortcuts window names them
		// "?" is typing while the terminal or a field has the keyboard: give it to a tile of the start screen
		await arrow(page).click();
		await page.getByRole("option", { name: "Start screen" }).click();
		await terminal(page).getByRole("button", { name: "Start session" }).focus();
		await page.keyboard.press("Shift+?");
		const shortcuts = page.getByRole("dialog", { name: /Keyboard shortcuts/ });
		const group = shortcuts.getByRole("region", { name: "Terminal" });
		await group.scrollIntoViewIfNeeded();
		await expect(group.getByText("Close the tab")).toBeVisible();
		await picture(page, "10-shortcuts");
	});

	test("a container picked by keyboard; an ended session is nowhere, one that ended by itself waits under Recent", async ({
		page,
		server,
		context,
	}) => {
		await pinDomTerminalRenderer(context);
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		const screen = terminal(page);
		const field = where(screen);
		const start = screen.getByRole("button", { name: "Start session" });
		const open = screen.getByRole("region", { name: "Open" });
		const recent = screen.getByRole("region", { name: "Recent" });

		await field.focus();
		await page.keyboard.press("Enter");
		const search = page.getByRole("combobox", { name: "Search places" });
		await expect(search).toBeFocused();
		await noSideways(page);
		await picture(page, "13-place-panel");
		// Escape gives the focus back and takes nothing
		await page.keyboard.press("Escape");
		await expect(field).toBeFocused();
		await expect(field).toContainText("This host");

		await page.keyboard.press("Enter");
		await page
			.getByRole("group", { name: "Kind of place" })
			.getByRole("button", { name: /^Containers/ })
			.click();
		await expect(search).toBeFocused();
		await page.keyboard.press("ArrowDown");
		const picked = (await chosenOption(page).locator("b").textContent()) ?? "?";
		await page.keyboard.press("Enter");
		await expect(field).toBeFocused();
		await expect(field).toContainText(picked);
		await page.keyboard.press("Tab");
		await expect(start).toBeFocused();
		await page.keyboard.press("Enter");
		await connected(page);
		expect((await tabNames(page))[0]).toContain(picked);

		// ended by the owner: gone at once, with its tab, and nothing to remove
		const ended = page.url();
		await arrow(page).click();
		await page.getByRole("option", { name: "Start screen" }).click();
		await open.getByRole("button", { name: /^More actions for/ }).click();
		await page.getByRole("menuitem", { name: "Kill session…" }).click();
		await page
			.getByRole("dialog")
			.getByRole("button", { name: "Kill session" })
			.click();
		await expect(open).toHaveCount(0);
		await expect(recent).toHaveCount(0);
		await expect.poll(() => tabNames(page)).toHaveLength(0);
		await page.reload();
		await expect(screen.getByText("No sessions yet")).toBeVisible();
		await expect(recent).toHaveCount(0);

		// a link to it says that the owner ended it: the socket carries what neod knows
		await page.goto(ended);
		await expect(page.getByText("This session has ended")).toBeVisible();
		// a link that names a place neod does not have picks no other one
		await gotoApp(page, "/terminal/new?target=not-there&command=uptime");
		const options = page.getByRole("dialog", { name: "New terminal session" });
		await expect(
			options.getByText("That place is not available. Pick another one."),
		).toBeVisible();
		await expect(
			options.getByRole("button", { name: /^(Create|Start) session$/ }),
		).toBeDisabled();
		await gotoApp(page, "/terminal/sessions");

		// ended by itself: the shell was left, neod keeps it for a day
		await where(screen).click();
		await page.getByRole("option", { name: /^This host/ }).click();
		await start.click();
		await connected(page);
		await page.locator(".xterm-helper-textarea").focus();
		await page.keyboard.type("exit\n");
		const left = page.url();
		await arrow(page).click();
		await page.getByRole("option", { name: "Start screen" }).click();
		await expect(recent.getByRole("listitem")).toHaveCount(1);
		await expect(open).toHaveCount(0);
		await noSideways(page);
		await picture(page, "14-start-recent");
		// a second window still shows the ended session
		const other = await page.context().newPage();
		await other.goto(left);
		await expect(other.getByText("Session ended")).toBeVisible();
		await recent.getByRole("button", { name: /^Start again/ }).click();
		await connected(page);
		await arrow(page).click();
		await page.getByRole("option", { name: "Start screen" }).click();
		await recent.getByRole("button", { name: /^Remove / }).click();
		await expect(recent).toHaveCount(0);
		// removed by the owner: its tab there goes too, at once
		await expect(other.getByText("Session ended")).toHaveCount(0);
		await expect(other).not.toHaveURL(left);
		await other.close();
	});

	test("a narrow window: the options take its place, nothing sticks out", async ({
		page,
		server,
	}) => {
		await page.setViewportSize({ width: 760, height: 640 });
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/new");
		await expect(
			page.getByRole("dialog", { name: "New terminal session" }),
		).toBeVisible();
		await noSideways(page);
		await picture(page, "11-options-narrow");

		// a wide window: beside the start screen
		await page.setViewportSize({ width: 1280, height: 800 });
		await page.keyboard.press("Alt+Shift+ArrowUp");
		await expect(
			terminal(page).getByRole("region", { name: "Where" }),
		).toBeVisible();
		await noSideways(page);
		await picture(page, "12-options-beside");
	});
});

test.describe("phone", () => {
	test.beforeEach(({ isMobile }) => {
		test.skip(!isMobile, "the phone's screens");
	});

	const touchSwipe = async (page: Page, selector: string, dx: number) => {
		const box = await page.locator(selector).boundingBox();
		if (!box) throw new Error(`no ${selector}`);
		const client = await page.context().newCDPSession(page);
		const y = box.y + box.height / 2;
		const x = box.x + box.width / 2;
		const at = (px: number) => [{ x: px, y }];
		await client.send("Input.dispatchTouchEvent", {
			type: "touchStart",
			touchPoints: at(x - dx / 2),
		});
		for (let step = 1; step <= 5; step++)
			await client.send("Input.dispatchTouchEvent", {
				type: "touchMove",
				touchPoints: at(x - dx / 2 + (dx * step) / 5),
			});
		await client.send("Input.dispatchTouchEvent", {
			type: "touchEnd",
			touchPoints: [],
		});
		await client.detach();
	};

	test("the root, the new-session sheet, the header swipe and the sheet of open sessions", async ({
		page,
		server,
		context,
	}) => {
		await pinDomTerminalRenderer(context);
		await firstRunSetup(page, server);
		await gotoApp(page, "/terminal/sessions");
		const start = page.getByRole("button", { name: "Start session" });
		const field = page.getByRole("button", { name: /^Where:/ });
		await expect(start).toBeVisible();
		await expect(field).toContainText("This host");
		await noSideways(page);
		await picture(page, "20-phone-root-empty");

		// the sheet "Where?": the kinds as chips, stacks fold open, and the keyboard reaches all of it
		await field.click();
		const places = page.getByRole("dialog", { name: "Where?" });
		await expect(places).toBeVisible();
		await noSideways(page);
		await picture(page, "28-phone-where");
		await places
			.getByRole("group", { name: "Kind of place" })
			.getByRole("button", { name: /^Containers/ })
			.click();
		const listbox = places.getByRole("listbox", { name: "Places" });
		await listbox.focus();
		await page.keyboard.press("Home");
		if (await chosenOption(page).evaluate((el) => el.matches(".is-fold"))) {
			await page.keyboard.press("Enter");
			await page.keyboard.press("ArrowDown");
		}
		await picture(page, "29-phone-where-stack");
		const picked = (await chosenOption(page).locator("b").textContent()) ?? "?";
		await page.keyboard.press("Enter");
		await expect(places).toHaveCount(0);
		await expect(field).toContainText(picked);
		await field.click();
		await places
			.getByRole("option", { name: /^This host/ })
			.first()
			.click();
		await expect(field).toContainText("This host");

		await page
			.getByRole("link", { name: "New session" })
			.or(page.getByRole("button", { name: "New session" }))
			.first()
			.click();
		const sheet = page.getByRole("dialog", { name: "New terminal session" });
		await expect(where(sheet)).toContainText("This host");
		await noSideways(page);
		await picture(page, "21-phone-new-sheet");
		await sheet.getByLabel("Session name").fill("alpha");
		await sheet.getByText("Start directory and command").click();
		await sheet.getByLabel("Start command").fill("sleep 600");
		await sheet
			.getByRole("checkbox", { name: /Keep as a quick start/ })
			.check();
		await picture(page, "22-phone-new-sheet-more");
		await sheet.getByRole("button", { name: "Start session" }).click();
		const switcher = page.getByRole("button", { name: "Switch session" });
		await expect(switcher).toContainText("alpha");

		// a second one from the root, where the last used place is chosen
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		await start.click();
		await expect(switcher).toContainText("This host");
		const second = page.url();

		// swipe on the header: the neighbouring open session, and back
		await touchSwipe(page, ".trm-ph", 200);
		await expect(switcher).toContainText("alpha");
		await touchSwipe(page, ".trm-ph", -200);
		await expect(page).toHaveURL(second);

		await switcher.click();
		const open = page.getByRole("list", { name: "Open sessions" });
		await expect(open.getByRole("listitem")).toHaveCount(2);
		await noSideways(page);
		await picture(page, "23-phone-open-sheet");
		// the handle's keyboard way to reorder
		await open.getByRole("button", { name: /^Move alpha/ }).press("ArrowDown");
		await expect(open.getByRole("listitem").nth(1)).toContainText("alpha");
		// closing a running one asks, as on the desktop
		await open.getByRole("button", { name: "Close alpha" }).click();
		const ask = page.getByRole("dialog", { name: "Close terminal" });
		await expect(ask).toBeVisible();
		await ask.getByRole("button", { name: /^Kill/ }).click();
		await expect(ask).toBeHidden();

		// ended by the owner: nowhere. Ended by itself (the shell is left): under Recent
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		const openList = page.getByRole("region", { name: "Open" });
		const recent = page.getByRole("region", { name: "Recent" });
		await expect(openList.getByRole("listitem")).toHaveCount(1);
		await expect(openList).not.toContainText("alpha");
		await expect(recent).toHaveCount(0);
		await openList.getByRole("link").click();
		await expect(page.locator(".trm-pstat")).toContainText(
			/Controller|Connected/,
		);
		await page.locator(".xterm-helper-textarea").focus();
		await page.keyboard.type("exit\n");
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		await expect(recent.getByRole("listitem")).toHaveCount(1);
		await expect(openList).toHaveCount(0);
		await start.click();
		await page.getByRole("button", { name: "Back to Sessions" }).click();
		await expect(openList.getByRole("listitem")).toHaveCount(1);
		await noSideways(page);
		await picture(page, "24-phone-root");
		await page
			.getByRole("region", { name: "Quick starts" })
			.scrollIntoViewIfNeeded();
		await picture(page, "25-phone-root-below");
	});

	test("the header of a session gives its name the room, and everything else is still there", async ({
		page,
		server,
	}) => {
		await pinDomTerminalRenderer(page.context());
		await firstRunSetup(page, server);
		const name = "nightly backup of the photo library";
		await page.goto("/terminal/new");
		const sheet = page.getByRole("dialog", { name: "New terminal session" });
		await sheet.getByLabel("Session name").fill(name);
		await sheet.getByRole("button", { name: "Start session" }).click();
		await expect(page.locator(".trm-pstat")).toContainText(
			/Controller|Connected/,
		);

		const switcher = page.getByRole("button", {
			name: `Switch session: ${name}`,
		});
		const header = page.locator(".trm-ph");
		const detach = header.getByRole("button", { name: "Detach" });
		const more = header.getByRole("button", { name: "More" });
		const menu = page.getByRole("dialog", { name: "More" });
		const rarer = ["Files", "Attach file", "Clipboard history", "History"];

		// Detach stands outside the menu only where the name still shows 14 letters; the narrowest phones have it inside
		for (const width of [390, 360, 320]) {
			await page.setViewportSize({ width, height: 780 });
			await expect(switcher).toBeVisible();
			await expect(
				header.getByRole("button", { name: "Back to Sessions" }),
			).toBeVisible();
			await expect(detach).toHaveCount(width < 360 ? 0 : 1);
			expect(await headerFits(page), `header at ${width}`).toBe(true);
			expect(
				await lettersShown(page),
				`letters at ${width}`,
			).toBeGreaterThanOrEqual(14);

			await more.click();
			for (const entry of rarer)
				await expect(
					menu.getByRole("button", { name: entry, exact: true }),
				).toBeVisible();
			await expect(menu.getByRole("button", { name: "Detach" })).toHaveCount(
				width < 360 ? 1 : 0,
			);
			await page.keyboard.press("Escape");
			await expect(menu).toHaveCount(0);
		}

		await page.setViewportSize({ width: 390, height: 844 });
		await picture(page, "26-phone-terminal");
		await more.click();
		await picture(page, "27-phone-more");
		// the file picker opens from the menu, within the tap
		const chooser = page.waitForEvent("filechooser");
		await menu.getByRole("button", { name: "Attach file" }).click();
		await chooser;
		await expect(menu).toHaveCount(0);

		await more.click();
		await menu.getByRole("button", { name: "Clipboard history" }).click();
		await expect(page.getByRole("dialog")).toContainText(/clipboard/i);
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);

		// the name is where the sheet of open sessions is tapped
		await switcher.click();
		await expect(page.getByRole("dialog", { name: "Sessions" })).toBeVisible();
		await page.keyboard.press("Escape");

		await more.click();
		await menu.getByRole("button", { name: "History", exact: true }).click();
		await expect(page).toHaveURL(/history=true/);
	});
});
