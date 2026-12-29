import { dataDisk } from "../fixtures/data-disk.ts";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// An app's data on a data disk, on the mock host: the wizard asks for the disk, the Storage tab says where the data lies, moves it and
// deletes the old copy. The data disk is set up over the API.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,docker,settings,settings.storage,desktop",
		// the app has a folder of its own, which may not lie in neod's data folder
		E2E_STACKS_OUTSIDE: "1",
	},
});

const COMPOSE =
	"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - db:/db\n      - ./files:/files\n      - /srv/films:/films:ro\nvolumes:\n  db: {}\n";

test("an app is made with its data on a data disk, moved to the system disk, and its old copy deleted", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await dataDisk(page);
	const frame = appFrame(page, "docker");
	await gotoApp(page, "/docker/new");
	await frame
		.getByRole("textbox", { name: /compose/i })
		.first()
		.fill(COMPOSE);
	const next = frame.getByRole("button", { name: /Continue|Skip/ });
	await next.click();
	await frame.getByLabel("Stack name").fill("notes");
	await frame
		.getByLabel("Keep the app's data on")
		.selectOption({ value: "disk1" });
	await next.click();
	await next.click();
	await next.click();
	await frame.getByRole("button", { name: "Deploy stack" }).click();
	await expect(
		frame.getByRole("heading", { name: "notes", level: 1 }),
	).toBeVisible({ timeout: 30_000 });
	await expect(frame.getByText("Running").first()).toBeVisible();

	// from a container's menu to the same dialog: it says that the whole app is moved
	await gotoApp(page, "/docker/containers");
	await frame.getByRole("button", { name: "Actions for notes-web-1" }).click();
	const entry = { name: "Move the app's data…" };
	await page
		.getByRole("menuitem", entry)
		.or(page.getByRole("link", entry))
		.click();
	const dialog = page.getByRole("dialog", { name: "Move data" });
	await expect(dialog).toContainText("the data of the whole app");
	await expect(dialog).toContainText("It is on Archive now");
	await dialog.locator("summary").click();
	await expect(dialog.getByText("/srv/films")).toBeVisible();
	const box = await dialog.boundingBox();
	expect(box?.width ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(
		page.viewportSize()?.width ?? 0,
	);
	await dialog.getByText("Stop notes for this").click();
	await dialog.getByRole("button", { name: "Move data" }).click();
	await expect(dialog.getByText("The data was moved")).toBeVisible({
		timeout: 60_000,
	});
	await dialog.getByRole("button", { name: "Done" }).click();

	const card = frame.locator(".card", { hasText: "This app's data" }).first();
	await expect(card).toContainText("System disk");
	await expect(card.getByText("Old copy of db")).toBeVisible();
	// the list below says so too, without a reload
	await expect(frame.getByText(/^on System disk/).first()).toBeVisible();
	await expect(frame.getByText(/^on Archive/)).toHaveCount(0);
	await card
		.getByRole("button", { name: "Delete the old copy of db", exact: true })
		.click();
	await expect(page.getByRole("dialog")).toContainText(
		"Its old copy on Archive",
	);
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Delete the old copy" })
		.click();
	await expect(card.getByText("Old copy of db")).toHaveCount(0);
	await expect(card.getByText("Old copy of ./files")).toBeVisible();
	await expect(frame.getByText("Running").first()).toBeVisible();

	// the app goes, and its old copy with its data: the dialog names it first
	await frame.getByRole("button", { name: "More actions for notes" }).click();
	const remove = { name: "Delete stack…" };
	await page
		.getByRole("menuitem", remove)
		.or(page.getByRole("button", remove))
		.click();
	const last = page.getByRole("dialog", { name: "Delete notes?" });
	await expect(last.getByText(/Its old copies are kept\./)).toBeVisible();
	await expect(last.getByRole("listitem")).toContainText("./files");
	await expect(last.getByRole("listitem")).toContainText("on Archive");
	await last.getByText("Also delete its volumes").click();
	await expect(last.getByText(/Its old copies are deleted too/)).toBeVisible();
	await last.getByLabel(/Type/).fill("notes");
	await last.getByRole("button", { name: "Delete stack" }).click();
	await expect(last).toHaveCount(0, { timeout: 60_000 });
	await gotoApp(page, "/docker/volumes");
	await expect(frame.getByText(/of notes|deleted app notes/)).toHaveCount(0);
});
