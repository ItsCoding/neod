import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Processes part of Activity on the mock host's scripted scene: it repeats every 90 s and starts with 30 s in which
// immich reads a photo from the NAS. What is only there then is waited for, for longer than one round.

const FEATURES = "home,terminal,settings,docker,desktop,activity";
test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

const ROUND = { timeout: 100_000 };
const RATES = { timeout: 25_000 };

/** A rate as the list writes it, as a number; "–" is nothing. */
const bytes = (text: string): number => {
	const [value = "", unit = ""] = text.split(" ");
	const factor = unit.startsWith("MB") ? 1e6 : unit.startsWith("kB") ? 1e3 : 1;
	return value === "–" ? 0 : Number(value) * factor;
};

const open = async (page: Page): Promise<Locator> => {
	// The mock host starts with the immich stack stopped, while its scene has immich's processes: start it, so that they
	// are containers Docker can name.
	const started = await page.evaluate(async () => {
		const me = await (await fetch("/trpc/auth.me")).json();
		const answer = await fetch("/trpc/stacks.action", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-neo-csrf": me.result.data.csrfToken,
			},
			body: JSON.stringify({
				name: "immich",
				action: "start",
				opId: crypto.randomUUID(),
			}),
		});
		return answer.status;
	});
	expect(started).toBe(200);
	await gotoApp(page, "/activity/processes");
	return appFrame(page, "activity").getByRole("region", { name: "Processes" });
};

test("the list is searched, ordered, filtered and grouped, and says what immich has open", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name !== "desktop", "the table is the desktop's");
	test.setTimeout(240_000);
	await firstRunSetup(page, server);
	const part = await open(page);
	const table = part.getByRole("table", { name: "Processes" });
	const row = (name: string) =>
		table.getByRole("row").filter({
			has: page.locator("b", { hasText: new RegExp(`^[▸▾]?${name}$`) }),
		});
	await expect(row("tailscaled")).toBeVisible(RATES);
	await expect(part.getByText("Live, every 3 s")).toBeVisible();

	const search = part.getByRole("searchbox", { name: "Search processes" });
	await search.fill("tailscale");
	await expect(table.locator("tbody tr")).toHaveCount(1);
	await search.fill("plex");
	await expect(part.getByText("No process matches")).toBeVisible();
	await part.getByRole("button", { name: "Clear search" }).click();
	await expect(row("tailscaled")).toBeVisible();

	// ordered by Write once the second look gave rates
	await expect(row("qemu-system-x86")).toContainText("430 kB/s", RATES);
	await part.getByRole("combobox", { name: "Order by" }).selectOption("write");
	await expect(
		table.getByRole("columnheader", { name: /^Write/ }),
	).toHaveAttribute("aria-sort", "descending");
	await expect(async () => {
		const written = (
			await table.locator("tbody tr td:nth-child(6)").allTextContents()
		).map(bytes);
		expect(written[0]).toBeGreaterThan(0);
		expect(written).toEqual([...written].sort((a, b) => b - a));
	}).toPass(RATES);

	await part.getByRole("button", { name: "Using the NAS" }).click();
	await expect(row("jellyfin")).toContainText("media · 1 folder", ROUND);
	await expect(row("tailscaled")).toHaveCount(0);
	await part.getByRole("button", { name: "All", exact: true }).click();

	await part
		.getByRole("switch", { name: "Group by app" })
		.check({ force: true });
	await expect(row("immich")).toContainText("processes");
	await row("immich").getByRole("button", { expanded: false }).click();
	await expect(part.getByText("Live, order held")).toBeVisible();
	await expect(row("immich-server")).toContainText("photos", ROUND);

	await row("immich-server").click();
	const panel = page.getByRole("dialog", { name: /^immich-server \(process / });
	await expect(panel).toContainText("App: immich › immich-server");
	await expect(panel).toContainText("photos › /2024/IMG_0412.HEIC", ROUND);
	await expect(panel.getByText("In use").first()).toBeVisible(ROUND);
	await expect(panel).toContainText(
		"File names are shown only here and in the history of the last 7 days.",
	);
	await panel.getByRole("button", { name: "Close" }).click();
	await expect(panel).toHaveCount(0);
});

