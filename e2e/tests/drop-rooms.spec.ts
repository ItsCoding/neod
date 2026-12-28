import { readFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import type { Browser, Locator, Page, TestInfo } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// neo Drop's rooms (milestone D3): the owner makes a room, two guests join on the public service, everyone sees everything,
// the owner keeps a guest's item and closes the room; and, in a room that allows it, a file goes straight from one guest's
// browser to the other's. The public service runs beside the server (`E2E_DROP_PUBLIC=1`, a WebSocket that accepts the
// loopback http page, see `NEO_DROP_ORIGIN_HTTP`).
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop",
		E2E_DROP_PUBLIC: "1",
	},
	// WebRTC between two contexts of one Chromium on loopback (the direct mode test): host candidates only (the STUN server is
	// not reachable from a test run, and is not needed), with the browser hiding local addresses behind mDNS names turned off.
	launchOptions: { args: ["--disable-features=WebRtcHideLocalIpsWithMdns"] },
});

const NEUTRAL = "This link cannot be opened.";

function publish(server: MockServer) {
	const settings = {
		target: { kind: "local" },
		quotaBytes: 50 * 2 ** 30,
		defaultCapBytes: 2_000_000_000,
		defaultExpiryDays: 7,
		publicHostname: server.dropPublic?.hostname,
	};
	const db = new DatabaseSync(server.dbPath);
	try {
		db.prepare(
			"INSERT INTO setting (key, value, updated_at) VALUES ('drop.settings', ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
		).run(JSON.stringify(settings), Date.now());
	} finally {
		db.close();
	}
}

async function waitForPublic(server: MockServer) {
	await expect
		.poll(
			async () =>
				(
					await fetch(
						`http://127.0.0.1:${server.dropPublic?.port}/assets/drop-public.css`,
					).catch(() => null)
				)?.status,
			{ timeout: 20_000 },
		)
		.toBe(200);
}

/** The address of a room on the public service of this test (the panel shows `https://<hostname>/r/<token>`). */
function roomUrl(server: MockServer, link: string): string {
	const token = link.slice(link.lastIndexOf("/") + 1);
	return `http://127.0.0.1:${server.dropPublic?.port}/r/${token}`;
}

async function guest(browser: Browser, testInfo: TestInfo): Promise<Page> {
	const context = await browser.newContext({ ...testInfo.project.use });
	return context.newPage();
}

/** The owner makes a room in Drop, Rooms and leaves the Link dialog; returns the address as the panel shows it. */
async function makeRoom(
	page: Page,
	title: string,
	options: { direct?: boolean } = {},
): Promise<string> {
	await gotoApp(page, "/drop/rooms");
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: /New room/ }).click();
	const dialog = page.getByRole("dialog", { name: "New room" });
	await dialog.getByLabel("Name").fill(title);
	if (options.direct) {
		await dialog
			.locator(".switch-row", { hasText: "Allow direct transfers" })
			.locator(".switch-ui")
			.click();
		await expect(
			dialog.getByRole("switch", { name: "Allow direct transfers" }),
		).toBeChecked();
	}
	await dialog.getByRole("button", { name: "Make room" }).click();
	const made = page.getByRole("dialog", { name: "Room made" });
	await expect(made.getByRole("img", { name: /QR code/ })).toBeVisible();
	const link = await made.getByRole("textbox", { name: "Link" }).inputValue();
	expect(link).toMatch(/^https:\/\/127\.0\.0\.1\/r\/[A-Za-z0-9_-]{22}$/);
	await made.getByRole("button", { name: "Done" }).click();
	return link;
}

/** A guest opens the room page and joins under `name`. */
async function enter(page: Page, url: string, name: string) {
	await page.goto(url);
	await page.locator("#room-name").fill(name);
	await page.getByRole("button", { name: "Enter the room" }).click();
	await expect(page.locator("#room-main")).toBeVisible();
	await expect(page.locator("#room-members")).toContainText("Here now: you");
}

