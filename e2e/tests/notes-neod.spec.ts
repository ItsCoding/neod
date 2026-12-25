import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// neod's own things in a page of the built app: "@" and live cards, what links to a page, the notes at a machine, and a
// code block's line put at a terminal's prompt, where nothing runs by itself. The cases run in the desktop project, except
// those whose title says "on the phone".

// No trace: Playwright's recorder walks the whole page at every step, and the speed test would measure that.
test.use({
	trace: "off",
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });
const saved = (page: Page) => page.getByRole("status", { name: "Status" });

async function newPage(page: Page, title: string) {
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill(title);
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	await expect(page).not.toHaveURL(from);
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(editor(page)).toBeVisible();
	await editor(page).click();
}

/** What the page did that it must not: a refused load, a request to another server, a script error or dialog. */
function watch(page: Page, origin: string) {
	const faults: string[] = [];
	page.on("request", (request) => {
		const url = request.url();
		if (!/^(blob|data):/.test(url) && new URL(url).origin !== origin)
			faults.push(`outside: ${url}`);
	});
	page.on("console", (message) => {
		if (message.text().includes("Content Security Policy"))
			faults.push(message.text());
	});
	page.on("pageerror", (error) => faults.push(error.message));
	page.on("dialog", (dialog) => {
		faults.push(`dialog: ${dialog.message()}`);
		void dialog.dismiss();
	});
	return faults;
}

/** The first machine of the mock host, picked in the list behind "@". */
async function mentionMachine(page: Page) {
	await page.keyboard.type("see @");
	const machines = page.getByRole("group", { name: "Machines" });
	const first = machines.getByRole("option").first();
	await expect(first).toBeVisible();
	const name = (await first.locator(".nt-at-n").innerText()).trim();
	await first.click();
	const chip = editor(page).getByRole("button", {
		name: new RegExp(`^${name}, Machine, `),
	});
	await expect(chip).toBeVisible();
	return { name, chip };
}

