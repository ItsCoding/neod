import type { Page } from "@playwright/test";
import { driveLayoutDigest } from "../../packages/shared/dist/drives.js";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Disk > Drives: Docker's images to a data disk and the old copy away, on the mock host. The data disk is set up over the API.

test.use({
	serverEnv: { NEO_FEATURES: "home,docker,settings,settings.storage,desktop" },
});

const mutate = (page: Page, path: string, input: unknown) =>
	page.evaluate(
		async ({ path, input }) => {
			const me = await (await fetch("/trpc/auth.me")).json();
			const answer = await fetch(`/trpc/${path}`, {
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-neo-csrf": me.result.data.csrfToken,
				},
				body: JSON.stringify(input),
			});
			return { status: answer.status, text: await answer.text() };
		},
		{ path, input },
	);
const read = (page: Page, path: string) =>
	page.evaluate(
		async (path) => (await (await fetch(`/trpc/${path}`)).json()).result.data,
		path,
	);

test("Docker's images go to a data disk, and the old copy is deleted", async ({
	page,
	server,
}) => {
	// a move with all its steps, and a page that is read again every ten seconds
	test.setTimeout(120_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/disk/drives");
	const frame = appFrame(page, "disk");
	await expect(frame.getByRole("region", { name: "Drives" })).toBeVisible();
	// with one disk there is nothing to choose
	const section = frame.getByRole("region", { name: "Docker's images" });
	await expect(section).toHaveCount(0);

	const { drives } = await read(page, "disk.drives");
	const spare = drives.find((d: { id: string }) => d.id.startsWith("ST4000VN"));
	const { key: _key, ...facts } = spare;
	await mutate(page, "auth.confirm", { password: PASSWORD });
	const made = await mutate(page, "disk.data.attach", {
		mode: "erase",
		driveId: spare.id,
		expect: driveLayoutDigest(facts),
		name: "Archive",
		confirm: `erase ${spare.path.slice(5)}`,
	});
	expect(made.status, made.text).toBe(200);

	await expect(section).toBeVisible({ timeout: 30_000 });
	await expect(section.getByText("System disk")).toBeVisible();
	await section.getByRole("button", { name: "Move…" }).click();
	const dialog = page.getByRole("dialog", { name: "Move Docker's images" });
	await expect(
		dialog.getByText(/Every app on this server is off/),
	).toBeVisible();
	await expect(dialog.getByText(/If that disk fails/)).toBeVisible();
	await dialog.getByRole("checkbox", { name: /Stop every app/ }).check();
	await dialog.getByRole("button", { name: "Move", exact: true }).click();

	await expect(section.getByText("Archive", { exact: true })).toBeVisible({
		timeout: 60_000,
	});
	await section
		.getByRole("button", { name: "Delete the old copy on System disk" })
		.click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Delete the old copy" })
		.click();
	await expect(section.getByText(/Old copy/)).toHaveCount(0);

	// the disk is not taken away under Docker
	const stopped = await mutate(page, "disk.data.stop", { slot: "disk1" });
	expect(stopped.status).not.toBe(200);
	expect(stopped.text).toContain("Docker's images");
});
