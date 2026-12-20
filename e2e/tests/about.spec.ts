import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Settings > About (AGPL section 13): the version, the licence, the source of this version and the notices. Both projects: the
// desktop sidebar and the phone's list both open it.
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,machines,machines.backups,terminal,settings,settings.network,settings.storage,settings.backups,desktop",
	},
});

test("Settings > About opens from the list and names the licence, the source and the notices", async ({
	page,
	server,
	isMobile,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings");
	const settings = appFrame(page, "settings");
	if (isMobile) {
		// the row whose title is exactly the label
		await settings
			.locator(".lrow")
			.filter({ has: page.getByText("About", { exact: true }) })
			.click();
	} else {
		await settings.getByRole("link", { name: "About", exact: true }).click();
	}
	const about = settings.getByRole("region", { name: "About neod" });
	await expect(about).toBeVisible();
	await expect(about.getByText("GNU AGPL v3 or later")).toBeVisible();
	// the source of the running version: its tag or its commit on the project's page
	await expect(
		about.getByRole("link", { name: /github\.com\/.*\/(tree\/v|commit\/)/ }),
	).toBeVisible();
	const documents = settings.getByRole("region", { name: "Documents" });
	await expect(
		documents.getByRole("link", { name: /Licence text/ }),
	).toHaveAttribute("href", "/LICENSE");
	await expect(
		documents.getByRole("link", { name: "Third-party notices" }),
	).toHaveAttribute("href", "/THIRD-PARTY-NOTICES.md");
});