/** Puts blocks into the page as a paste of a copy from a page does. */
async function paste(page: Page, blocks: unknown[]) {
	await editor(page).evaluate((node, fragment) => {
		const data = new DataTransfer();
		data.setData(
			"application/x-slate-fragment",
			btoa(encodeURIComponent(JSON.stringify(fragment))),
		);
		node.dispatchEvent(
			new InputEvent("beforeinput", {
				inputType: "insertFromPaste",
				dataTransfer: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	}, blocks);
}

test("a machine is mentioned, shown on a card, opened, and names the page", async ({
	page,
	server,
}) => {
	const faults = watch(page, new URL(server.baseURL).origin);
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Builds");
	const { name, chip } = await mentionMachine(page);
	await page.keyboard.type(" for builds.");
	await expect(editor(page)).toContainText("for builds.");

	await page.keyboard.press("Enter");
	await page.keyboard.type("/");
	await page
		.locator('[role="combobox"][aria-autocomplete="list"]')
		.pressSequentially("Live card");
	await page.getByRole("option", { name: "Live card", exact: true }).click();
	await page
		.getByRole("group", { name: "Machines" })
		.getByRole("option", { name: new RegExp(name) })
		.click();
	const card = editor(page).getByRole("group", { name: `${name}, Machine` });
	await expect(card).toContainText("Memory");
	await expect(card.getByRole("button", { name: "Open" })).toBeVisible();
	await expect(saved(page)).toContainText("Synced");

	await chip.click();
	await page.getByRole("dialog").getByRole("button", { name: "Open" }).click();
	await expect(page).toHaveURL(/\/machines\//);
	await expect(page.locator(".nt-mention-card")).toHaveCount(0);
	const notes = page.locator(".nt-at-thing");
	await expect(notes).toContainText("Notes that mention this machine.");
	await notes.getByRole("button", { name: /Builds/ }).click();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}$/);
	await expect(editor(page)).toContainText("for builds.");
	expect(faults).toEqual([]);
});

test("a page mention links both ways", async ({ page, server }) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Photo server");
	await page.keyboard.type("the photos");
	await newPage(page, "Index");
	await page.keyboard.type("read @Photo");
	await page
		.getByRole("group", { name: "Pages" })
		.getByRole("option", { name: "Photo server" })
		.click();
	await expect(saved(page)).toContainText("Synced");
	await editor(page)
		.getByRole("button", { name: "Photo server, Page" })
		.click();
	await page.getByRole("dialog").getByRole("button", { name: "Open" }).click();
	await expect(editor(page)).toContainText("the photos");
	const linked = page.getByRole("navigation", { name: "Linked from" });
	await linked.getByRole("button", { name: "Index" }).click();
	await expect(editor(page)).toContainText("read");
});

test("a line of a code block is typed by the button at the terminal only, and not run", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Handy commands");
	await paste(page, [
		{
			type: "code_block",
			lang: "bash",
			children: [
				{ type: "code_line", children: [{ text: "# look around" }] },
				{ type: "code_line", children: [{ text: "echo not-run-yet" }] },
			],
		},
	]);
	await page.getByRole("button", { name: "To terminal" }).click();
	const asked = page.getByRole("dialog");
	await expect(asked).toContainText("there you choose “Put it at the prompt”");
	await asked
		.getByRole("button", { name: /neo-host|This server|host/i })
		.click();
	await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
	const bar = page.locator(".trm-from-note");
	await expect(bar).toContainText("From “Handy commands”:");
	await expect(bar.locator("code")).toHaveText("echo not-run-yet");
	const rows = page.locator(".xterm-rows > div");
	// the prompt is there, and nothing was typed into it
	await expect(rows.filter({ hasText: /\S/ }).first()).toBeVisible();
	await page.waitForTimeout(1500);
	await expect(rows.filter({ hasText: "echo not-run-yet" })).toHaveCount(0);
	// an Enter held down since before the click repeats into the terminal, and runs nothing that was put
	await page.locator(".xterm-helper-textarea").focus();
	await page.keyboard.down("Enter");
	await bar.getByRole("button", { name: "Put it at the prompt" }).click();
	await expect(bar).toContainText("neod did not run it");
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await page.keyboard.up("Enter");
	await expect(rows.filter({ hasText: "echo not-run-yet" })).toHaveCount(1);
	// no line of its own: the command has not been run
	await expect(rows.filter({ hasText: /^not-run-yet\s*$/ })).toHaveCount(0);
	await page.locator(".xterm-helper-textarea").press("Enter");
	await expect(rows.filter({ hasText: /^not-run-yet\s*$/ })).toHaveCount(1);
});