test("a room: two guests join, post text and a file, everyone sees it, the owner keeps one item and closes the room", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);
	const link = await makeRoom(page, "Holiday photos");
	await waitForPublic(server);
	const url = roomUrl(server, link);

	// the owner opens the room: it is live there
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: "Open: Holiday photos" }).click();
	// (a phone has the room's name in its title bar)
	if (!testInfo.project.use.isMobile) {
		await expect(
			drop.getByRole("heading", { name: "Holiday photos" }),
		).toBeVisible();
	}
	await expect(drop.getByLabel("Who is here")).toHaveText(
		"Nobody else is here",
	);

	const anna = await guest(browser, testInfo);
	const ben = await guest(browser, testInfo);
	await enter(anna, url, "Anna");
	await enter(ben, url, "Ben");
	// everyone sees who is here: the guests each other, the owner both
	await expect(anna.locator("#room-members")).toContainText("Ben");
	await expect(ben.locator("#room-members")).toContainText("Anna");
	await expect(drop.getByLabel("Who is here")).toContainText("Anna");
	await expect(drop.getByLabel("Who is here")).toContainText("Ben");
	// the guests see the owner too, while the room is open in the panel
	await expect(anna.locator("#room-members")).toContainText("Owner");

	// Anna writes and sends a file of several chunks; Ben writes
	await anna.locator("#room-text").fill("hello from Anna");
	await anna.locator("#room-send").click();
	const big = Buffer.alloc(200_000);
	for (let i = 0; i < big.length; i++) big[i] = (i * 5 + 1) % 253;
	await anna.locator("#drop-input").setInputFiles({
		name: "beach.bin",
		mimeType: "application/octet-stream",
		buffer: big,
	});
	await expect(anna.locator("#drop-list li.done")).toHaveCount(1, {
		timeout: 30_000,
	});
	await ben.locator("#room-text").fill("hi Anna, it is Ben");
	await ben.locator("#room-send").click();

	// everyone sees everything, as it happens
	for (const page_ of [anna, ben]) {
		await expect(page_.locator("#room-feed")).toContainText("hello from Anna");
		await expect(page_.locator("#room-feed")).toContainText("beach.bin");
		await expect(page_.locator("#room-feed")).toContainText(
			"hi Anna, it is Ben",
		);
	}
	await expect(
		drop.locator(".dr-row", { hasText: "hello from Anna" }),
	).toBeVisible();
	await expect(drop.locator(".dr-row", { hasText: "beach.bin" })).toBeVisible();
	await expect(
		drop.locator(".dr-row", { hasText: "hi Anna, it is Ben" }),
	).toBeVisible();

	// the file arrives whole: Ben downloads it from the room
	const download = ben.waitForEvent("download");
	await ben
		.locator("#room-feed li", { hasText: "beach.bin" })
		.getByRole("link", { name: "Download" })
		.click();
	const path = await (await download).path();
	expect(Buffer.compare(await readFile(path), big)).toBe(0);

	// the owner sends text too; the guests see it
	await drop.getByLabel("Text or a link").fill("welcome, both");
	await drop.getByRole("button", { name: "Send", exact: true }).click();
	await expect(anna.locator("#room-feed")).toContainText("welcome, both");

	// the owner keeps Anna's file: it loses its "goes in" badge and stays kept
	const row = drop.locator("li", { hasText: "beach.bin" });
	await expect(row.getByText(/Goes in [67] days/)).toBeVisible();
	await row.getByRole("button", { name: "Keep" }).click();
	await expect(row.getByText(/Goes in/)).toHaveCount(0);
	await expect(row.getByRole("button", { name: "Keep" })).toHaveCount(0);
	// in the list it is named after the guest and the room
	await gotoApp(page, "/drop");
	await expect(
		appFrame(page, "drop")
			.locator(".dr-row", { hasText: "beach.bin" })
			.getByText(/From Anna, room Holiday photos/),
	).toBeVisible();

	// closing: the owner is asked first, then the guests are out and the link is the neutral page
	await gotoApp(page, "/drop/rooms");
	await appFrame(page, "drop")
		.getByRole("button", { name: "Open: Holiday photos" })
		.click();
	await appFrame(page, "drop")
		.getByRole("button", { name: /Close room/ })
		.click();
	await page
		.getByRole("dialog", { name: "Close the room?" })
		.getByRole("button", { name: "Close room" })
		.click();
	await expect(anna.locator("#room-closed")).toContainText("closed");
	await expect(ben.locator("#room-closed")).toContainText("closed");
	await expect(anna.locator("#room-send")).toBeDisabled();
	const gone = await anna.goto(url);
	expect(gone?.status()).toBe(404);
	await expect(anna.getByText(NEUTRAL)).toBeVisible();
});

