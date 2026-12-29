import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import {
	confirmWithPassword,
	firstRunSetup,
	PASSWORD,
	signIn,
} from "../fixtures/session.ts";

// The Drop app (docs/superpowers/specs/2026-11-27-drop-design.md, milestone D1): the history of what the owner's devices sent to
// neo, on both projects (desktop window, phone full screen).
test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings" },
});

const row = (page: Page, name: string | RegExp) =>
	appFrame(page, "drop").locator(".dr-row", { hasText: name });

async function openDrop(page: Page) {
	await gotoApp(page, "/drop");
	await expect(
		appFrame(page, "drop").getByRole("region", { name: "Add to Drop" }),
	).toBeVisible();
}

test("upload a file, see it in the list, take it back", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await openDrop(page);
	const drop = appFrame(page, "drop");
	await expect(drop.getByText("Nothing sent yet")).toBeVisible();

	await drop.getByLabel("Choose files").setInputFiles({
		name: "hello.txt",
		mimeType: "text/plain",
		buffer: Buffer.from("hello from the e2e"),
	});
	await expect(row(page, "hello.txt")).toBeVisible();
	await expect(
		row(page, "hello.txt").getByRole("link", { name: "Download: hello.txt" }),
	).toHaveAttribute("href", /\/api\/drop\/item\/.+\/content$/);

	// the bytes come back as they went in
	const href = await row(page, "hello.txt")
		.getByRole("link", { name: "Download: hello.txt" })
		.getAttribute("href");
	const res = await page.request.get(href ?? "", {
		headers: { origin: new URL(page.url()).origin },
	});
	expect(res.ok()).toBe(true);
	expect(await res.text()).toBe("hello from the e2e");

	// taking it back asks first
	await row(page, "hello.txt")
		.getByRole("button", { name: "Take back: hello.txt" })
		.click();
	await page
		.getByRole("dialog", { name: "Take it back?" })
		.getByRole("button", { name: "Take back", exact: true })
		.click();
	await expect(row(page, "hello.txt")).toHaveCount(0);
	await expect(drop.getByText("Nothing sent yet")).toBeVisible();
});

test("paste a text, then copy it from the history", async ({
	page,
	context,
	server,
}) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"], {
		origin: server.baseURL,
	});
	await firstRunSetup(page, server);
	await openDrop(page);

	// what a paste on the page brings: the text of the clipboard
	await page.evaluate(() => {
		const data = new DataTransfer();
		data.setData("text/plain", "pasted from the clipboard");
		document.dispatchEvent(
			new ClipboardEvent("paste", {
				clipboardData: data,
				bubbles: true,
				cancelable: true,
			}),
		);
	});
	await expect(row(page, "pasted from the clipboard").first()).toBeVisible();

	// and the Add text form, the way a phone does it
	await openDrop(page);
	const drop = appFrame(page, "drop");
	await drop.getByRole("button", { name: "Add text" }).click();
	await drop.getByLabel("Text or a link").fill("typed in the form");
	await drop.getByRole("button", { name: "Continue" }).click();
	await expect(
		drop.getByRole("heading", { name: "Who is it for?" }),
	).toBeVisible();
	await expect(row(page, "typed in the form").first()).toBeVisible();

	await row(page, "typed in the form")
		.first()
		.getByRole("button", { name: "Copy: typed in the form" })
		.click();
	await expect(page.getByText("Copied", { exact: true })).toBeVisible();
	expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
		"typed in the form",
	);
});

