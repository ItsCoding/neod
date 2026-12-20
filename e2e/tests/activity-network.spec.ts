import type { Locator, Page } from "@playwright/test";
import { isPhone } from "../fixtures/assistant.ts";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Traffic page of the Network app (it was Activity's Network tab) on the mock host, with the scripted flows of `NEO_MOCK_FLOWS=e2e` (several owners, an
// inbound LAN flow, a tunnel hop, a lossy window, a destination that only shows up after 16 seconds) and the small test GeoIP
// database of the fixture. The learning period is 10 seconds instead of a day, so "new" and "Tell me" can be seen.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,docker,desktop,activity",
		NEO_MOCK_FLOWS: "e2e",
		NEO_NETFLOWS_LEARNING_MS: "10000",
	},
});

const DATA = { timeout: 30_000 };

/** A destination, as a table row (desktop) or a card (phone). */
const dest = (page: Page, text: string | RegExp): Locator =>
	page.locator("tr.nf-r, .nf-c").filter({ hasText: text });

// The first page load of the Network window also reads the sidebar's `lan.topology`, which travels in the same batched request as the page's own
// `netflows.status`; with four workers on one machine that takes seconds, so the page-load waits use the DATA timeout.
async function openNetwork(page: Page) {
	await page.goto("/network/traffic");
	await expect(
		page.getByRole("heading", { name: "Network flows are off" }),
	).toBeVisible(DATA);
}

/** "Turn on" and the dialog's own "Turn on". There is no password step inside a session. */
async function turnOn(page: Page) {
	await page.getByRole("button", { name: "Turn on", exact: true }).click();
	await page
		.getByRole("dialog", { name: "Turn on network flows" })
		.getByRole("button", { name: "Turn on", exact: true })
		.click();
}

async function turnedOn(page: Page, server: MockServer) {
	await firstRunSetup(page, server);
	await openNetwork(page);
	await turnOn(page);
	await expect(dest(page, "api.github.com")).toBeVisible(DATA);
}

test("the old Activity address /activity/network lands on Traffic in the Network app", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/network");
	await expect(appFrame(page, "network")).toBeVisible(DATA);
	await expect(
		page.getByRole("heading", { name: "Network flows are off" }),
	).toBeVisible(DATA);
});

test("off, then on: learning first, then who talks to whom and a lossy window", async ({
	page,
	server,
}) => {
	test.setTimeout(90_000);
	await firstRunSetup(page, server);
	await openNetwork(page);
	await turnOn(page);
	// inside a session nothing asks for the password again
	await expect(
		page.getByRole("dialog", { name: "Confirm it's you" }),
	).toHaveCount(0);
	await expect(
		page.getByText("neod is learning what is normal."),
	).toBeVisible();
	await expect(page.getByText("Network flows are off")).toHaveCount(0);

	// the destinations of the scripted flows, with names and owners
	await expect(dest(page, "api.github.com")).toBeVisible(DATA);
	await expect(dest(page, "api.github.com")).toContainText("vaultwarden");
	await expect(dest(page, "metadata.example.nl")).toContainText("jellyfin");
	await expect(dest(page, "deb.example.de")).toContainText("dev-debian-01");
	// the KPI tiles count what was received
	const totals = page.getByRole("group", { name: "Totals" });
	await expect(totals.getByText("Received ↓")).toBeVisible();
	// the warning about lost events comes up as a banner
	await expect(page.getByText(/lossy: the kernel dropped/)).toBeVisible(DATA);
	// the DB-IP credit is on the globe
	await expect(page.getByRole("link", { name: /DB-IP/ })).toBeVisible();
});

