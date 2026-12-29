import { readFile, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Browser, Page, TestInfo } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// neo Drop's public links (milestone D2): "Share link" in the Files app, a password, an upload-only link, and revoking. The
// owner works in the panel; the guest is a fresh browser context that opens the link on neo-drop-public, which the server
// fixture starts beside the mock server (`E2E_DROP_PUBLIC=1`, chunks of 64 KiB so that a short file takes several).
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop",
		E2E_DROP_PUBLIC: "1",
	},
});

const NEUTRAL = "This link cannot be opened.";

/** What publishing the hostname leaves in the settings (the Cloudflare side of it is the tests of the gateway). */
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

/** The address of a link on the public service of this test (the panel shows `https://<hostname>/l/<token>`). */
function guestUrl(server: MockServer, link: string): string {
	const token = link.slice(link.lastIndexOf("/") + 1);
	return `http://127.0.0.1:${server.dropPublic?.port}/l/${token}`;
}

/** The public service learns the hostname from neo every few seconds: wait until it serves. */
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

/** A guest: a fresh browser context with nothing of the owner's (no cookie, no session), on the project's kind of device. */
async function guest(browser: Browser, testInfo: TestInfo): Promise<Page> {
	const context = await browser.newContext({ ...testInfo.project.use });
	return context.newPage();
}

/** Opens the Files app at the root and makes a link to `name` with the dialog's defaults (or a password). */
async function shareFromFiles(
	page: Page,
	name: string,
	options: { password?: string } = {},
): Promise<string> {
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await files.getByRole("button", { name: `Actions for ${name}` }).click();
	await page.getByRole("menuitem", { name: /Share link/ }).click();
	const dialog = page.getByRole("dialog", { name: "Share link" });
	if (options.password) {
		await dialog.getByLabel("Password").fill(options.password);
	}
	await dialog.getByRole("button", { name: "Make link" }).click();
	await expect(
		dialog.getByText(/Anyone with this link can open it/),
	).toBeVisible();
	const link = await dialog.getByRole("textbox", { name: "Link" }).inputValue();
	expect(link).toMatch(/^https:\/\/127\.0\.0\.1\/l\/[A-Za-z0-9_-]{22}$/);
	await dialog.getByRole("button", { name: "Done" }).click();
	return link;
}

/** Drop's list, links only: takes back the link to `what`, which then is under Ended. */
async function takeBack(page: Page, what: string) {
	await gotoApp(page, "/drop/links");
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: `Take back: ${what}` }).click();
	await page
		.getByRole("dialog", { name: "Take back the link?" })
		.getByRole("button", { name: "Take back" })
		.click();
	await expect(
		drop.getByRole("button", { name: `Take back: ${what}` }),
	).toHaveCount(0);
	await drop.getByRole("button", { name: "Ended (1)" }).click();
	await expect(
		drop.locator(".dr-row.is-ended", { hasText: what }),
	).toContainText("Taken back");
}

async function downloaded(page: Page, link: RegExp | string): Promise<string> {
	const download = page.waitForEvent("download");
	await page.getByRole("link", { name: link }).click();
	const path = await (await download).path();
	return readFile(path, "utf8");
}

