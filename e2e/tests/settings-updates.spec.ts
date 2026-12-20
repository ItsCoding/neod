import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: "home,settings,updates,desktop" } });

// The packages, the install, the reboot and the history moved to the Maintenance app (maintenance.spec.ts). Settings > Updates keeps
// what is a setting: neo's own update. What updates by itself (the image policy and the security switch) is Maintenance >
// Auto-update now, and the changelog schedule is Maintenance > Changelogs; the page only has one line that says so.
test("Settings > Updates keeps the neod update and points to Auto-update; the packages are in Maintenance", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/updates");
	const settings = appFrame(page, "settings");

	await expect(
		settings.getByRole("link", { name: "Maintenance › Auto-update" }),
	).toHaveAttribute("href", "/maintenance/auto-update");
	await expect(settings.getByText("Automatic updates moved")).toHaveCount(0);
	await expect(settings.getByText("Changelog reports")).toHaveCount(0);

	// the two cards that moved are gone
	await expect(settings.getByText("Automatic security updates")).toHaveCount(0);
	await expect(settings.getByText("Update policy")).toHaveCount(0);
	await expect(settings.getByText("Install 3 updates")).toHaveCount(0);
	await expect(
		settings.getByRole("button", { name: "Check for updates" }),
	).toHaveCount(0);
});
