import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

test("editing the compose file and deploying makes a new revision", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/vaultwarden/compose");
	const editor = page.getByRole("textbox", {
		name: /\/stacks\/vaultwarden\/compose\.yaml$/,
	});
	await expect(editor).toHaveValue(/vaultwarden\/server:1\.32\.5/);
	const text = await editor.inputValue();
	await editor.fill(text.replace("- 80\n", "- 8080\n"));

	// The changes view shows the one-line difference before anything is deployed.
	await page.getByRole("button", { name: /Changes/ }).click();
	await expect(page.getByText("Changes vs deployed")).toBeVisible();
	await expect(page.getByText("Not deployed yet")).toBeVisible();

	await page
		.getByRole("button", { name: "Deploy", exact: true })
		.first()
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: /^Deploy/ }).click();
	await expect(dialog.getByText(/Deployed as r3/)).toBeVisible({
		timeout: 30_000,
	});
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();

	// The history lists the new revision, and a reload keeps it.
	// (the phone resumes an app at its root after a reload: open the screen again)
	await gotoApp(page, "/docker/vaultwarden/compose");
	await page.getByRole("button", { name: /History/ }).click();
	await expect(page.getByText("r3").first()).toBeVisible();
});

test("environment: add a secret, reveal it, delete it", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/jellyfin/env");
	await expect(page.getByText("TZ", { exact: true }).first()).toBeVisible();
	await expect(page.getByText("Europe/Berlin").first()).toBeVisible();
	// The secret is masked.
	await expect(page.getByText("s3cret-admin-token")).toHaveCount(0);

	await page.getByRole("button", { name: "Add variable" }).first().click();
	await page.getByLabel("Name", { exact: true }).fill("API_TOKEN");
	await page.getByLabel("Value", { exact: true }).fill("abc123");
	await page
		.getByRole("dialog")
		.getByRole("button", { name: "Add variable" })
		.click();
	await expect(page.getByText("API_TOKEN").first()).toBeVisible();
	await expect(page.getByText("Applies on redeploy")).toBeVisible();

	// The phone's list has one menu per variable; the desktop table has a button per action.
	const phone = test.info().project.name === "phone";
	const kebab = async (item: RegExp) => {
		await page.getByRole("button", { name: "Actions for API_TOKEN" }).click();
		await page
			.getByRole("menuitem", { name: item })
			.or(page.getByRole("button", { name: item }))
			.first()
			.click();
	};
	if (phone) await kebab(/Reveal value/);
	else
		await page
			.getByRole("button", { name: "Reveal API_TOKEN" })
			.first()
			.click();
	await expect(page.getByText("abc123")).toBeVisible();

	if (phone) await kebab(/^Delete/);
	else
		await page
			.getByRole("button", { name: "Delete API_TOKEN" })
			.first()
			.click();
	await page
		.getByRole("dialog")
		.getByRole("button", { name: /Delete|Remove/ })
		.click();
	await expect(page.getByText("API_TOKEN")).toHaveCount(0);
});

test("logs: the tracker crash loop shows its error lines and the search narrows them", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/tracker/logs");
	const log = page.getByRole("log", { name: "Log output" });
	await expect(log).toContainText("ECONNREFUSED db:5432", { timeout: 15_000 });
	await page.getByRole("searchbox", { name: "Search logs" }).fill("starting");
	await expect(log).toContainText("tracker 0.8.2 starting");
	await expect(log).not.toContainText("ECONNREFUSED");
});

test("logs: one chip per container, the lines carry the container name, a modifier click keeps one", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/tracker/logs");
	const log = page.getByRole("log", { name: "Log output" });
	await expect(log).toContainText("ECONNREFUSED db:5432", { timeout: 15_000 });
	const chips = page.getByRole("group", { name: "Containers" });
	await expect(
		chips.getByRole("button", { name: "tracker-app-1" }),
	).toBeVisible();
	await expect(
		log.locator(".dkr-ll .c", { hasText: "tracker-app-1" }).first(),
	).toBeVisible();

	// A modifier click keeps only that container; All brings the rest back.
	await chips
		.getByRole("button", { name: "tracker-app-1" })
		.click({ modifiers: ["Shift"] });
	await expect(
		chips.getByRole("button", { name: "tracker-app-1" }),
	).toHaveAttribute("aria-pressed", "true");
	await expect(
		chips.getByRole("button", { name: "tracker-cache-1" }),
	).toHaveAttribute("aria-pressed", "false");
	await chips.getByRole("button", { name: "All", exact: true }).click();
	await expect(
		chips.getByRole("button", { name: "All", exact: true }),
	).toHaveAttribute("aria-pressed", "true");
});

test("storage and settings tabs render the stack's data", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/jellyfin/storage");
	await expect(page.getByText("jellyfin_config").first()).toBeVisible();
	await gotoApp(page, "/docker/jellyfin/settings");
	await expect(
		page.getByRole("heading", { name: "jellyfin", level: 1 }),
	).toBeVisible();
	await expect(page.getByLabel("Description")).toHaveValue("Media server");
});