test("200 mentions and 50 cards open and type like plain text", async ({
	page,
	server,
}) => {
	test.setTimeout(180_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	const statusCalls: string[] = [];
	page.on("request", (request) => {
		if (request.url().includes("notes.things.status"))
			statusCalls.push(request.url());
	});

	const line = (inner: unknown) => ({
		type: "p",
		children: [{ text: "some words about " }, inner, { text: " and more." }],
	});
	const fill = async (title: string, live: boolean) => {
		await newPage(page, title);
		const blocks = Array.from({ length: 200 }, (_, i) =>
			live
				? line({
						type: "mention",
						neoInline: true,
						neoVoid: true,
						kind: "machine",
						ref: `00000000-0000-4000-8000-${String(i % 20).padStart(12, "0")}`,
						children: [{ text: `box-${i}` }],
					})
				: {
						type: "p",
						children: [{ text: `some words about box-${i} and more.` }],
					},
		);
		const cards = Array.from({ length: 50 }, (_, i) =>
			live
				? {
						type: "thing_card",
						neoVoid: true,
						kind: "stack",
						ref: `gone-${i}`,
						children: [{ text: `stack-${i}` }],
					}
				: { type: "p", children: [{ text: `stack-${i}` }] },
		);
		await paste(page, [...blocks, ...cards]);
		await expect(editor(page)).toContainText("stack-49");
		await expect(saved(page)).toContainText("Synced", {
			timeout: 60_000,
		});
		return page.url();
	};
	const measure = async (url: string) => {
		await gotoApp(page, "/notes");
		const from = Date.now();
		await gotoApp(page, new URL(url).pathname);
		await expect(editor(page)).toContainText("stack-49", { timeout: 60_000 });
		const open = Date.now() - from;
		await editor(page).getByText("some words").first().click();
		await page.keyboard.press("Home");
		// from the key to the frame after it, the median of 30, timed in the page
		const typed: number[] = [];
		for (let i = 0; i < 30; i++) {
			await page.evaluate(() => {
				const timed = window as unknown as { neoKey: Promise<number> };
				timed.neoKey = new Promise((done) => {
					window.addEventListener(
						"keydown",
						() => {
							const start = performance.now();
							requestAnimationFrame(() => {
								const after = new MessageChannel();
								after.port1.onmessage = () => done(performance.now() - start);
								after.port2.postMessage(0);
							});
						},
						{ once: true, capture: true },
					);
				});
			});
			await page.keyboard.type("x");
			typed.push(
				await page.evaluate(
					() => (window as unknown as { neoKey: Promise<number> }).neoKey,
				),
			);
		}
		typed.sort((a, b) => a - b);
		return { open, key: typed[15] ?? 0 };
	};

	const plainUrl = await fill("Plain", false);
	const liveUrl = await fill("Live", true);
	const plain = await measure(plainUrl);
	statusCalls.length = 0;
	const live = await measure(liveUrl);
	console.log("MEASURED", JSON.stringify({ plain, live }));
	// 20 machines and 50 stacks are one request, not one each
	expect(statusCalls.length).toBeGreaterThan(0);
	expect(statusCalls.length).toBeLessThanOrEqual(3);
	// loose, for a shared runner; the numbers above are what counts
	expect(live.open).toBeLessThan(plain.open * 3 + 1500);
	expect(live.key).toBeLessThan(plain.key * 3 + 50);
});
test("on the phone the list and a card fit the screen", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Builds");
	await page.keyboard.type("see @");
	const list = page.locator(".nt-at");
	await expect(
		list.getByRole("group", { name: "Machines" }).getByRole("option").first(),
	).toBeVisible();
	const width = page.viewportSize()?.width ?? 0;
	const box = await list.boundingBox();
	expect(box && box.x >= 0 && box.x + box.width <= width).toBeTruthy();
	await list
		.getByRole("group", { name: "Machines" })
		.getByRole("option")
		.first()
		.click();
	await expect(editor(page).locator(".nt-chip")).toBeVisible();
	await paste(page, [
		{
			type: "thing_card",
			neoVoid: true,
			kind: "machine",
			ref: "gone-1",
			children: [{ text: "a-very-long-stack-name-that-must-not-widen-it" }],
		},
	]);
	await expect(editor(page).locator(".nt-card")).toContainText(
		"No longer there",
	);
	const overflow = await page.evaluate(
		() => document.documentElement.scrollWidth - window.innerWidth,
	);
	expect(overflow).toBeLessThanOrEqual(0);
});

