import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Add tile gallery and the twenty-one extra tiles on the mock host: every tile can be added in its default size, a tile whose feature
// is off gives its reason, Wake on the devices tile asks first, the globe draws, and the added tiles are there after a reload.
// The Assistant is left out of the features on purpose: its card must say why it cannot be added.

// Editing tiles wiggle unless the user asks for less motion, and a moving element is never "stable" for a click.
test.use({
	reducedMotion: "reduce",
	serverEnv: {
		NEO_FEATURES:
			"home,machines,terminal,settings,settings.network,docker,desktop,desktop.services,activity,notes,updates,settings.backups",
		NEO_MOCK_FLOWS: "e2e",
		NEO_NETFLOWS_LEARNING_MS: "10000",
	},
});

const DATA = { timeout: 30_000 };
const GAMING_PC = "00:11:22:33:44:55";

const frameOf = (page: Page) => appFrame(page, "home");
const tile = (page: Page, name: string): Locator =>
	frameOf(page).getByRole("region", { name, exact: true });

/** Opens the Overview, maximised on the desktop so the window is wide enough for 4 columns. */
async function openHome(page: Page, isMobile: boolean) {
	await gotoApp(page, "/home");
	await expect(tile(page, "CPU")).toBeVisible(DATA);
	if (isMobile) return;
	const maximize = page
		.getByRole("region", { name: "Overview", exact: true })
		.and(page.locator("section.wm-win"))
		.getByRole("button", { name: "Maximize" });
	if (await maximize.count()) await maximize.click();
	await expect(frameOf(page).locator(".hm-grid")).toHaveAttribute(
		"data-columns",
		"12",
	);
}

async function startEditing(page: Page) {
	await page.getByRole("button", { name: "Edit", exact: true }).first().click();
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toBeVisible();
}

async function finishEditing(page: Page) {
	await frameOf(page)
		.getByRole("region", { name: "Edit Overview" })
		.getByRole("button", { name: "Done" })
		.click();
	await expect(
		frameOf(page).getByRole("region", { name: "Edit Overview" }),
	).toHaveCount(0);
}

/** The Gaming PC of the mock LAN is added by hand (it sleeps: nothing finds it), and network traffic is turned on. */
async function prepareNetwork(page: Page) {
	await gotoApp(page, "/network/devices");
	const net = appFrame(page, "network");
	await expect(net.getByText("192.168.1.20").first()).toBeVisible(DATA);
	await net.getByRole("button", { name: "Add device" }).first().click();
	const dialog = page.getByRole("dialog", { name: "Add a device" });
	await dialog.getByLabel("Name").fill("Gaming PC");
	await dialog.getByLabel("MAC address").fill(GAMING_PC);
	await dialog.getByRole("button", { name: "Add device" }).click();
	await expect(dialog).toHaveCount(0);

	await page.goto("/network/traffic");
	await page.getByRole("button", { name: "Turn on", exact: true }).click();
	await page
		.getByRole("dialog", { name: "Turn on network flows" })
		.getByRole("button", { name: "Turn on", exact: true })
		.click();
	await expect(
		page.locator("tr.nf-r, .nf-c").filter({ hasText: "api.github.com" }),
	).toBeVisible(DATA);
}

/** The Add tile list: a panel beside a wide grid, which stays open, or a sheet on a phone, which a tap closes. */
async function openPanel(page: Page): Promise<Locator> {
	const panel = page
		.getByRole("complementary", { name: "Add tile" })
		.or(page.getByRole("dialog", { name: "Add tile" }));
	if (!(await panel.isVisible()))
		await frameOf(page).getByRole("button", { name: "Add tile" }).click();
	await expect(panel).toBeVisible();
	return panel;
}

const closePanel = (panel: Locator) =>
	panel.getByRole("button", { name: "Close", exact: true }).click();

/** Every extra tile: kind and title. */
const EXTRA = [
	["top-processes", "Top processes"],
	["top-containers", "Top containers"],
	["hardware", "Hardware"],
	["speed-test", "Speed test"],
	["network-devices", "Network devices"],
	["updates", "Updates and vulnerabilities"],
	["published-apps", "Published apps"],
	["sessions", "Sessions and devices"],
	["tailscale", "Tailscale"],
	["notes", "Notes"],
	["today", "Today"],
	["drop", "Drop"],
	["quick-actions", "Quick actions"],
	["web-apps", "Web apps"],
	["system-info", "System info"],
	["clock", "Clock and uptime"],
	["network-globe", "Network globe"],
	["connections", "Connections"],
	["traffic", "Traffic"],
	["top-talkers", "Top talkers"],
] as const;