test("filter by owner and direction, sort by bytes, open a row", async ({
	page,
	server,
}) => {
	test.setTimeout(90_000);
	await turnedOn(page, server);
	await expect(dest(page, "metadata.example.nl")).toBeVisible();

	if (isPhone(page)) {
		await page.getByRole("button", { name: /^Filters/ }).click();
		const sheet = page.getByRole("dialog", { name: "Filters" });
		await sheet.getByRole("checkbox", { name: "jellyfin" }).check();
		await sheet.getByRole("button", { name: "↓ In" }).click();
		await sheet.getByRole("button", { name: /^Show \d+ flows$/ }).click();
	} else {
		await page.getByRole("button", { name: "All owners" }).click();
		await page
			.getByRole("dialog", { name: "Choose owners" })
			.getByRole("checkbox", { name: "jellyfin" })
			.check();
		await page.keyboard.press("Escape");
		await page
			.getByRole("group", { name: "Direction" })
			.getByRole("button", { name: "↓ In" })
			.click();
	}
	await expect(page).toHaveURL(/owners=/);
	await expect(page).toHaveURL(/dir=in/);
	// jellyfin's inbound flow from the LAN device stays; its outbound one and every other owner are gone
	await expect(dest(page, "192.168.1.60")).toBeVisible();
	await expect(dest(page, "metadata.example.nl")).toHaveCount(0);
	await expect(dest(page, "api.github.com")).toHaveCount(0);

	// clear the filters: everything is back
	await page.getByRole("button", { name: "Clear filters" }).first().click();
	await expect(dest(page, "api.github.com")).toBeVisible();

	if (!isPhone(page)) {
		// sort by what was sent: jellyfin sends the most (the LAN device streams from it)
		await page.getByRole("button", { name: "↑ Sent" }).click();
		await expect(
			page.getByRole("columnheader", { name: "↑ Sent" }),
		).toHaveAttribute("aria-sort", "descending");
		await expect(page.locator("tr.nf-r").first()).toContainText("192.168.1.60");
		await page.getByRole("button", { name: "↑ Sent" }).click();
		await expect(
			page.getByRole("columnheader", { name: "↑ Sent" }),
		).toHaveAttribute("aria-sort", "ascending");
	}

	// a row opens: the address, the port and the owner's page
	await dest(page, "api.github.com").getByRole("button").first().click();
	const open = page.locator(".nf-x-in");
	await expect(open.getByText("140.82.121.4")).toBeVisible();
	await expect(open.getByText("443/tcp")).toBeVisible();
	await expect(open.getByText("United States")).toBeVisible();
	await expect(open.getByRole("link", { name: /vaultwarden/ })).toBeVisible();
	await expect(
		open.getByRole("img", { name: "Traffic over time" }),
	).toBeVisible(DATA);
});

test("a destination first seen after learning is new; Tell me puts it on Home", async ({
	page,
	server,
}) => {
	test.setTimeout(120_000);
	await turnedOn(page, server);
	// the late destination of vaultwarden shows up about 20 seconds after turning on, when the 10 seconds of learning are over
	const panel = page.getByRole("complementary", { name: "New destinations" });
	await expect(panel.getByText("telemetry.example.io")).toBeVisible({
		timeout: 60_000,
	});
	await expect(panel).toContainText("vaultwarden");
	await expect(dest(page, "telemetry.example.io")).toContainText("New");
	// the ones from the learning period are not new
	await expect(panel.getByText("api.github.com")).toHaveCount(0);
	await expect(page.getByText("neod is learning what is normal.")).toHaveCount(
		0,
	);

	const tell = panel.getByRole("switch", {
		name: "Tell me about new destinations for vaultwarden",
	});
	await tell.click({ force: true });
	await expect(tell).toBeChecked();

	await page.goto("/home");
	const card = page.getByRole("region", { name: "Needs attention" });
	await expect(
		card.getByText("vaultwarden contacted 1 new destination"),
	).toBeVisible();
	await expect(card.getByText("telemetry.example.io")).toBeVisible();
	await card
		.getByRole("listitem")
		.filter({ hasText: "vaultwarden contacted" })
		.getByRole("link", { name: /Open/ })
		.click();
	await expect(page).toHaveURL(/\/network\/traffic$/);
});