test("the NAS line names immich and opens the NAS part, which says what nobody did on media", async ({
	page,
	server,
}, info) => {
	test.setTimeout(360_000);
	await firstRunSetup(page, server);
	const part = await open(page);
	const line = part.getByRole("button", { name: /, open NAS$/ });
	await expect(line).toHaveAccessibleName(
		/^NAS: photos reads .+, likely immich-server(,| ·)/,
		ROUND,
	);
	// its place is as high with a sentence as without one
	const height = (await line.boundingBox())?.height ?? 0;
	if (info.project.name === "phone") expect(height).toBeGreaterThanOrEqual(44);
	else expect(height).toBeLessThan(40);

	await line.click();
	await expect(
		part.getByRole("heading", {
			name: /^This server is using the NAS now: photos reads .+, likely immich-server\.$/,
		}),
	).toBeVisible(ROUND);
	const card = (name: string) => part.getByRole("region", { name });
	await expect(card("photos")).toContainText("immich › immich-server", ROUND);
	await expect(card("photos")).toContainText("/2024/IMG_0412.HEIC");

	// later in the round media is only listed and checked, while jellyfin holds a folder of it
	await expect(card("media")).toContainText(
		"None of the programs with a file open on media read or wrote just now.",
		ROUND,
	);
	await card("media").getByRole("button", { name: "jellyfin" }).click();
	const panel = page.getByRole("dialog", { name: /^jellyfin \(process / });
	await expect(panel).toContainText("media › ");
	await panel.getByRole("button", { name: "Close" }).click();
	await expect(panel).toHaveCount(0);

	// and nothing is wider than the screen
	expect(
		await page.evaluate(
			() =>
				document.documentElement.scrollWidth -
				document.documentElement.clientWidth,
		),
	).toBeLessThanOrEqual(0);
});

test("after the details close the keyboard focus is back on its row, and the order still holds", async ({
	page,
	server,
}, info) => {
	test.setTimeout(120_000);
	await firstRunSetup(page, server);
	const part = await open(page);
	const named = page.locator("b", { hasText: /^tailscaled$/ });
	const button =
		info.project.name === "desktop"
			? part.locator("tbody tr").filter({ has: named }).getByRole("button")
			: part.locator("button.prc-card").filter({ has: named });
	await expect(button).toBeVisible(RATES);
	// reached with the keyboard: a focus ring, which is what holds the order
	await button.focus();
	await page.keyboard.press("Shift+Tab");
	await page.keyboard.press("Tab");
	await expect(button).toBeFocused();
	await expect(part.getByText("Live, order held")).toBeVisible();
	const order = () =>
		part
			.locator("[data-row]")
			.evaluateAll((rows) => rows.map((r) => r.getAttribute("data-row")));
	const before = await order();

	await page.keyboard.press("Enter");
	const panel = page.getByRole("dialog", { name: /^tailscaled \(process / });
	await expect(panel).toBeVisible();
	// two more looks behind the open details
	await page.waitForTimeout(7_000);
	await page.keyboard.press("Escape");
	await expect(panel).toHaveCount(0);
	await expect(button).toBeFocused();
	await expect(part.getByText("Live, order held")).toBeVisible();
	// and one more look with the focus on the row
	await page.waitForTimeout(4_000);
	await expect(button).toBeFocused();
	expect((await order()).slice(0, before.length)).toEqual(before);
});

/**
 * A time zone for the host in which it is about two in the afternoon now: the night of the seeded history, from three
 * o'clock, then lies well inside the last 24 hours whenever the test runs.
 */
const afternoonZone = (): string => {
	let east = (14 - new Date().getUTCHours() + 24) % 24;
	if (east > 12) east -= 24;
	// the signs of these names run the other way round
	return east < 0 ? `Etc/GMT+${-east}` : `Etc/GMT-${east}`;
};

test.describe("the history", () => {
	// times are the host's, written as the browser's language writes them: here by the 24 hour clock
	test.use({
		locale: "en-GB",
		serverEnv: { NEO_FEATURES: FEATURES, TZ: afternoonZone() },
	});

	test("says for last night who wrote to backups, and that media was only listed", async ({
		page,
		server,
	}, info) => {
		test.setTimeout(120_000);
		await firstRunSetup(page, server);
		await gotoApp(page, "/activity/processes");
		const part = appFrame(page, "activity").getByRole("region", {
			name: "Processes",
		});
		await part
			.getByRole("group", { name: "Part" })
			.getByRole("button", { name: "History" })
			.click();
		await expect(
			part.getByRole("button", { name: "Last 24 hours" }),
		).toHaveAttribute("aria-pressed", "true");
		// the mock history has 40 minutes of this morning missing: the day is not spoken of as a whole
		await expect(
			part.getByText(
				/^In what was recorded from .+, this server read .+ from and wrote .+ to the NAS\./,
			),
		).toBeVisible();

		const chart = part.getByRole("group", {
			name: /^NAS traffic of this server over time/,
		});
		await chart.scrollIntoViewIfNeeded();
		const box = await chart.boundingBox();
		if (!box) throw new Error("no chart");
		// where 03:00 is, read from the labels under the chart
		const label = async (text: string) =>
			Number(
				await chart
					.locator("text", { hasText: text })
					.first()
					.getAttribute("x"),
			);
		const midnight = await label("00:00");
		const eight = await label("08:00");
		const x = (hours: number) =>
			box.x + midnight + ((eight - midnight) * hours) / 8;
		const y = box.y + box.height / 2;
		if (info.project.name === "phone") {
			// bars of half an hour: one tap on the bar of 03:00
			await page.touchscreen.tap(x(3.25), y);
		} else {
			await page.mouse.move(x(3) + 0.5, y);
			await page.mouse.down();
			await page.mouse.move(x(3.25), y);
			await page.mouse.move(x(3.5) - 0.5, y);
			await page.mouse.up();
		}
		await expect(part.getByText("Chosen: 03:00 to 03:30")).toBeVisible();
		await expect(
			part.getByText(
				/^From 03:00 to 03:30 this server read .+ from and wrote .+ to the NAS\./,
			),
		).toBeVisible();
		const why = part.locator(".prc-why");
		await expect(why.filter({ hasText: "on backups" })).toHaveText(
			"Likely causerestic (Host) on backups, with its files open in 24 minutes.",
		);
		await expect(why.filter({ hasText: "on media" })).toHaveText(
			"Has files openNo data on media, but 30,400 requests for folder lists and file details. jellyfin had files open there.",
		);
		await part.getByRole("button", { name: /restic/ }).click();
		await expect(part.locator(".prc-udetail")).toContainText(
			"backups › /neo-host/data/3f/3f9a1c07e4b2",
		);
		await expect(part.locator(".prc-udetail")).toContainText(
			"Active in 24 minutes",
		);

		// a badge that also says for how long is long: none of them is cut off by its column
		await part.getByRole("button", { name: "Show the whole range" }).click();
		await expect(part.getByText(/Possible cause for \d+ minutes/)).toBeVisible();
		expect(
			await part
				.locator(".prc-use .badge")
				.evaluateAll((badges) =>
					badges
						.filter((badge) => {
							const cell = badge.closest("td, li") as HTMLElement;
							return (
								badge.getBoundingClientRect().right >
								cell.getBoundingClientRect().right
							);
						})
						.map((badge) => badge.textContent),
				),
		).toEqual([]);

		// and nothing is wider than the screen
		expect(
			await page.evaluate(
				() =>
					document.documentElement.scrollWidth -
					document.documentElement.clientWidth,
			),
		).toBeLessThanOrEqual(0);
	});
});

test("on the phone the list is cards, and the details say why a database has no network numbers", async ({
	page,
	server,
}, info) => {
	test.skip(info.project.name !== "phone", "the cards are the phone's");
	test.setTimeout(240_000);
	await firstRunSetup(page, server);
	const part = await open(page);
	const card = (name: string) =>
		part.locator(".prc-card").filter({
			has: page.locator("b", { hasText: new RegExp(`^[▸▾]?${name}$`) }),
		});
	await expect(card("tailscaled")).toBeVisible(RATES);
	await expect(part.getByRole("table")).toHaveCount(0);

	const search = part.getByRole("searchbox", { name: "Search processes" });
	await search.fill("tailscale");
	await expect(part.locator(".prc-card")).toHaveCount(1);
	await search.fill("");

	await expect(card("qemu-system-x86")).toContainText("Write 430 kB/s", RATES);
	await part.getByRole("combobox", { name: "Order by" }).selectOption("write");
	await expect(async () => {
		const written = (await part.locator(".prc-rw").allTextContents()).map(
			(text) => bytes(text.split("Write ")[1] ?? ""),
		);
		expect(written[0]).toBeGreaterThan(0);
		expect(written).toEqual([...written].sort((a, b) => b - a));
	}).toPass(RATES);

	await part.getByRole("button", { name: "Using the NAS" }).click();
	await expect(card("immich-server")).toContainText("photos", ROUND);
	await expect(card("tailscaled")).toHaveCount(0);
	await part.getByRole("button", { name: "All", exact: true }).click();

	await part
		.getByRole("switch", { name: "Group by app" })
		.check({ force: true });
	await card("immich").first().click();
	await expect(card("immich-server")).toBeVisible();
	await part
		.getByRole("switch", { name: "Group by app" })
		.uncheck({ force: true });

	await card("postgres").first().click();
	await expect(
		page.getByRole("dialog", { name: /^postgres \(process / }),
	).toContainText(
		"This process shares its network with 2 others in immich › database. Turn on Group by app to see it.",
	);
});
