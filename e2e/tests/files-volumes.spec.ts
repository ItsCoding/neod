import type { Page } from "@playwright/test";
import { expect, type MockServer, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Docker volumes in Files, on the mock host with its demo volumes (NEO_MOCK_VOLUMES): a container "syncthing" with a named and
// an unnamed volume beside the seeded stacks. A volume is looked into and downloaded from; nothing in it can be changed.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,docker,desktop",
		NEO_MOCK_VOLUMES: "1",
	},
});

test("volumes: from the group to a volume, into a folder, and a file of it downloaded", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");

	// a section of the places screen on the phone, a group of the sidebar on the desktop
	await files.getByRole("button", { name: "Volumes", exact: true }).click();
	await files
		.getByRole(isMobile ? "link" : "button", { name: /^syncthing/ })
		.click();
	await expect(
		files.getByRole("region", { name: "Container syncthing" }),
	).toContainText("2 volumes");
	// the second volume has no name of its own: the random one is nowhere
	await expect(files.getByRole("table")).toContainText(
		"syncthing · /var/syncthing/data",
	);
	await expect(files.getByRole("table")).not.toContainText(/[0-9a-f]{64}/);

	await files.getByRole("button", { name: "syncthing-config" }).click();
	await expect(
		files.getByRole("region", { name: "syncthing-config" }),
	).toContainText("Look, download and copy only.");
	await files.getByRole("button", { name: "index-v0.14.0.db" }).click();
	await files.getByRole("button", { name: "CURRENT", exact: true }).click();
	// a text, so it is shown; downloaded from the dialog
	const dialog = page.getByRole("dialog", { name: "CURRENT" });
	await expect(dialog.getByLabel("Contents of CURRENT")).toBeVisible();
	const download = page.waitForEvent("download");
	await dialog.getByRole("button", { name: "Download" }).click();
	expect((await download).suggestedFilename()).toBe("CURRENT");
});

/** The folder of the demo volume with one file of each kind. */
async function media(page: Page, server: MockServer, isMobile: boolean) {
	await firstRunSetup(page, server);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await files.getByRole("button", { name: "Volumes", exact: true }).click();
	await files
		.getByRole(isMobile ? "link" : "button", { name: /^syncthing/ })
		.click();
	await files.getByRole("button", { name: "syncthing-config" }).click();
	await files.getByRole("button", { name: "media", exact: true }).click();
	const file = (name: string) =>
		files.getByRole("button", { name, exact: true });
	await expect(file("notes.txt")).toBeVisible();
	return { files, file };
}

test("volumes: text, pictures and sound open; a script in a picture does not run", async ({
	page,
	server,
	isMobile,
}) => {
	const { file } = await media(page, server, isMobile);
	const dialog = (name: string) => page.getByRole("dialog", { name });
	const close = async () => {
		await page.keyboard.press("Escape");
		await expect(page.getByRole("dialog")).toHaveCount(0);
	};

	await file("notes.txt").click();
	await expect(dialog("notes.txt")).toContainText("A note in a volume.");
	// the text has its room: a squeezed editor would still hold it
	const editor = await dialog("notes.txt")
		.getByLabel("Contents of notes.txt")
		.boundingBox();
	expect(editor?.width).toBeGreaterThan(200);
	await close();
	await expect(file("notes.txt")).toBeFocused();

	const title = await page.title();
	const answered = page.waitForResponse((response) =>
		response.url().includes("/api/docker/volume-file"),
	);
	await file("drawing.svg").click();
	const answer = await answered;
	expect(answer.status()).toBe(200);
	expect(answer.headers()["content-type"]).toBe("image/svg+xml");
	expect(answer.headers()["content-security-policy"]).toBe(
		"default-src 'none'; sandbox",
	);
	const image = dialog("drawing.svg").getByRole("img", { name: "drawing.svg" });
	await expect
		.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth))
		.toBe(120);
	expect(await page.title()).toBe(title);
	// pictures, players and Markdown of the folder, in the order of the list
	await dialog("drawing.svg").getByRole("button", { name: "Next" }).click();
	await dialog("long.wav").getByRole("button", { name: "Next" }).click();
	await expect
		.poll(() =>
			dialog("picture.png")
				.getByRole("img")
				.evaluate((el: HTMLImageElement) => el.naturalWidth),
		)
		.toBe(1);
	await close();

	await file("tone.wav").click();
	await expect
		.poll(() =>
			dialog("tone.wav")
				.locator("audio")
				.evaluate((el: HTMLAudioElement) => el.duration),
		)
		.toBe(0.5);
	await close();

	// half an hour of sound, longer than one piece: a seek into the last part is answered
	await file("long.wav").click();
	const long = dialog("long.wav").locator("audio");
	await expect
		.poll(() => long.evaluate((el: HTMLAudioElement) => el.duration))
		.toBe(1800);
	await long.evaluate((el: HTMLAudioElement) => {
		el.currentTime = 1700;
	});
	await expect
		.poll(() =>
			long.evaluate(
				(el: HTMLAudioElement) =>
					!el.seeking && el.readyState > 1 && el.currentTime >= 1700,
			),
		)
		.toBe(true);
	await close();

	// The link of a picture, opened as a page of its own: refused, so a script in it never runs in the panel's origin.
	// The request of the picture itself is stopped in the browser, which leaves the link its one use.
	let link = "";
	await page.route("**/api/docker/volume-file*", (route) => {
		link = route.request().url();
		return route.abort();
	});
	await file("drawing.svg").click();
	await expect(dialog("drawing.svg")).toContainText(
		"This file could not be shown.",
	);
	await close();
	await page.unroute("**/api/docker/volume-file*");
	const visited = page
		.context()
		.waitForEvent("response", (response) => response.url() === link);
	await page.evaluate((url) => {
		window.open(url);
	}, link);
	const visit = await visited;
	expect(visit.status()).toBe(403);
	expect(await visit.request().headerValue("sec-fetch-dest")).toBe("document");
});