test("the traffic map filters by owner; a destination on the globe says its name", async ({
	page,
	server,
}) => {
	test.setTimeout(90_000);
	// a still globe: the markers stay where they are while the pointer looks for one
	await page.emulateMedia({ reducedMotion: "reduce" });
	await turnedOn(page, server);
	await expect(dest(page, "metadata.example.nl")).toBeVisible();

	if (!isPhone(page)) {
		const globe = page.getByRole("img", { name: /^Globe of/ });
		await expect(globe).toBeVisible();
		// the globe sits below the window's fold: bring it into view so the scan runs over what the pointer can reach
		await globe.scrollIntoViewIfNeeded();
		const box = await globe.boundingBox();
		if (!box) throw new Error("the globe has no box");
		const names =
			/api\.github\.com|cdn\.example\.net|metadata\.example\.nl|updates\.example\.co\.uk|deb\.example\.de|telemetry\.example\.io/;
		const tip = page.locator(".nf-globe .nf-tip");
		let said = "";
		scan: for (
			let y = box.y + box.height * 0.2;
			y < box.y + box.height * 0.85;
			y += 10
		)
			for (
				let x = box.x + box.width * 0.2;
				x < box.x + box.width * 0.8;
				x += 10
			) {
				await page.mouse.move(x, y);
				if ((await tip.count()) > 0) {
					said = (await tip.innerText()) ?? "";
					if (names.test(said)) break scan;
				}
			}
		expect(said).toMatch(names);
		await page.mouse.move(0, 0);
	}

	// a click on an owner of the map keeps that owner's rows
	const node = isPhone(page)
		? page.locator(".nf-dv-r", { hasText: "jellyfin" })
		: page.getByRole("button", { name: /^jellyfin, .* filter by this owner$/ });
	await node.scrollIntoViewIfNeeded();
	await node.click();
	await expect(page).toHaveURL(/owners=/);
	await expect(dest(page, "metadata.example.nl")).toBeVisible();
	await expect(dest(page, "api.github.com")).toHaveCount(0);
});

test("in the native shell the Traffic section of the Network sidebar (the phone's pill) opens the flows, which turn on and list the destinations", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(90_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/network");
	const frame = appFrame(page, "network");
	await frame
		.getByRole("navigation", { name: "Network sections" })
		.getByRole("link", { name: "Traffic", exact: true })
		.click();
	await expect(
		frame.getByRole("heading", { name: "Network flows are off" }),
	).toBeVisible(DATA);
	await frame.getByRole("button", { name: "Turn on", exact: true }).click();
	await page
		.getByRole("dialog", { name: "Turn on network flows" })
		.getByRole("button", { name: "Turn on", exact: true })
		.click();
	// the table of the desktop, the cards of a phone
	await expect(
		frame.locator("tr.nf-r, .nf-c").filter({ hasText: "api.github.com" }),
	).toBeVisible(DATA);
	await expect(frame.getByRole("group", { name: "Totals" })).toBeVisible();
	// the map and the table of a wide window, the compact filter row of a phone
	if (isMobile) {
		await expect(frame.getByRole("button", { name: /Filters/ })).toBeVisible();
	} else {
		await expect(frame.getByLabel("Search flows")).toBeVisible();
	}
});

test("every section of the Network sidebar (and phone pill) has an icon, and the segments keep a header while they load", async ({
	page,
	server,
	isMobile,
}) => {
	test.setTimeout(90_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/network");
	const frame = appFrame(page, "network");
	const sections = frame.getByRole("navigation", { name: "Network sections" });
	await expect(
		sections.getByRole("link", { name: "Traffic", exact: true }),
	).toBeVisible(DATA);
	// phone pills and sidebar rows draw the same icon in front of the label
	for (const label of [
		"Overview",
		"Devices",
		"Traffic",
		"Connectivity",
		"Speed",
		"Automation",
	]) {
		await expect(
			sections.getByRole("link", { name: label }).locator("svg").first(),
		).toBeVisible();
	}
	if (!isMobile) {
		// the segments of the network are listed under their own header, each with an icon
		await expect(sections.getByRole("group", { name: "Segments" })).toBeVisible(
			DATA,
		);
	}
});