test("Download all: a guest takes the room as one zip, the owner what one room brought", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);
	const url = roomUrl(server, await makeRoom(page, "Holiday photos"));
	await waitForPublic(server);
	const anna = await guest(browser, testInfo);
	await enter(anna, url, "Anna");
	const send = async (names: string[], sent: number) => {
		await anna.locator("#drop-input").setInputFiles(
			names.map((name) => ({
				name,
				mimeType: "application/octet-stream",
				buffer: Buffer.from(`this is ${name}`),
			})),
		);
		await expect(
			anna.locator("#room-feed li", { hasText: "Anna" }),
		).toHaveCount(sent, { timeout: 30_000 });
	};
	const takeAll = async (from: Page, link: Locator) => {
		const download = from.waitForEvent("download");
		await link.click();
		const bytes = await readFile(await (await download).path());
		expect(bytes.subarray(0, 2).toString()).toBe("PK");
		return bytes.toString("latin1");
	};

	// one file has its own button
	await send(["one.bin"], 1);
	const all = anna.getByRole("link", { name: "Download all" });
	await expect(all).toBeHidden();
	await send(["two.bin", "three.bin", "four.bin"], 4);
	const zip = await takeAll(anna, all);
	for (const name of ["one", "two", "three", "four"])
		expect(zip).toContain(`this is ${name}.bin`);
	// the guest is still in the room
	await expect(anna.locator("#room-main")).toBeVisible();

	// in the owner's list the newest keeps its row and the rest are one row, which opens in place
	await gotoApp(page, "/drop");
	const drop = appFrame(page, "drop");
	const fold = drop.locator(".dr-fold", {
		hasText: "3 more from Holiday photos",
	});
	await expect(fold).toBeVisible();
	const files = drop.locator('.dr-row[data-kind="received"]');
	await expect(files).toHaveCount(1);
	await fold.getByRole("button", { name: /^Show them/ }).click();
	await expect(files).toHaveCount(4);
	await fold.getByRole("button", { name: /^Show fewer/ }).click();
	await expect(files).toHaveCount(1);
	expect(
		await takeAll(page, fold.getByRole("link", { name: /^Download all/ })),
	).toContain("this is four.bin");
});

test("a file put in for several people is what the guests of its room see", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);
	await gotoApp(page, "/drop");
	const drop = appFrame(page, "drop");
	await drop.getByLabel("Choose files").setInputFiles({
		name: "kept-apart.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("not for the room"),
	});
	await drop.getByRole("button", { name: "Close", exact: true }).click();
	await drop.getByLabel("Choose files").setInputFiles({
		name: "plan.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("for the room"),
	});
	await drop.getByRole("button", { name: /^Several people/ }).click();
	await expect(drop.getByRole("heading", { name: "Room ready" })).toBeVisible();
	const link = await drop.getByRole("textbox", { name: "Link" }).inputValue();
	await waitForPublic(server);

	const anna = await guest(browser, testInfo);
	await enter(anna, roomUrl(server, link), "Anna");
	await expect(anna.locator("#room-feed")).toContainText("plan.txt");
	await expect(anna.locator("#room-feed")).not.toContainText("kept-apart");

	// the room's own page: its head copies the link and changes it
	await drop.getByRole("button", { name: "Open the room" }).click();
	if (!testInfo.project.use.isMobile) {
		await expect(drop.getByRole("heading", { name: "plan" })).toBeVisible();
	}
	await expect(drop.getByLabel("Who is here")).toContainText("Anna");
	await expect(drop.getByRole("button", { name: "Copy link" })).toBeVisible();
	await drop.getByRole("button", { name: "Change" }).click();
	await expect(
		page.getByRole("dialog", { name: "Change the room" }),
	).toBeVisible();
});

