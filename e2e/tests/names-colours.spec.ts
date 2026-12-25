import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Names and colours, end to end on the mock host with its second box: this server and the box are renamed and coloured (this
// server with a colour of the owner's own), a machine gets an own colour, and terminals show the colours. Both projects
// (desktop: the tab's border; phone: the border round the session's name). The mock terminal runs no session on a listed
// machine, so a machine's colour on a tab is left to the server and web tests.
test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,terminal.vms,settings,desktop",
		NEO_MOCK_BOX: "1",
	},
});

const VM = "dev-debian-01";
// own colours that have 3:1 in dark mode as they are picked
const SERVER_OWN = "#d9774f";
const SERVER_OWN_RGB = "rgb(217, 119, 79)";
const MACHINE_OWN = "#8fbf9f";
const MACHINE_OWN_RGB = "rgb(143, 191, 159)";
/** Violet as dark mode shows it. */
const VIOLET_RGB = "rgb(167, 139, 250)";

/** Picks `colour` ("#rrggbb") in the colour field inside `field`. */
async function pickOwn(field: Locator, colour: string) {
	await field.getByRole("button", { name: "Custom…" }).click();
	await field.getByLabel("Colour code, for example #3366ff").fill(colour);
	await field.getByRole("button", { name: "Use this colour" }).click();
}

/** Opens "Edit…" of the box called `from`, gives it `name` and a colour (named, or "#rrggbb") and saves. */
async function edit(
	page: Page,
	from: RegExp | string,
	name: string,
	colour: string,
) {
	const settings = appFrame(page, "settings");
	await settings
		.getByRole("article", { name: from })
		.first()
		.getByRole("button", { name: /^Edit/ })
		.click();
	const dialog = page.getByRole("dialog", { name: /^Edit / });
	await dialog.getByLabel("Name", { exact: true }).fill(name);
	if (colour.startsWith("#")) await pickOwn(dialog, colour);
	// the input sits under its swatch: the keyboard picks it on both devices
	else await dialog.getByRole("radio", { name: colour }).press("Space");
	await dialog.getByRole("button", { name: "Save" }).click();
	await expect(dialog).toHaveCount(0);
	await expect(settings.getByRole("article", { name })).toBeVisible();
}

test("renames and colours this server and a box, colours a machine, and draws the colours round terminals", async ({
	page,
	server,
}) => {
	test.setTimeout(120_000);
	const phone = test.info().project.name === "phone";
	await firstRunSetup(page, server);

	await gotoApp(page, "/settings/boxes");
	await edit(page, /^(?!box-2)/, "Attic", SERVER_OWN);
	await edit(page, "box-2", "Shed", "Violet");

	// the shell names this server by its new name
	await gotoApp(page, "/home");
	await expect(
		page.getByRole("region", { name: "System status" }),
	).toContainText("Attic");
	if (!phone)
		await expect(
			page.getByRole("status", { name: "Host Attic" }),
		).toBeVisible();

	// the machine's own colour
	await gotoApp(page, `/machines/${VM}`);
	const machines = appFrame(page, "machines");
	if (phone)
		await machines
			.getByRole("button", { name: `Change the colour of ${VM}` })
			.click();
	const field = phone ? page.getByRole("dialog") : machines;
	await pickOwn(field, MACHINE_OWN);
	if (phone) await field.getByRole("button", { name: "Save" }).click();
	// the header's tile, and the chip of its box beside the machine's facts
	await expect(machines.locator(".hero-lead .bx-tile")).toHaveCSS(
		"border-top-color",
		MACHINE_OWN_RGB,
	);
	await expect(machines.locator(".mch-on")).toContainText("Attic");

	// a pressed filter chip is inverted: the dot keeps a ring of the page round it, so its colour is still seen
	await gotoApp(page, "/machines");
	const chip = machines.getByRole("button", { name: /^Shed/ });
	await chip.click();
	await expect(chip.locator(".bx-dot")).toHaveCSS(
		"box-shadow",
		"rgb(0, 0, 0) 0px 0px 0px 2px",
	);

	// desktop: the open tab, 2 px all round; phone: round the session's name at the top
	const marked = phone
		? page.getByRole("button", { name: "Switch session" })
		: page.locator(".trm-tab.is-active");
	for (const [target, rgb] of [
		["Attic", SERVER_OWN_RGB],
		["Shed", VIOLET_RGB],
	] as const) {
		await page.goto("/terminal/new");
		// the row, as a finger or a pointer does: the options' buttons stay over the end of the list, and a row under
		// them is scrolled up first
		const radio = page.getByRole("radio", { name: new RegExp(`^${target}`) });
		await page.locator("label.trm-tg").filter({ has: radio }).click();
		await expect(radio).toBeChecked();
		await page.getByLabel("Session name").fill(`on ${target}`);
		await page
			.getByRole("button", { name: /^(Create|Start) session$/ })
			.click();
		await expect(page).toHaveURL(/\/terminal\/[a-z0-9]{10}$/);
		await expect(marked).toContainText(`on ${target}`);
		await expect(marked).toHaveCSS(
			"box-shadow",
			`${rgb} 0px 0px 0px 2px inset`,
		);
		// and the faint frame of the terminal
		await expect(page.locator(".trm-frame")).toHaveCount(1);
	}
});