/** A tile that asks for a choice when it is added: the sheet that opens, and what to do in it. */
async function answerChoice(page: Page, kind: string) {
	const sheet = page.getByRole("dialog").last();
	if (kind === "quick-actions") {
		await sheet.getByRole("checkbox", { name: "Back up everything" }).check();
		await sheet.getByRole("checkbox", { name: "Check for updates" }).check();
	}
	if (kind === "network-devices")
		await sheet.getByRole("checkbox", { name: "Gaming PC" }).check();
	await sheet.getByRole("button", { name: "Save" }).click();
}

test("Add tile lists every tile; each can be added, a missing feature gives its reason, and the tiles are there after a reload", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(300_000);
	await firstRunSetup(page, server);
	await prepareNetwork(page);
	await openHome(page, isMobile);
	await startEditing(page);

	const panel = await openPanel(page);
	// thirty-two cards: the eleven of the dashboard and the twenty-one extra ones
	await expect(panel.locator("li.hm-card")).toHaveCount(32);
	// the Assistant is off on this host: its card says why and has no way to add it
	const assistant = panel.locator('li[data-kind="assistant"]');
	await expect(
		assistant.getByText("Needs the Assistant, which is off on this host."),
	).toBeVisible();
	await expect(assistant.getByRole("button")).toHaveCount(0);
	await closePanel(panel);

	const added: string[] = [];
	for (const [kind, title] of EXTRA) {
		const list = await openPanel(page);
		const card = list.locator(`li[data-kind="${kind}"]`);
		await card.scrollIntoViewIfNeeded();
		if ((await card.getByRole("button").count()) === 0) {
			// the host cannot show this tile (a feature that is not on): the card says why instead
			await expect(card.locator(".hm-why")).toContainText("Needs");
			continue;
		}
		await card.getByRole("button", { name: `Add ${title}` }).click();
		if (
			["quick-actions", "network-devices", "notes", "web-apps"].includes(kind)
		)
			await answerChoice(page, kind);
		if (isMobile) await expect(list).toHaveCount(0);
		await expect(tile(page, title)).toHaveCount(1);
		added.push(title);
	}
	if (!isMobile) await closePanel(await openPanel(page));
	// everything the features of this host allow was added: all but the Assistant and what hangs off the tunnel
	expect(added.length).toBeGreaterThanOrEqual(17);
	await finishEditing(page);

	// the added tiles survive a reload
	await page.reload();
	await expect(tile(page, "CPU")).toBeVisible(DATA);
	for (const title of added) await expect(tile(page, title)).toHaveCount(1);
});

test("Wake on the devices tile asks first; the globe tile draws the globe", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(240_000);
	await firstRunSetup(page, server);
	await prepareNetwork(page);
	await openHome(page, isMobile);
	await startEditing(page);
	for (const [kind, title] of EXTRA.filter(([k]) =>
		["network-devices", "network-globe"].includes(k),
	)) {
		const list = await openPanel(page);
		const card = list.locator(`li[data-kind="${kind}"]`);
		await card.scrollIntoViewIfNeeded();
		await card.getByRole("button", { name: `Add ${title}` }).click();
		if (kind === "network-devices") await answerChoice(page, kind);
		await expect(tile(page, title)).toHaveCount(1);
	}
	await finishEditing(page);

	// Wake opens the question; the packet goes only after "Wake"
	const devices = tile(page, "Network devices");
	await devices.scrollIntoViewIfNeeded();
	await devices.getByRole("button", { name: "Wake Gaming PC" }).click();
	const ask = page.getByRole("dialog", { name: "Wake Gaming PC?" });
	await expect(ask).toBeVisible();
	await ask.getByRole("button", { name: "Cancel" }).click();
	await expect(ask).toHaveCount(0);
	await expect(devices.getByText(/Wake-up packet sent/)).toHaveCount(0);
	await devices.getByRole("button", { name: "Wake Gaming PC" }).click();
	await page
		.getByRole("dialog", { name: "Wake Gaming PC?" })
		.getByRole("button", { name: "Wake", exact: true })
		.click();
	await expect(devices.getByText(/Wake-up packet sent/)).toBeVisible(DATA);

	// the globe: a canvas with its description of the destinations
	const globe = tile(page, "Network globe");
	await globe.scrollIntoViewIfNeeded();
	await expect(globe.locator('canvas[aria-label^="Globe of"]')).toBeVisible(
		DATA,
	);
});

/** Stores a phone layout, as the grid's own save does. */
async function storePhoneLayout(
	page: Page,
	placements: { kind: string; x: number; y: number; size: string }[],
) {
	const status = await page.evaluate(
		async (list) => {
			const me = await (await fetch("/trpc/auth.me")).json();
			const answer = await fetch("/trpc/home.layout.set", {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-neo-csrf": me.result.data.csrfToken,
				},
				body: JSON.stringify({
					version: 2,
					widthClass: "phone",
					placements: list,
				}),
			});
			return answer.status;
		},
		placements.map((p, at) => ({
			...p,
			id: `${p.kind}-${at}`,
			...(p.kind === "quick-actions"
				? {
						config: {
							actions: [{ type: "backup-all" }, { type: "check-updates" }],
						},
					}
				: {}),
		})),
	);
	expect(status).toBe(200);
}