test("a room with a password: a wrong one is refused, the right one opens it", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);
	await gotoApp(page, "/drop/rooms");
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: /New room/ }).click();
	const dialog = page.getByRole("dialog", { name: "New room" });
	await dialog.getByLabel("Name").fill("Secret room");
	await dialog.getByLabel("Password").fill("correct horse battery");
	await dialog.getByRole("button", { name: "Make room" }).click();
	const link = await page
		.getByRole("dialog", { name: "Room made" })
		.getByRole("textbox", { name: "Link" })
		.inputValue();
	await waitForPublic(server);

	const visitor = await guest(browser, testInfo);
	await visitor.goto(roomUrl(server, link));
	await expect(
		visitor.getByRole("heading", { name: "Password needed" }),
	).toBeVisible();
	await expect(visitor.getByText("Secret room")).toHaveCount(0);
	await visitor.getByLabel("Password").fill("not the password");
	await visitor.getByRole("button", { name: "Continue" }).click();
	await expect(visitor.getByText("That password is not right.")).toBeVisible();
	await visitor.getByLabel("Password").fill("correct horse battery");
	await visitor.getByRole("button", { name: "Continue" }).click();
	await expect(
		visitor.getByRole("heading", { name: "Secret room" }),
	).toBeVisible();
	await visitor.getByRole("button", { name: "Enter the room" }).click();
	await expect(visitor.locator("#room-main")).toBeVisible();

	// a new password puts the guest out, and the page says why
	await page.keyboard.press("Escape");
	await drop.getByRole("button", { name: /^Change/ }).click();
	const change = page.getByRole("dialog", { name: "Change the room" });
	await change.getByLabel("New password").fill("another battery staple");
	await change.getByRole("button", { name: "Save" }).click();
	await expect(visitor.locator("#room-closed")).toContainText(
		"This room now asks for its password again.",
	);
	await visitor.getByRole("link", { name: "Enter the password" }).click();
	await expect(
		visitor.getByRole("heading", { name: "Password needed" }),
	).toBeVisible();
});

test.describe("direct mode", () => {
	test("a file goes from one guest to another without the NUC, and the room shows a line for it", async ({
		page,
		browser,
		server,
	}, testInfo) => {
		test.skip(
			Boolean(testInfo.project.use.isMobile),
			"two guests are the same on the phone project; the desktop run covers it",
		);
		await firstRunSetup(page, server);
		publish(server);
		const link = await makeRoom(page, "Direct room", { direct: true });
		await waitForPublic(server);
		const url = roomUrl(server, link);

		const anna = await guest(browser, testInfo);
		const ben = await guest(browser, testInfo);
		await enter(anna, url, "Anna");
		await enter(ben, url, "Ben");
		await anna.getByText("Send a file straight to someone").click();
		await expect(anna.locator("#room-direct-to")).toContainText("Ben");

		const bytes = Buffer.alloc(150_000);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 11 + 7) % 247;
		await anna.locator("#room-direct-to").selectOption({ label: "Ben" });
		await anna.locator("#room-direct-file").setInputFiles({
			name: "straight.bin",
			mimeType: "application/octet-stream",
			buffer: bytes,
		});

		// Ben is asked first
		const incoming = ben.locator("#room-direct-list li", {
			hasText: "straight.bin",
		});
		await expect(incoming.getByText("Waiting for you")).toBeVisible();
		await incoming.getByRole("button", { name: "Accept" }).click();
		await expect(incoming.getByText("Sent directly")).toBeVisible({
			timeout: 30_000,
		});
		const download = ben.waitForEvent("download");
		await incoming.getByRole("link", { name: /Save straight.bin/ }).click();
		const { readFile } = await import("node:fs/promises");
		expect(
			Buffer.compare(await readFile(await (await download).path()), bytes),
		).toBe(0);

		// the room has a line for it, with a name and a size, and the NUC holds no file of it
		for (const page_ of [anna, ben]) {
			await expect(page_.locator("#room-feed li.direct")).toContainText(
				"Anna sent straight.bin",
			);
			await expect(page_.locator("#room-feed li.direct")).toContainText(
				"Nothing is stored",
			);
		}
		await expect(
			ben.locator("#room-feed li.direct").getByRole("link"),
		).toHaveCount(0);
		await expect(anna.locator("#room-feed li.item:not(.direct)")).toHaveCount(
			0,
		);
	});

	test("a room that does not allow it has no direct block on its page", async ({
		page,
		browser,
		server,
	}, testInfo) => {
		await firstRunSetup(page, server);
		publish(server);
		const link = await makeRoom(page, "Plain room");
		await waitForPublic(server);
		const anna = await guest(browser, testInfo);
		await enter(anna, roomUrl(server, link), "Anna");
		await expect(anna.locator("#room-direct")).toHaveCount(0);
		// and neo refuses a direct announcement for it
		const refused = await anna.evaluate(
			() =>
				new Promise<string>((resolve) => {
					const socket = new WebSocket(
						`ws://${location.host}${location.pathname}/ws`,
					);
					socket.onopen = () =>
						socket.send(
							JSON.stringify({
								type: "direct",
								to: "owner",
								name: "x",
								size: 1,
							}),
						);
					socket.onmessage = (event) => {
						const message = JSON.parse(event.data);
						if (message.type === "error") resolve(message.message);
					};
				}),
		);
		expect(refused).toMatch(/does not allow direct/);
	});
});
