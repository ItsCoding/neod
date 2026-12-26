import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword, firstRunSetup } from "../fixtures/session.ts";

// Settings > Date, time & name against the mock host, whose clock, zone and name are made up: the mock helper pretends the
// restart of neod a moment after a change. Both projects.

test.use({ timezoneId: "Europe/Lisbon" });

test("the zone of this device is offered, saved after the password, and the page comes back after the restart", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/datetime");
	const settings = appFrame(page, "settings");
	await expect(
		settings.getByText("Date, time & name", { exact: true }).first(),
	).toBeVisible();
	await expect(
		settings.getByRole("textbox", { name: "Host name" }),
	).toHaveValue("neo-host");

	const zone = settings.getByRole("region", { name: "Time zone" });
	await expect(
		zone.getByRole("button", { name: /Europe\/Berlin/ }),
	).toBeVisible();
	await expect(zone.getByText(/This device is on/)).toHaveText(
		"This device is on Europe/Lisbon.",
	);
	await zone.getByRole("button", { name: "Use this device's zone" }).click();
	await zone.getByRole("button", { name: "Save" }).click();
	const question = page.getByRole("dialog", { name: "Change the time zone?" });
	await expect(question).toContainText("neod restarts");
	await question.getByRole("button", { name: "Change and restart" }).click();
	await confirmWithPassword(page);

	await expect(
		page.getByRole("dialog", { name: "neod is restarting" }),
	).toBeVisible();
	await expect(page.getByText("Time zone is now Europe/Lisbon")).toBeVisible();
	await expect(
		page.getByRole("dialog", { name: "neod is restarting" }),
	).toHaveCount(0);
	await expect(
		zone.getByRole("button", { name: /Europe\/Lisbon/ }),
	).toBeVisible();
	await expect(zone.getByRole("button", { name: "Save" })).toBeDisabled();
	await expect(zone.getByText(/This device is on/)).toHaveCount(0);
});

test("the server is renamed after the password, and the page says so", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/datetime");
	const settings = appFrame(page, "settings");
	const card = settings.getByRole("region", { name: "Host name" });
	const field = card.getByRole("textbox", { name: "Host name" });
	await field.fill("Attic");
	await expect(field).toHaveValue("attic");
	await card.getByRole("button", { name: "Rename…" }).click();
	const question = page.getByRole("dialog", { name: "Rename this server?" });
	await expect(question).toContainText("neo-host → attic");
	await expect(question).toContainText("Where to open neod afterwards");
	await question.getByRole("button", { name: "Rename and restart" }).click();
	await confirmWithPassword(page);

	await expect(
		page.getByRole("dialog", { name: "neod is restarting" }),
	).toBeVisible();
	await expect(
		settings.getByText("This server is now called attic"),
	).toBeVisible();
	await expect(field).toHaveValue("attic");
	await expect(card.getByRole("button", { name: "Rename…" })).toBeDisabled();
});

test("a zone is found by its city, and automatic time is switched", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/settings/datetime");
	const settings = appFrame(page, "settings");
	const zone = settings.getByRole("region", { name: "Time zone" });
	await zone.getByRole("button", { name: /Europe\/Berlin/ }).click();
	const picker = page.getByRole("dialog", { name: "Choose a time zone" });
	await picker.getByRole("combobox").fill("tokyo");
	await expect(picker.getByRole("option")).toHaveCount(1);
	await picker.getByRole("option", { name: /Asia\/Tokyo/ }).click();
	await expect(picker).toHaveCount(0);
	await expect(zone.getByRole("button", { name: /Asia\/Tokyo/ })).toBeVisible();

	const clock = settings.getByRole("region", { name: "Clock" });
	const ntp = clock.getByRole("switch", {
		name: "Set the clock automatically (NTP)",
	});
	await expect(clock.getByText("Synchronised", { exact: true })).toBeVisible();
	// the input itself is covered by the drawn switch
	await clock.locator(".switch").click();
	await expect(ntp).not.toBeChecked();
	await expect(clock.getByText("Not synchronised")).toBeVisible();

	// the clock of this device runs ahead of the server's
	await page.clock.install({ time: Date.now() + 452_000 });
	await gotoApp(page, "/settings/datetime");
	await expect(
		clock.getByText("The clocks differ by more than 2 minutes"),
	).toBeVisible();
});