/** The words of a tile that lie over other words, and what reaches past its right edge. */
const collisions = (locator: Locator) =>
	locator.evaluate((root) => {
		const edge = root.getBoundingClientRect().right;
		const out: string[] = [];
		for (const button of root.querySelectorAll(".hm-body button"))
			if (button.getBoundingClientRect().right > edge)
				out.push(`outside: ${button.textContent}`);
		const boxes: { text: string; box: DOMRect }[] = [];
		const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
		for (let node = walk.nextNode(); node; node = walk.nextNode()) {
			const text = node.textContent?.trim();
			const parent = node.parentElement;
			if (!text || !parent || parent.closest(".sr-only")) continue;
			if (!parent.checkVisibility({ visibilityProperty: true })) continue;
			const range = document.createRange();
			range.selectNodeContents(node);
			for (const rect of range.getClientRects()) {
				let { left, right, top, bottom } = rect;
				// what an ancestor cuts off is not drawn
				for (
					let el: Element | null = parent;
					el && el !== root;
					el = el.parentElement
				) {
					if (getComputedStyle(el).overflow === "visible") continue;
					const clip = el.getBoundingClientRect();
					left = Math.max(left, clip.left);
					right = Math.min(right, clip.right);
					top = Math.max(top, clip.top);
					bottom = Math.min(bottom, clip.bottom);
				}
				if (right - left > 1 && bottom - top > 1)
					boxes.push({
						text,
						box: new DOMRect(left, top, right - left, bottom - top),
					});
			}
		}
		for (const [at, a] of boxes.entries())
			for (const b of boxes.slice(at + 1)) {
				// an ellipsis gives one text two boxes of its own
				if (a.text === b.text) continue;
				const wide =
					Math.min(a.box.right, b.box.right) - Math.max(a.box.left, b.box.left);
				const high =
					Math.min(a.box.bottom, b.box.bottom) - Math.max(a.box.top, b.box.top);
				if (wide > 1.5 && high > 3) out.push(`${a.text} / ${b.text}`);
			}
		return out;
	});

test("phone: nothing lies over anything on a tile half the width", async ({
	page,
	server,
	isMobile,
}, info) => {
	test.skip(!isMobile, "phone project");
	test.setTimeout(240_000);
	await firstRunSetup(page, server);
	await prepareNetwork(page);
	await storePhoneLayout(page, [
		{ kind: "reachability", x: 0, y: 0, size: "1x1" },
		{ kind: "stacks", x: 1, y: 0, size: "1x1" },
		{ kind: "sessions", x: 0, y: 1, size: "1x2" },
		{ kind: "connections", x: 1, y: 1, size: "1x2" },
		{ kind: "quick-actions", x: 0, y: 3, size: "1x2" },
		{ kind: "reachability", x: 1, y: 3, size: "1x2" },
	]);
	await gotoApp(page, "/home");
	const tiles = frameOf(page).locator(".hm-grid .hm-tile");
	await expect(tiles).toHaveCount(6);
	// what each tile shows once its data is there
	const ready = [
		"Tailscale",
		"tracker",
		"signed in now",
		"in the last minute",
		"Check for updates",
		"Tailscale",
	];
	for (const [at, tileNow] of (await tiles.all()).entries()) {
		await tileNow.scrollIntoViewIfNeeded();
		await expect(tileNow.getByText(ready[at] ?? "").first()).toBeAttached(DATA);
		await expect.poll(() => collisions(tileNow)).toEqual([]);
		await tileNow.screenshot({ path: info.outputPath(`half-${at}.png`) });
	}
	// the address makes room (out of sight, not gone); it can still be copied
	const reach = tiles.first();
	// out of sight is a box of a pixel (a badge keeps its border)
	const outOfSight = (part: Locator) =>
		expect
			.poll(() => part.evaluate((el) => el.getBoundingClientRect().width))
			.toBeLessThanOrEqual(2);
	await outOfSight(reach.getByText("100.64.0.7"));
	await expect(
		reach.getByRole("button", { name: "Copy Tailscale address" }),
	).toBeVisible();
	await outOfSight(reach.getByText("All reachable"));
	await outOfSight(tiles.nth(1).locator(".hm-th .badge"));
	const device = tiles.nth(2).locator(".hm-rn").first();
	await expect
		.poll(() => device.evaluate((el) => el.clientWidth))
		.toBeGreaterThan(90);
});