test("a folder goes up as one item and comes down as a zip", async ({
	page,
	server,
}) => {
	const dir = await mkdtemp(join(tmpdir(), "neo-drop-e2e-"));
	try {
		await mkdir(join(dir, "pics", "sub"), { recursive: true });
		await writeFile(join(dir, "pics", "a.txt"), "alpha");
		await writeFile(join(dir, "pics", "c.txt"), "gamma");
		await writeFile(join(dir, "pics", "sub", "b.txt"), "beta");

		await firstRunSetup(page, server);
		await openDrop(page);
		const drop = appFrame(page, "drop");
		await drop.getByLabel("Choose a folder").setInputFiles(join(dir, "pics"));
		await expect(row(page, "pics")).toBeVisible();
		await expect(row(page, "pics").getByText(/3 files/)).toBeVisible();

		const download = page.waitForEvent("download");
		await row(page, "pics")
			.getByRole("link", { name: "Download: pics" })
			.click();
		const file = join(dir, "pics.zip");
		await (await download).saveAs(file);
		const zip = await readFile(file);
		expect(zip.subarray(0, 2).toString()).toBe("PK");
		for (const name of ["pics/a.txt", "pics/c.txt", "pics/sub/b.txt"]) {
			expect(zip.includes(Buffer.from(name)), name).toBe(true);
		}
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});

test("one of my devices: it shows there, and the card says it arrived", async ({
	page,
	browser,
	baseURL,
	server,
}, testInfo) => {
	await firstRunSetup(page, server);
	await openDrop(page);

	// the second device: its own browser context, signed in with the same password
	const other = await browser.newContext({
		...testInfo.project.use,
		baseURL: baseURL ?? server.baseURL,
	});
	try {
		const second = await other.newPage();
		// the first device stays in use: it is asked about the second, and closes the answer
		await signIn(second, server, PASSWORD, { askedOn: page });
		await openDrop(second);

		const drop = appFrame(page, "drop");
		await drop.getByRole("button", { name: "Add text" }).click();
		await drop.getByLabel("Text or a link").fill("for the other device");
		await drop.getByRole("button", { name: "Continue" }).click();
		await drop.getByRole("button", { name: /^One of my devices/ }).click();
		// "All my devices" first, then the only other one
		const devices = drop.getByRole("group", { name: "Which device?" });
		await expect(devices.getByRole("button").first()).toContainText(
			"All my devices",
		);
		await devices.getByRole("button").nth(1).click();
		const item = row(page, "for the other device").first();

		await expect(
			second.getByText(/sent you for the other device/),
		).toBeVisible();
		await expect(
			second.getByRole("button", { name: "Copy" }).last(),
		).toBeVisible();
		// and it is in the list of the other one, and the first device sees that it arrived
		await expect(row(second, "for the other device").first()).toBeVisible();
		await expect(item.getByText(/^Arrived on /)).toBeVisible();
		await expect(
			drop.getByRole("heading", { name: /^Arrived on / }),
		).toBeVisible();
	} finally {
		await other.close();
	}
});

test("settings refuse a quota under 1 GB and keep a good one", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/drop/settings");
	const drop = appFrame(page, "drop");
	const storage = drop.getByRole("region", { name: "Storage" });
	const quota = storage.getByLabel(/Quota/);
	await quota.fill("0.5");
	await storage.getByRole("button", { name: "Save" }).click();
	await expect(drop.getByText("The quota is at least 1 GB.")).toBeVisible();

	await quota.fill("20");
	await storage.getByRole("button", { name: "Save" }).click();
	await expect(page.getByText("Drop settings saved")).toBeVisible();
	await page.reload();
	await expect(appFrame(page, "drop").getByLabel(/Quota/)).toHaveValue("20");
});

test("the message about a download is off until it is switched on, and stays on", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/drop/settings");
	const tell = () =>
		appFrame(page, "drop")
			.getByRole("region", { name: "Tell me" })
			.getByRole("switch", { name: /When something is downloaded/ });
	await expect(tell()).not.toBeChecked();
	await tell().press("Space");
	await expect(tell()).toBeChecked();
	await page.reload();
	await expect(tell()).toBeChecked();
});

test("an upload-only token puts things in the history from the inbox, and nothing else", async ({
	page,
	request,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/drop/settings");
	const drop = appFrame(page, "drop");

	await drop.getByRole("button", { name: /New token/ }).click();
	const dialog = page.getByRole("dialog", { name: "New upload-only token" });
	await dialog.getByLabel("Name").fill("iPhone shortcut");
	await dialog.getByRole("button", { name: "Create token" }).click();
	// Creating a token is a critical call: it asks for the password first.
	await confirmWithPassword(page);
	const created = page.getByRole("dialog", { name: "Token created" });
	await expect(created.getByText(/shown only once/)).toBeVisible();
	const token = await created
		.getByRole("textbox", { name: "Token" })
		.inputValue();
	expect(token).toMatch(/^neo_/);
	await created.getByRole("button", { name: "Done" }).click();
	await expect(
		drop.locator(".drp-token", { hasText: "iPhone shortcut" }),
	).toBeVisible();

	// What the Shortcut does: a form with a bearer token and no cookie, from the internal listener.
	const inbox = `${server.baseURL}/api/drop/inbox`;
	const headers = {
		authorization: `Bearer ${token}`,
		"x-neo-listener": "internal",
	};
	const sent = await request.post(inbox, {
		headers,
		multipart: {
			text: "from the shortcut",
			file: {
				name: "photo.jpg",
				mimeType: "image/jpeg",
				buffer: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 1, 2, 3]),
			},
		},
	});
	expect(sent.status()).toBe(200);

	// no token, no entry
	expect(
		(
			await request.post(inbox, { headers: { "x-neo-listener": "internal" } })
		).status(),
	).toBe(401);

	// the history shows both, named after the token
	await gotoApp(page, "/drop");
	await expect(row(page, "from the shortcut").first()).toBeVisible();
	await expect(row(page, "photo.jpg").first()).toBeVisible();
	await expect(
		row(page, "photo.jpg")
			.first()
			.getByText(/From iPhone shortcut/),
	).toBeVisible();

	// the token opens nothing else: not the history (its refusal for MCP is pinned in mcp/route.contract.test.ts)
	const history = await request.get(
		`${server.baseURL}/api/drop/item/x/content`,
		{
			headers: { authorization: `Bearer ${token}` },
		},
	);
	expect([401, 403, 404]).toContain(history.status());
});