test("a to-do list made from lines with a mention keeps it, and the entry is found and opened", async ({
	page,
	server,
}) => {
	const faults = watch(page, new URL(server.baseURL).origin);
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Chores");
	const url = new URL(page.url()).pathname;
	await page.keyboard.type("[] ");
	const { name, chip } = await mentionMachine(page);
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await page.keyboard.type("The rest can wait.");
	await expect(saved(page)).toContainText("Synced");
	await chip.click();
	await page.getByRole("dialog").getByRole("button", { name: "Open" }).click();
	await expect(page).toHaveURL(/\/machines\//);
	const machine = new URL(page.url()).pathname;
	await gotoApp(page, url);

	await editor(page).getByText("The rest can wait.").click();
	await editor(page).getByText("see").click({ button: "right" });
	await page.getByRole("menuitem", { name: "Turn into to-do list" }).click();
	await expect(
		editor(page).getByRole("checkbox", { name: `Done: see ${name}` }),
	).toBeVisible();

	await gotoApp(page, machine);
	const notes = page.locator(".nt-at-thing");
	await notes.getByRole("button", { name: new RegExp(`see ${name}`) }).click();
	await expect(page).toHaveURL(/\/notes\/[a-z0-9]{12}/);
	// the entry is open beside its list, and its page has the mention
	await expect(
		page.getByRole("button", { name: new RegExp(`^${name}, Machine, `) }),
	).toBeVisible();
	expect(faults).toEqual([]);
});

const codeBlock = (text: string) => ({
	type: "code_block",
	lang: "bash",
	children: [{ type: "code_line", children: [{ text }] }],
});

test("by keyboard alone: mention, open its card, the card block and To terminal", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Keys");
	const url = new URL(page.url()).pathname;
	await page.keyboard.type("see @");
	const machines = page.getByRole("group", { name: "Machines" });
	await expect(machines.getByRole("option").first()).toBeVisible();
	await page.keyboard.type("win11");
	await expect(machines.getByRole("option")).toHaveCount(1);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	const chip = editor(page).locator(".nt-chip");
	await expect(chip).toBeVisible();

	// the cursor steps onto the mention, Enter opens its card, Enter again presses Open
	await page.keyboard.press("ArrowLeft");
	// the editor hears of a moved cursor a moment later
	await page.waitForTimeout(500);
	await page.keyboard.press("Enter");
	const open = page.getByRole("dialog").getByRole("button", { name: "Open" });
	await expect(open).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(editor(page)).toBeFocused();
	// off the mention, where Enter would open its card again
	await page.keyboard.press("ArrowRight");

	await page.keyboard.press("End");
	await page.keyboard.press("Enter");
	// at a person's speed: the list's field keeps every letter
	await page.keyboard.type("/live", { delay: 120 });
	await expect(editor(page).getByRole("combobox")).toHaveValue("live");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await expect(page.locator(".nt-at")).toBeVisible();
	await page.keyboard.type("win11");
	await expect(machines.getByRole("option")).toHaveCount(1);
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	const card = editor(page).getByRole("group", { name: /, Machine$/ });
	await expect(card).toBeVisible();
	await page.waitForTimeout(500);
	await page.keyboard.press("ArrowUp");
	// the editor hears of a moved cursor a moment later
	await page.waitForTimeout(500);
	await page.keyboard.press("Enter");
	await expect(card.getByRole("button", { name: "Card menu" })).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(
		page.getByRole("menuitem", { name: "Choose another thing…" }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page.getByRole("menuitem")).toHaveCount(0);
	await expect(card.getByRole("button", { name: "Card menu" })).toBeFocused();
	await page.keyboard.press("Tab");
	await expect(card.getByRole("button", { name: "Open" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(editor(page)).toBeFocused();

	await page.keyboard.press("ArrowDown");
	await page.keyboard.type("``` ");
	await page.keyboard.type("echo keys");
	await page.keyboard.press("Alt+Enter");
	await expect(page.getByRole("dialog")).toContainText("Put it into which");
	await expect(
		page.getByRole("dialog").getByRole("button").first(),
	).toBeVisible();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Enter");
	await expect(page).not.toHaveURL(url);
	const bar = page.locator(".trm-from-note");
	await expect(bar.getByRole("button", { name: /^Put it/ })).toBeVisible();
	// the keyboard is in the terminal; it is led to the button by its own keys
	await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
	await page.keyboard.press("Control+Shift+Enter");
	await expect(bar.getByRole("button", { name: /^Put it/ })).toBeFocused();
	const rows = page.locator(".xterm-rows > div");
	const typed = rows.filter({ hasText: "echo keys" });
	await page.keyboard.down("Enter");
	await page.keyboard.down("Enter");
	await expect(typed).toHaveCount(0);
	await page.keyboard.up("Enter");
	await expect(typed).toHaveCount(1);
	// a second Enter right away, held: nothing runs, also not by what a held key repeats once it is let into the terminal
	await page.keyboard.down("Enter");
	await page.waitForTimeout(900);
	await page.keyboard.down("Enter");
	await expect(bar.getByRole("button", { name: /^Put it/ })).toBeFocused();
	await page.keyboard.up("Enter");
	const input = page.locator(".xterm-helper-textarea");
	await expect(input).toBeFocused();
	await expect(typed).toHaveCount(1);
	// put once, and not run
	await expect(rows.filter({ hasText: /^keys\s*$/ })).toHaveCount(0);
});

test("view only: everything can be read and opened, nothing changed", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Read me");
	const url = new URL(page.url()).pathname;
	await page.keyboard.type("intro ");
	await mentionMachine(page);
	await page.keyboard.press("Enter");
	await paste(page, [
		{
			type: "thing_card",
			neoVoid: true,
			kind: "server",
			ref: "srv-00000000",
			children: [{ text: "pi-attic" }],
		},
		codeBlock("uptime"),
	]);
	await expect(saved(page)).toContainText("Synced");

	await gotoApp(page, "/settings/access");
	await page.getByLabel("Notes on LAN").selectOption("view");
	await page.getByRole("button", { name: "Save" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	await confirm.getByLabel("Password").fill(PASSWORD);
	await confirm.getByRole("button", { name: "Confirm" }).click();
	await expect(page.getByText("Access by network saved")).toBeVisible();

	await gotoApp(page, url);
	const shown = page.locator(".nt-editor [data-slate-editor]");
	await expect(shown).toHaveAttribute("contenteditable", "false");
	await expect(shown.locator(".nt-card")).toBeVisible();
	await expect(shown.getByRole("button", { name: "Card menu" })).toHaveCount(0);
	await shown.locator(".nt-chip").click();
	await expect(
		page.getByRole("dialog").getByRole("button", { name: "Open" }),
	).toBeVisible();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "To terminal" }).click();
	await expect(page.getByRole("dialog")).toContainText("Put it into which");
});

test("offline: names stay, the card says from when it is, and a page can be mentioned", async ({
	page,
	context,
	server,
}) => {
	let cut = false;
	const open: { close(): Promise<void> }[] = [];
	await page.routeWebSocket(/\/ws\/notes/, (socket) => {
		if (cut) return void socket.close();
		socket.connectToServer();
		open.push(socket);
	});
	await firstRunSetup(page, server);
	await gotoApp(page, "/notes");
	await newPage(page, "Other page");
	await newPage(page, "Away");
	await mentionMachine(page);
	await page.keyboard.press("Enter");
	await page.keyboard.type("/live");
	await page.keyboard.press("ArrowDown");
	await page.keyboard.press("Enter");
	await page
		.getByRole("group", { name: "Machines" })
		.getByRole("option")
		.first()
		.click();
	await expect(editor(page).locator(".nt-card")).toContainText("Memory");
	await expect(saved(page)).toContainText("Synced");

	cut = true;
	await context.setOffline(true);
	await Promise.all(open.splice(0).map((socket) => socket.close()));
	await expect(saved(page)).toContainText("Offline");
	await expect(editor(page).locator(".nt-card")).toContainText("Status as of");
	await expect(editor(page).locator(".nt-chip")).toBeVisible();
	await editor(page).locator('[data-slate-node="element"]').last().click();
	await page.keyboard.type("see @Other");
	await page
		.getByRole("group", { name: "Pages" })
		.getByRole("option", { name: "Other page" })
		.click();
	await expect(
		editor(page).getByRole("button", { name: "Other page, Page" }),
	).toBeVisible();

	await context.setOffline(false);
	cut = false;
	await expect(saved(page)).toContainText("Synced", { timeout: 30_000 });
});
