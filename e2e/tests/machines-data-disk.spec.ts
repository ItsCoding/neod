import type { Page } from "@playwright/test";
import { driveLayoutDigest } from "../../packages/shared/dist/drives.js";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup, PASSWORD } from "../fixtures/session.ts";

// Machine disks on a data disk, on the mock host: the wizard asks for the place, the Hardware tab says where a disk lies and moves it.
// The data disk is set up over the API.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,settings.storage,desktop",
	},
});

/** Calls a procedure as the signed-in page does; the token is the one of the session as it is now. */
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

/** Sets the mock host's spare drive up as the data disk "Archive". */
async function dataDisk(page: Page) {
	const { drives } = await read(page, "disk.drives");
	const spare = drives.find((d: { id: string }) => d.id.startsWith("ST4000VN"));
	const { key: _key, ...facts } = spare;
	const confirmed = await mutate(page, "auth.confirm", { password: PASSWORD });
	expect(confirmed.status, confirmed.text).toBe(200);
	const made = await mutate(page, "disk.data.attach", {
		mode: "erase",
		driveId: spare.id,
		expect: driveLayoutDigest(facts),
		name: "Archive",
		confirm: `erase ${spare.path.slice(5)}`,
	});
	expect(made.status, made.text).toBe(200);
	await expect
		.poll(
			async () => (await read(page, "disk.data.list")).disks[0]?.state ?? null,
			{ timeout: 30_000 },
		)
		.toBe("ready");
}

test("a machine is made on a data disk and its disk is moved to the system disk", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await dataDisk(page);
	await gotoApp(page, "/machines/new");
	const frame = appFrame(page, "machines");

	await frame
		.getByRole("button", { name: /Blank disk/ })
		.or(frame.getByRole("radio", { name: /Blank disk/ }))
		.first()
		.click();
	const next = frame.getByRole("button", { name: "Next" });
	await next.click();
	await next.click();
	await frame.getByLabel("Name", { exact: true }).fill("vm-1");
	await next.click();
	await frame
		.getByLabel("Place", { exact: true })
		.selectOption({ value: "disk1" });
	await expect(frame.getByText(/^Archive has .* free/)).toBeVisible();
	await next.click();
	await next.click();
	await expect(frame.getByText(/qcow2 thin · Archive/)).toBeVisible();
	await frame.getByRole("button", { name: "Create machine" }).click();
	await expect(
		frame.getByRole("heading", { level: 1, name: "vm-1" }),
	).toBeVisible({ timeout: 30_000 });

	await gotoApp(page, "/machines/vm-1/hardware");
	await expect(frame.getByText("Lies on Archive")).toBeVisible();
	await frame
		.getByRole("button", { name: "Move disk vda" })
		.scrollIntoViewIfNeeded();
	await frame.getByRole("button", { name: "Move disk vda" }).click();
	const dialog = page.getByRole("dialog", { name: "Move disk" });
	await dialog.getByText("Shut vm-1 down for this").click();
	// nothing of the dialog is wider than the screen
	const box = await dialog.boundingBox();
	expect(box?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
		page.viewportSize()?.width ?? 0,
	);
	await dialog.getByRole("button", { name: "Move disk" }).click();
	await expect(dialog.getByText("The disk was moved")).toBeVisible({
		timeout: 60_000,
	});
	await dialog.getByRole("button", { name: "Done" }).click();
	await expect(frame.getByText("Lies on System disk")).toBeVisible();
});