test("volumes: a PDF opens in a tab, HTML and other files download, a file is copied out", async ({
	page,
	server,
	isMobile,
}) => {
	const { files, file } = await media(page, server, isMobile);

	// a headless browser has no PDF viewer: what the new tab is sent is what counts
	const sent = page
		.context()
		.waitForEvent("response", (response) =>
			response.url().includes("/api/docker/volume-file"),
		);
	await file("manual.pdf").click();
	const pdf = await sent;
	expect(pdf.status()).toBe(200);
	expect(pdf.headers()["content-type"]).toBe("application/pdf");
	await expect(page.getByRole("dialog")).toHaveCount(0);

	for (const name of ["page.html", "data.bin"]) {
		const download = page.waitForEvent("download");
		await file(name).click();
		expect((await download).suggestedFilename()).toBe(name);
	}

	// the menu of a row is a sheet of buttons on the phone
	const copyTo = page.getByRole(isMobile ? "button" : "menuitem", {
		name: "Copy to…",
	});

	await files.getByRole("button", { name: "Actions for notes.txt" }).click();
	await copyTo.click();
	const picker = page.getByRole("dialog", { name: "Copy 1 item to…" });
	await picker.getByRole("button", { name: /^Copy to / }).click();
	await expect(page.getByText(/^Copied “notes\.txt” to \//)).toBeVisible();
	await expect(picker).toHaveCount(0);

	// once more: the name is taken now, which is said at its field, and the copy gets another one
	await files.getByRole("button", { name: "Actions for notes.txt" }).click();
	await copyTo.click();
	await expect(picker).toContainText("Already exists");
	const go = picker.getByRole("button", { name: /^Copy to / });
	await expect(go).toBeDisabled();
	await picker.getByRole("textbox", { name: "Name" }).fill("notes-2.txt");
	await go.click();
	await expect(page.getByText(/^Copied “notes-2\.txt” to \//)).toBeVisible();
});

test("volumes: where a database writes, the question stands over the preview", async ({
	page,
	server,
	isMobile,
}) => {
	// the demo has no database next to these files: the list says there is one
	await page.route("**/trpc/docker.volumes.places*", async (route) => {
		const answer = await route.fetch();
		const body = (await answer.json()) as {
			result: { data: { name: string; database: boolean; usedBy: object[] }[] };
		};
		for (const place of body.result.data)
			if (place.name === "syncthing-config") {
				place.database = true;
				place.usedBy = [
					{
						container: "model_db",
						target: "/db",
						running: true,
						database: true,
					},
				];
			}
		await route.fulfill({ response: answer, json: body });
	});
	const { file } = await media(page, server, isMobile);
	await file("picture.png").click();
	const preview = page.getByRole("dialog", { name: "picture.png" });
	await preview.getByRole("button", { name: "Download" }).click();
	const question = page.getByRole("dialog", {
		name: "Download “picture.png”?",
	});
	await expect(question).toContainText("model_db is running and writing");
	const download = page.waitForEvent("download");
	await question.getByRole("button", { name: "Download anyway" }).click();
	expect((await download).suggestedFilename()).toBe("picture.png");
	await expect(question).toHaveCount(0);
	await expect(preview).toBeVisible();
});

test("volumes: sixty of them are one row per app", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	const places = Array.from({ length: 60 }, (_, i) => {
		const stack = `app-${String(Math.floor(i / 3) + 1).padStart(2, "0")}`;
		return {
			name: `${stack}_data-${i % 3}`,
			label: `${stack}_data-${i % 3}`,
			unnamed: false,
			owner: { kind: "stack", name: stack },
			usedBy: [],
			idle: true,
			database: false,
			folder: null,
			folderKind: null,
			closed: null,
			createdAt: null,
		};
	});
	await page.route("**/trpc/docker.volumes.places*", (route) =>
		route.fulfill({ json: { result: { data: places } } }),
	);
	await gotoApp(page, "/files");
	const files = appFrame(page, "files");
	await files.getByRole("button", { name: "Volumes", exact: true }).click();
	const role = isMobile ? "link" : "button";
	await expect(files.getByRole(role, { name: /^app-/ })).toHaveCount(20);
	const last = files.getByRole(role, { name: /^app-20/ });
	await last.click();
	await expect(files.getByRole("table").getByRole("row")).toHaveCount(4);
});
