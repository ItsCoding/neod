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
		"4",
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

async function openGallery(page: Page): Promise<Locator> {
	await frameOf(page).getByRole("button", { name: "Add tile" }).click();
	const dialog = page.getByRole("dialog", { name: "Add tile" });
	await expect(dialog).toBeVisible();
	return dialog;
}

/** Every tile of the gallery with its default size chip: kind, title and the name of the chip that is the default. */
const GALLERY = [
	["top-processes", "Top processes", "Tall (1 × 2)"],
	["top-containers", "Top containers", "Tall (1 × 2)"],
	["hardware", "Hardware", "Small (1 × 1)"],
	["speed-test", "Speed test", "Small (1 × 1)"],
	["network-devices", "Network devices", "Tall (1 × 2)"],
	["updates", "Updates and vulnerabilities", "Small (1 × 1)"],
	["published-apps", "Published apps", "Tall (1 × 2)"],
	["sessions", "Sessions and devices", "Tall (1 × 2)"],
	["tailscale", "Tailscale", "Small (1 × 1)"],
	["notes", "Notes", "Large (2 × 2)"],
	["today", "Today", "Large (2 × 2)"],
	["drop", "Drop", "Small (1 × 1)"],
	["quick-actions", "Quick actions", "Wide (2 × 1)"],
	["web-apps", "Web apps", "Wide (2 × 1)"],
	["system-info", "System info", "Small (1 × 1)"],
	["clock", "Clock and uptime", "Small (1 × 1)"],
	["network-globe", "Network globe", "Large (2 × 2)"],
	["connections", "Connections", "Wide (2 × 1)"],
	["traffic", "Traffic", "Wide (2 × 1)"],
	["top-talkers", "Top talkers", "Tall (1 × 2)"],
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

test("the gallery lists every tile; each can be added in its default size, a missing feature gives its reason, and the tiles are there after a reload", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(300_000);
	await firstRunSetup(page, server);
	await prepareNetwork(page);
	await openHome(page, isMobile);
	await startEditing(page);

	const dialog = await openGallery(page);
	// thirty-one cards: the ten of the dashboard and the twenty-one of the gallery
	await expect(dialog.locator("li.hm-gc")).toHaveCount(31);
	// the Assistant is off on this host: its card says why and has no way to add it
	const assistant = dialog.locator('li[data-kind="assistant"]');
	await expect(
		assistant.getByText("Needs the Assistant, which is off on this host."),
	).toBeVisible();
	await expect(assistant.getByRole("button")).toHaveCount(0);
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();

	const added: string[] = [];
	for (const [kind, title, size] of GALLERY) {
		const gallery = await openGallery(page);
		const card = gallery.locator(`li[data-kind="${kind}"]`);
		await card.scrollIntoViewIfNeeded();
		if ((await card.getByRole("button").count()) === 0) {
			// the host cannot show this tile (a feature that is not on): the card says why instead
			await expect(card.locator(".hm-why")).toContainText("Needs");
			await gallery
				.getByRole("button", { name: "Close", exact: true })
				.last()
				.click();
			continue;
		}
		await card.getByRole("button", { name: `Add ${title}, ${size}` }).click();
		if (
			["quick-actions", "network-devices", "notes", "web-apps"].includes(kind)
		)
			await answerChoice(page, kind);
		await expect(gallery).toHaveCount(0);
		await expect(tile(page, title)).toHaveCount(1);
		added.push(title);
	}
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
	for (const [kind, title, size] of GALLERY.filter(([k]) =>
		["network-devices", "network-globe"].includes(k),
	)) {
		const gallery = await openGallery(page);
		const card = gallery.locator(`li[data-kind="${kind}"]`);
		await card.scrollIntoViewIfNeeded();
		await card.getByRole("button", { name: `Add ${title}, ${size}` }).click();
		if (kind === "network-devices") await answerChoice(page, kind);
		await expect(gallery).toHaveCount(0);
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
