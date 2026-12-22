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