test.describe("from the Files app", () => {
	// The Files app on the phone is places, then a folder, then a file (its own spec): the desktop window is enough here.
	test.beforeEach(({ isMobile }) => {
		test.skip(
			Boolean(isMobile),
			"the Files menu is covered on the phone in files.spec",
		);
	});

	test("a guest downloads the copy Drop made, not the file as it is later, and a revoked link is the neutral page", async ({
		page,
		browser,
		server,
	}, testInfo) => {
		await firstRunSetup(page, server);
		publish(server);
		await writeFile(join(server.filesDir, "report.txt"), "version one");
		const link = await shareFromFiles(page, "report.txt");
		await waitForPublic(server);

		// the file changes after the link was made: the link holds the copy
		await writeFile(join(server.filesDir, "report.txt"), "version two");

		const visitor = await guest(browser, testInfo);
		const response = await visitor.goto(guestUrl(server, link));
		expect(response?.status()).toBe(200);
		await expect(
			visitor.getByRole("heading", { name: "report.txt" }),
		).toBeVisible();
		expect(await downloaded(visitor, "Download")).toBe("version one");
		// the page and its files: no cookie of the panel, the policy forbids everything but the page's own files
		expect(response?.headers()["content-security-policy"]).toContain(
			"default-src 'none'",
		);
		expect(response?.headers()["referrer-policy"]).toBe("no-referrer");

		// the copy is no item of its own in the list: there is the link's row alone, which says the file was taken
		await gotoApp(page, "/drop");
		const rows = appFrame(page, "drop").locator(".dr-row", {
			hasText: "report.txt",
		});
		await expect(rows).toHaveCount(1);
		await expect(rows).toContainText("Link for someone else");
		await expect(rows).toContainText("Downloaded once");
		await takeBack(page, "report.txt");

		// revoked: the same neutral page as for a link that never existed, and the same status
		const gone = await visitor.goto(guestUrl(server, link));
		expect(gone?.status()).toBe(404);
		const goneBody = await gone?.text();
		await expect(visitor.getByText(NEUTRAL)).toBeVisible();
		const never = await visitor.goto(
			`http://127.0.0.1:${server.dropPublic?.port}/l/${"x".repeat(22)}`,
		);
		expect(never?.status()).toBe(404);
		expect(await never?.text()).toBe(goneBody);
	});

	test("a picture is shown on the page and is not counted as downloaded", async ({
		page,
		browser,
		server,
	}, testInfo) => {
		await firstRunSetup(page, server);
		publish(server);
		await writeFile(
			join(server.filesDir, "dot.png"),
			Buffer.from(
				"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
				"base64",
			),
		);
		const picture = await shareFromFiles(page, "dot.png");
		await waitForPublic(server);

		const visitor = await guest(browser, testInfo);
		await visitor.goto(guestUrl(server, picture));
		const shown = visitor.getByRole("img", { name: "dot.png" });
		await expect(shown).toBeVisible();
		await expect
			.poll(() =>
				shown.evaluate((img) => (img as HTMLImageElement).naturalWidth),
			)
			.toBe(1);
		await gotoApp(page, "/drop");
		await expect(
			appFrame(page, "drop").locator(".dr-row", { hasText: "dot.png" }),
		).toContainText("Opened, not downloaded");
	});

	test("a password link asks first: a wrong password is refused, the right one opens it", async ({
		page,
		browser,
		server,
	}, testInfo) => {
		await firstRunSetup(page, server);
		publish(server);
		await writeFile(join(server.filesDir, "secret.txt"), "for you only");
		const link = await shareFromFiles(page, "secret.txt", {
			password: "correct horse battery",
		});
		await waitForPublic(server);

		const visitor = await guest(browser, testInfo);
		await visitor.goto(guestUrl(server, link));
		await expect(
			visitor.getByRole("heading", { name: "Password needed" }),
		).toBeVisible();
		// nothing of the file is on the page yet
		await expect(visitor.getByText("secret.txt")).toHaveCount(0);

		await visitor.getByLabel("Password").fill("not the password");
		await visitor.getByRole("button", { name: "Continue" }).click();
		await expect(
			visitor.getByText("That password is not right."),
		).toBeVisible();

		await visitor.getByLabel("Password").fill("correct horse battery");
		await visitor.getByRole("button", { name: "Continue" }).click();
		await expect(
			visitor.getByRole("heading", { name: "secret.txt" }),
		).toBeVisible();
		expect(await downloaded(visitor, "Download")).toBe("for you only");
	});
});

test("an upload-only link: a guest sends two files, one of several chunks, the owner sees them and keeps one", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);

	// the owner makes a link to send files
	await gotoApp(page, "/drop/links");
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: "Let someone send me files" }).click();
	const made = page.getByRole("dialog", { name: "Let someone send me files" });
	await made.getByLabel("Name").fill("Trip photos");
	await made.getByRole("button", { name: "Make link" }).click();
	// the dialog closes, and the page shows the address
	await expect(drop.getByText("Ready to receive files")).toBeVisible();
	const link = await drop.getByRole("textbox", { name: "Link" }).inputValue();
	await expect(
		drop.locator('.dr-row[data-kind="receive"]', { hasText: "Trip photos" }),
	).toContainText("Nothing received yet");
	await waitForPublic(server);

	// the guest: 300 000 bytes are five chunks of 64 KiB, and a small file
	const big = Buffer.alloc(300_000);
	for (let i = 0; i < big.length; i++) big[i] = (i * 7 + 3) % 251;
	const visitor = await guest(browser, testInfo);
	await visitor.goto(guestUrl(server, link));
	await expect(
		visitor.getByRole("heading", { name: "Trip photos" }),
	).toBeVisible();
	await visitor.locator("#drop-input").setInputFiles([
		{ name: "big.bin", mimeType: "application/octet-stream", buffer: big },
		{
			name: "note.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("from a guest"),
		},
	]);
	await expect(visitor.locator("#drop-list li.done")).toHaveCount(2, {
		timeout: 30_000,
	});
	await expect(visitor.locator("#drop-list li.failed")).toHaveCount(0);
	await expect(
		visitor.getByRole("heading", { name: "2 files sent" }),
	).toBeVisible();
	await visitor.getByRole("button", { name: "Send more" }).click();
	await expect(visitor.getByText("Choose files to send")).toBeVisible();

	// the owner: both are in the list as a guest's, each saying when it goes away, and the link counts them
	await gotoApp(page, "/drop");
	const rowOf = (name: string) =>
		appFrame(page, "drop").locator('.dr-row[data-kind="received"]', {
			hasText: name,
		});
	await expect(rowOf("big.bin")).toBeVisible();
	await expect(rowOf("note.txt")).toBeVisible();
	await expect(
		appFrame(page, "drop").locator('.dr-row[data-kind="receive"]'),
	).toContainText("2 files received");
	// the list names the link the guest used (the title of the link), not only "A guest"
	await expect(
		rowOf("big.bin").getByText(/From a guest, link Trip photos/),
	).toBeVisible();
	await expect(
		rowOf("big.bin").getByText(/Goes away in [67] days/),
	).toBeVisible();
	await expect(
		rowOf("note.txt").getByText(/Goes away in [67] days/),
	).toBeVisible();

	// the bytes arrived as they were sent, in order (a chunk lost or doubled would show here)
	const href = await rowOf("big.bin")
		.getByRole("link", { name: "Download: big.bin" })
		.getAttribute("href");
	const res = await page.request.get(href ?? "", {
		headers: { origin: new URL(page.url()).origin },
	});
	expect(res.ok()).toBe(true);
	expect(Buffer.compare(await res.body(), big)).toBe(0);

	// Keep takes the date away and nothing else
	await rowOf("big.bin").getByRole("button", { name: "Keep: big.bin" }).click();
	await expect(rowOf("big.bin").getByText("Kept")).toBeVisible();
	await expect(
		rowOf("note.txt").getByText(/Goes away in [67] days/),
	).toBeVisible();

	// taking the link back ends it: the guest page is the neutral one, and nothing more can be sent through it
	await takeBack(page, "Trip photos");
	const gone = await visitor.goto(guestUrl(server, link));
	expect(gone?.status()).toBe(404);
	await expect(visitor.getByText(NEUTRAL)).toBeVisible();
	// what was already received stays in the history
	await gotoApp(page, "/drop");
	await expect(rowOf("note.txt")).toBeVisible();
});

