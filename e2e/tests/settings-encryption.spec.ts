import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Settings > Security & keys, the Encryption card on the mock host (T21, T24): what it says on a host encrypted by the move tool, while
// an in-place pass runs, and when the unlock environment of the kernel that boots next is incomplete (the Rebuild now button, a critical
// call that asks for the password). `NEO_MOCK_ENCRYPTION` picks the mode; every test starts its own server. Both projects.
const FEATURES = "home,machines,docker,terminal,settings,desktop";

const card = (page: Page): Locator =>
	appFrame(page, "settings").getByRole("region", { name: "Encryption" });

test.describe("encrypted by the move tool", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_ENCRYPTION: "fresh" },
	});

	test("on, the device, how to unlock, every kernel ticked, no key anywhere", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/security");
		const enc = card(page);
		await expect(enc.getByText("Encrypted at boot")).toBeVisible();
		await expect(enc.getByText("On", { exact: true })).toBeVisible();
		await expect(
			enc.getByText(/aes-xts-plain64 · 512-bit key · argon2id/),
		).toBeVisible();
		await expect(enc.getByText(/ssh port 2222/)).toBeVisible();
		await expect(
			enc.getByText("Kept on this host; you have seen it"),
		).toBeVisible();
		const kernels = enc.getByRole("list", {
			name: "Unlock environment per kernel",
		});
		await expect(kernels.getByRole("listitem")).toHaveCount(2);
		await expect(kernels.getByText("boots next")).toBeVisible();
		await expect(
			enc.getByText("The unlock environment is incomplete: do not reboot"),
		).toHaveCount(0);
		await expect(
			enc.getByRole("button", { name: "Rebuild now" }),
		).toBeEnabled();
	});
});

test.describe("encrypted in place, the pass is running", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES: FEATURES,
			NEO_MOCK_ENCRYPTION: "inplace-running",
		},
	});

	test("a progress bar with the percent, the rate and the time left", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/security");
		const enc = card(page);
		await expect(enc.getByText("Encrypting the disk")).toBeVisible();
		await expect(enc.getByText("42 %", { exact: true })).toBeVisible();
		await expect(enc.getByText(/about 25 min left/)).toBeVisible();
		await expect(enc.getByText("The whole disk is encrypted")).toHaveCount(0);
	});
});

test.describe("the unlock environment is incomplete", () => {
	test.use({
		serverEnv: { NEO_FEATURES: FEATURES, NEO_MOCK_ENCRYPTION: "check-failed" },
	});

	test("it says do not reboot, names what is missing, and Rebuild now repairs it after the sign-in", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/security");
		const enc = card(page);
		await expect(
			enc.getByText("The unlock environment is incomplete: do not reboot"),
		).toBeVisible();
		await expect(enc.getByText(/missing: .*dropbear host key/)).toBeVisible();

		await enc.getByRole("button", { name: "Rebuild now" }).click();
		// a critical call: it asks for the password unless the session just signed in
		const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
		try {
			await confirm.waitFor({ state: "visible", timeout: 3000 });
			await confirmWithPassword(page);
		} catch {
			// the fresh session counted as signed in
		}
		await expect(
			enc.getByText("The unlock environment was rebuilt").first(),
		).toBeVisible({
			timeout: 30_000,
		});
		await expect(
			enc.getByText("The unlock environment is incomplete: do not reboot"),
		).toHaveCount(0);
		await expect(enc.getByText(/missing:/)).toHaveCount(0);
	});
});

test.describe("no encryption", () => {
	test.use({ serverEnv: { NEO_FEATURES: FEATURES } });

	test("a plain host says Off and offers no rebuild", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/settings/security");
		const enc = card(page);
		await expect(enc.getByText("Off", { exact: true })).toBeVisible();
		await expect(enc.getByRole("button", { name: "Rebuild now" })).toHaveCount(
			0,
		);
	});
});
