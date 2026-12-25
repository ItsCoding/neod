import { hostname } from "node:os";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// "Turn into to-do list" on the mock host: a check list of a page becomes a to-do list that stands where it stood, from the
// block menu on the desktop and from the "Turn into" button (under "More tools") on the phone; Undo gives the list back.
// `NEO_TURN_SHOTS=<folder>` also writes pictures of it there.

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop,notes" },
});

const editor = (page: Page) => page.getByRole("textbox", { name: "Note text" });

async function picture(page: Page, name: string, phone: boolean) {
	const folder = process.env.NEO_TURN_SHOTS;
	if (!folder) return;
	// the name of the machine the test runs on does not belong in a picture
	await page.evaluate((own) => {
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_TEXT,
		);
		for (let n = walker.nextNode(); n; n = walker.nextNode())
			if (n.textContent?.includes(own))
				n.textContent = n.textContent.replaceAll(own, "neo-host");
	}, hostname());
	for (const colorScheme of ["light", "dark"] as const) {
		await page.emulateMedia({ colorScheme });
		await page.screenshot({
			path: `${folder}/m3-turn-${name}-${phone ? "phone" : "desktop"}-${colorScheme}.png`,
		});
	}
}

async function noteWithList(page: Page) {
	await gotoApp(page, "/notes");
	await page.getByRole("button", { name: "New page" }).first().click();
	const dialog = page.getByRole("dialog", { name: "New page" });
	await dialog.getByLabel("Title").fill("Garden");
	const from = page.url();
	await dialog.getByRole("button", { name: "Create" }).click();
	await expect(page).not.toHaveURL(from);
	await expect(editor(page)).toBeFocused();
	await page.keyboard.type("## Before the frost");
	await page.keyboard.press("Enter");
	await page.keyboard.type("[] Lift the dahlias");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Wrap the fig");
	await page.keyboard.press("Enter");
	await page.keyboard.type("Empty the water butt");
	await page.keyboard.press("Enter");
	await page.keyboard.press("Enter");
	await page.keyboard.type("The rest can wait.");
	// the first one is done
	await editor(page).getByRole("checkbox").first().click();
	await expect(editor(page).getByRole("checkbox").first()).toBeChecked();
}

test("a check list becomes a to-do list in its place, and Undo gives it back", async ({
	page,
	server,
	isMobile,
}) => {
	const phone = Boolean(isMobile);
	await firstRunSetup(page, server);
	await noteWithList(page);
	const text = editor(page);
	const line = text.getByText("Wrap the fig");
	const list = text.getByRole("checkbox", { name: "Done: Wrap the fig" });
	await expect(list).toHaveCount(0);

	const open = async () => {
		if (phone) {
			await line.click();
			await page.getByRole("button", { name: "More tools" }).click();
			await page
				.getByRole("toolbar", { name: "More tools" })
				.getByRole("button", { name: "Turn into" })
				.first()
				.click();
		} else {
			// (with the cursor in the line, a right click there is the browser's own menu)
			await text.getByText("The rest can wait.").click();
			await line.click({ button: "right" });
		}
	};
	const entry = page.getByRole("menuitem", {
		name: phone ? "To-do database" : "Turn into to-do list",
	});
	await open();
	await expect(entry).toBeVisible();
	await picture(page, "into", phone);
	/** Chooses the entry; on the phone "More tools" stays open over the page until it is closed. */
	const choose = async () => {
		await entry.click();
		await expect(list).toBeVisible();
		if (phone) await page.keyboard.press("Escape");
		await expect(page.getByRole("toolbar", { name: "More tools" })).toHaveCount(
			0,
		);
	};
	await choose();
	await expect(
		text.getByRole("checkbox", { name: "Done: Lift the dahlias" }),
	).toBeHidden();
	await expect(
		page.getByText("Made the to-do list “Before the frost”"),
	).toBeVisible();
	await expect(text.getByText("The rest can wait.")).toBeVisible();
	await picture(page, "after", phone);

	// the message's own Undo, not the toolbar's
	await page
		.getByText("Made the to-do list “Before the frost”")
		.locator("..")
		.getByRole("button", { name: "Undo" })
		.click();
	await expect(list).toHaveCount(0);
	await expect(text.getByRole("checkbox")).toHaveCount(3);
	await expect(text.getByRole("checkbox").first()).toBeChecked();
	await expect(line).toBeVisible();

	// again, and it stays after the page is loaded anew
	await open();
	await choose();
	await page.reload();
	await expect(list).toBeVisible();
	await expect(text.getByText("The rest can wait.")).toBeVisible();
});