test("the public service answers only for its hostname, and for nothing before a hostname is published", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	const port = server.dropPublic?.port;
	// not published yet: every request is the neutral page, and the assets are not served either
	const before = await fetch(`http://127.0.0.1:${port}/l/${"a".repeat(22)}`);
	expect(before.status).toBe(404);
	expect(await before.text()).toContain(NEUTRAL);
	expect(
		(await fetch(`http://127.0.0.1:${port}/assets/drop-public.js`)).status,
	).toBe(404);

	publish(server);
	await waitForPublic(server);
	expect(
		(await fetch(`http://127.0.0.1:${port}/assets/drop-public.js`)).status,
	).toBe(200);
	// a request with another Host (a name that only points at this machine) is the neutral page
	const other = await new Promise<number>((resolve, reject) => {
		const req = httpRequest(
			{
				host: "127.0.0.1",
				port,
				path: "/assets/drop-public.js",
				headers: { host: "other.example.test" },
			},
			(res) => {
				res.resume();
				resolve(res.statusCode ?? 0);
			},
		);
		req.on("error", reject);
		req.end();
	});
	expect(other).toBe(404);
});

test("two files put in become one link for someone else, and Take back ends it", async ({
	page,
	browser,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	publish(server);
	await gotoApp(page, "/drop");
	const drop = appFrame(page, "drop");
	await drop.getByLabel("Choose files").setInputFiles([
		{ name: "one.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
		{ name: "two.txt", mimeType: "text/plain", buffer: Buffer.from("second") },
	]);
	await expect(
		drop.getByRole("heading", { name: "Who is it for?" }),
	).toBeVisible();
	await drop.getByRole("button", { name: /^Someone else/ }).click();
	// several files get an address only after a press that says how many
	await drop.getByRole("button", { name: "Make a link for 2 files" }).click();
	await expect(drop.getByText("Link ready")).toBeVisible();
	const link = await drop.getByRole("textbox", { name: "Link" }).inputValue();
	await expect(drop.getByText("Valid for 7 days, no password.")).toBeVisible();
	await waitForPublic(server);

	const visitor = await guest(browser, testInfo);
	await visitor.goto(guestUrl(server, link));
	await expect(
		visitor.getByRole("heading", { name: "one.txt and 1 more" }),
	).toBeVisible();
	const download = visitor.waitForEvent("download");
	await visitor.getByRole("link", { name: "Download all" }).click();
	const { readFile } = await import("node:fs/promises");
	const zip = await readFile(await (await download).path());
	for (const part of ["one.txt", "two.txt", "first", "second"]) {
		expect(zip.includes(Buffer.from(part)), part).toBe(true);
	}

	await drop
		.getByRole("region", { name: "Link ready" })
		.getByRole("button", { name: "Take back" })
		.click();
	await page
		.getByRole("dialog", { name: "Take back the link?" })
		.getByRole("button", { name: "Take back", exact: true })
		.click();
	await expect(drop.getByRole("button", { name: "Add files" })).toBeVisible();
	const gone = await visitor.goto(guestUrl(server, link));
	expect(gone?.status()).toBe(404);
});
