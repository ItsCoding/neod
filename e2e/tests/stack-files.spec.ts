import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { wizardSteps } from "../fixtures/docker.ts";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";
import { storeZip } from "../support/zip.ts";

// A stack's own files, on the mock host: the Files tab, zip extraction, one snapshot per deploy and the restore on a
// rollback. The mock host does not run a Dockerfile, so the content is checked on disk and in the browser.
// E2E_STACKS_IN_FILES puts the stacks folder where the Files app shows /srv/stacks.

test.use({
	serverEnv: { NEO_FEATURES: DOCKER_ONLY, E2E_STACKS_IN_FILES: "1" },
});

const NAME = "filesdemo";

const row = (page: Page, name: string) =>
	page.getByRole("row", { name, exact: true });

/**
 * The wizard's inline stack with its starter compose file; its first deploy is r1 and has no files yet. (The stack does
 * not `build: .`: in this harness the test folder holds neo's database, so the compose check treats every folder in it
 * as neo's own and refuses it as a build context. The mock host would not run the Dockerfile anyway.)
 */
async function createStack(page: Page) {
	await gotoApp(page, "/docker/new");
	await expect(wizardSteps(page)).toBeVisible();
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByLabel("Stack name").fill(NAME);
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(page.getByText("Review and deploy")).toBeVisible();
	await page.getByRole("button", { name: "Deploy stack" }).click();
	await expect(
		appFrame(page, "docker").getByRole("heading", { name: NAME, level: 1 }),
	).toBeVisible({ timeout: 30_000 });
}

/** The banner's Redeploy, then the dialog's: waits for the deploy to finish and closes the dialog. */
async function redeployFromBanner(page: Page, rev: number) {
	await page
		.getByRole("status")
		.getByRole("button", { name: "Redeploy" })
		.click();
	const dialog = page.getByRole("dialog");
	await dialog.getByRole("button", { name: "Redeploy", exact: true }).click();
	await expect(dialog.getByText(`Deployed as r${rev}`)).toBeVisible({
		timeout: 40_000,
	});
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();
	await expect(dialog).toBeHidden();
}

test("an inline stack keeps its files: upload and extract, snapshot per deploy, change list, rollback", async ({
	page,
	server,
}) => {
	test.setTimeout(180_000);
	const folder = join(server.filesDir, "srv", "stacks", NAME);
	const onDisk = (file: string) => readFileSync(join(folder, file), "utf8");
	await firstRunSetup(page, server);
	await createStack(page);

	// 1. The Files tab sits between Compose and Environment; compose.yaml is read-only there.
	await gotoApp(page, `/docker/${NAME}/files`);
	await expect(row(page, "compose.yaml")).toBeVisible();
	await row(page, "compose.yaml").dblclick();
	await expect(page.getByRole("link", { name: "Compose tab" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Save" })).toHaveCount(0);
	await page.getByRole("button", { name: "Close the editor" }).click();

	// A Dockerfile through "New file".
	await page.getByRole("button", { name: "New", exact: true }).click();
	// The phone's menu is an action sheet of plain buttons.
	await page
		.getByRole("menuitem", { name: /New file/ })
		.or(page.getByRole("button", { name: /New file/ }))
		.click();
	await page.getByLabel("Name", { exact: true }).fill("Dockerfile");
	await page.getByRole("button", { name: "Create" }).click();
	await page
		.getByLabel("Contents of Dockerfile")
		.fill("FROM scratch\nCOPY app.txt /app.txt\n");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
	await page.getByRole("button", { name: "Close the editor" }).click();

	// 2. A zip with app.txt, extracted next to the Dockerfile; the zip is gone afterwards.
	await page.getByTestId("fb-picker").setInputFiles({
		name: "pack.zip",
		mimeType: "application/zip",
		buffer: storeZip([{ name: "app.txt", text: "version one\n" }]),
	});
	const ask = page.getByRole("dialog", { name: "Extract pack.zip" });
	await expect(ask).toBeVisible();
	await ask.getByRole("button", { name: "Extract here" }).click();
	await expect(ask.getByText(/Extracted 1 file/)).toBeVisible();
	await ask.getByRole("button", { name: "Done" }).click();
	await expect(row(page, "app.txt")).toBeVisible();
	await expect(row(page, "pack.zip")).toHaveCount(0);
	expect(onDisk("app.txt")).toBe("version one\n");

	// 3. Two files differ from r1: the banner says so, and Redeploy makes r2.
	await expect(
		page.getByText("2 files changed since r1 was deployed"),
	).toBeVisible();
	await redeployFromBanner(page, 2);
	await expect(page.getByText(/files? changed since/)).toHaveCount(0);

	// The Deployments tab lists what r2 changed, with a diff per file.
	await gotoApp(page, `/docker/${NAME}/deployments`);
	await page
		.getByRole("navigation", { name: "Deployments" })
		.getByRole("link")
		.first()
		.click();
	await page.getByRole("button", { name: "Files: 2 changed" }).click();
	await expect(page.getByRole("button", { name: "Dockerfile" })).toBeVisible();
	await page.getByRole("button", { name: "app.txt" }).click();
	const diff = page.getByRole("dialog", { name: "app.txt" });
	await expect(diff.getByText("version one")).toBeVisible();
	await diff.getByRole("button", { name: "Close", exact: true }).last().click();

	// 4. An edit in the tab shows the banner at once; redeploying makes r3 and clears it.
	await gotoApp(page, `/docker/${NAME}/files`);
	await row(page, "app.txt").dblclick();
	await page.getByLabel("Contents of app.txt").fill("version two\n");
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
	await page.getByRole("button", { name: "Close the editor" }).click();
	await expect(
		page.getByText("1 file changed since r2 was deployed"),
	).toBeVisible();
	expect(onDisk("app.txt")).toBe("version two\n");
	await redeployFromBanner(page, 3);
	await expect(page.getByText(/files? changed since/)).toHaveCount(0);

	// 5. Rolling back to r2 lists app.txt under "Will be replaced" and puts r2's content back.
	await gotoApp(page, `/docker/${NAME}`);
	await page
		.locator(".dkr-tl li")
		.filter({ has: page.locator(".rev", { hasText: /^r2$/ }) })
		.getByRole("button", { name: "Rollback to this" })
		.click();
	const rollback = page.getByRole("dialog", { name: "Roll back to r2" });
	const replaced = rollback
		.getByText("Will be replaced", { exact: true })
		.locator("xpath=ancestor::section");
	await expect(replaced.getByText("app.txt")).toBeVisible();
	await expect(replaced.getByText("Dockerfile")).toHaveCount(0);
	await rollback.getByRole("button", { name: "Roll back and deploy" }).click();
	await expect(rollback.getByText(`${NAME} is running r2`)).toBeVisible({
		timeout: 40_000,
	});
	expect(onDisk("app.txt")).toBe("version one\n");
	await rollback
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();
	await gotoApp(page, `/docker/${NAME}/files`);
	await row(page, "app.txt").dblclick();
	await expect(page.getByLabel("Contents of app.txt")).toHaveValue(
		"version one\n",
	);
});

test("a git stack's files are read-only", async ({ page, server }) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/tracker/files");
	await expect(
		page.getByText(
			"Files come from the repository and are replaced on each deploy.",
		),
	).toBeVisible();
	await expect(page.getByRole("button", { name: "Upload" })).toHaveCount(0);
	await expect(
		page.getByRole("button", { name: "New", exact: true }),
	).toHaveCount(0);
});
