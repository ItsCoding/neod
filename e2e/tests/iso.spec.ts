import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

// The upload chunk is 8 MiB, so 17 MiB are three chunks (8 + 8 + 1).
const SIZE = 17 * 1024 * 1024;

test("upload a 17 MiB ISO in chunks, survive one dropped request, and see it in the library", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/library");

	const puts: string[] = [];
	let dropped = false;
	await page.route("**/upload/iso/**", async (route) => {
		const offset = route.request().headers()["x-neo-offset"] ?? "?";
		puts.push(offset);
		// The second chunk fails once, like a connection that drops: the same chunk is sent again.
		if (!dropped && offset !== "0") {
			dropped = true;
			await route.abort("connectionreset");
			return;
		}
		await route.continue();
	});

	await page.getByRole("button", { name: "Add image" }).first().click();
	const dialog = page.getByRole("dialog", { name: "Add image" });
	await dialog.locator("input[type=file]").setInputFiles({
		name: "e2e-upload.iso",
		mimeType: "application/octet-stream",
		buffer: Buffer.alloc(SIZE, 7),
	});
	await expect(dialog.getByLabel("Name in the library")).toHaveValue(
		"e2e-upload.iso",
	);
	await dialog.getByRole("button", { name: "Start upload" }).click();

	await expect(dialog).toHaveCount(0, { timeout: 45_000 });
	await expect(
		appFrame(page, "machines").getByText("e2e-upload.iso").first(),
	).toBeVisible({
		timeout: 20_000,
	});
	expect(dropped).toBe(true);
	// 3 chunks, one of them sent twice: the offsets climb, the dropped one repeats.
	const sent = puts.map(Number);
	expect(new Set(sent).size).toBe(3);
	expect(sent.length).toBe(4);
	expect(sent[0]).toBe(0);
});
