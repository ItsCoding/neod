import {
	backUpNow,
	openItem,
	pointAction,
	setUpRepository,
	shot,
} from "../fixtures/backups.ts";
import {
	DOCKER_FEATURES,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame } from "../fixtures/native.ts";
import { firstRunSetupWithNames } from "../fixtures/session.ts";

// With a second box added (NEO_MOCK_BOX=1: its real agent runs as a child of the dev server, the mock host behind it) the restore
// of a machine asks "which box" when the machine is restored as a new one.
test.use({
	serverEnv: {
		NEO_FEATURES: `${DOCKER_FEATURES},machines.backups`,
		NEO_MOCK_BOX: "1",
	},
});

test("a machine is restored as a new one on the other box: the Where step asks which box", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	await backUpNow(page, "haos");
	await openItem(page, "haos");
	await expect(
		appFrame(page, "backups").getByTestId("bk-point").first(),
	).toBeVisible();
	await pointAction(page, "Restore", isMobile);
	const sheet = page.getByRole("dialog", { name: "Restore haos" });
	await expect(sheet).toBeVisible();

	await sheet.getByRole("button", { name: "Next" }).click(); // from Backup to What
	await sheet.getByRole("button", { name: "Next" }).click(); // from What to Where
	await sheet.getByText("A new machine", { exact: true }).click();
	const which = sheet.getByLabel("Which box");
	await expect(which).toBeVisible();
	await shot(page, "restore-which-box", isMobile);
	await which.selectOption({ label: "box-2" });
	await sheet.getByLabel(/Name of the new machine/).fill("haos-on-box-2");
	await sheet.getByRole("button", { name: "Next" }).click(); // from Where to Changes
	await sheet.getByRole("button", { name: "Next" }).click(); // from Changes to Confirm
	await expect(sheet.getByText("Box", { exact: true })).toBeVisible();
	await expect(sheet.getByText("box-2", { exact: true })).toBeVisible();
	await shot(page, "restore-which-box-confirm", isMobile);
});

// The old disks that a restore had to leave (the machine's page lists them, with a question before they are removed for good). The
// mock host cannot leave one behind, so the list the server answers is replaced here; what is on screen is the real page.
test("the old disks of a restore are listed on the machine's page, and the removal asks first", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await setUpRepository(page);
	const disk = {
		box: "local",
		pool: "neo-vms",
		volume: "haos-disk0.qcow2",
		machine: "haos",
		machineUuid: "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a70",
		why: "another machine or a snapshot still uses it",
		since: 1,
		capacityBytes: null,
	};
	await page.route("**/trpc/**", async (route) => {
		const url = new URL(route.request().url());
		const names = decodeURIComponent(
			url.pathname.split("/trpc/")[1] ?? "",
		).split(",");
		const at = names.indexOf("backups.oldDisks");
		if (at < 0) return route.continue();
		const real = await route.fetch();
		const body = await real.json();
		const entries = Array.isArray(body) ? body : [body];
		entries[at] = { result: { data: [disk] } };
		await route.fulfill({
			response: real,
			json: Array.isArray(body) ? entries : entries[0],
		});
	});
	await openItem(page, "haos");
	const banner = appFrame(page, "backups").getByText(
		"Old disks of this machine are still in the pool",
	);
	await expect(banner).toBeVisible();
	await shot(page, "old-disks", isMobile);
	const frame = appFrame(page, "backups");
	await frame.getByRole("button", { name: /Remove…/ }).click();
	await expect(frame.getByText("Remove it for good?")).toBeVisible();
	await shot(page, "old-disks-ask", isMobile);
	await frame.getByRole("button", { name: "Keep it" }).click();
	await expect(frame.getByText("Remove it for good?")).toHaveCount(0);
});
