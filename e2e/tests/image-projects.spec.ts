import type { Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// Image projects on the mock host: a project made under Docker > Images, a two-file build context written in its Files
// tab, a build, a stack that runs `local/hello:latest`, a second build and the redeploy of the stack that runs the older
// one. The mock host fakes the build (its image id follows the files of the context), so what the test shows is
// neo's side: the folder, the queue, the tags, the badge and the redeploy.
// E2E_STACKS_IN_FILES puts the stacks folder (and with it `.images`) where the Files app shows /srv/stacks. The image
// build is not a compose build, so the harness folder layout (neo.db's folder makes compose build contexts refused) does
// not matter here, and the stack uses the image by name.

test.use({
	serverEnv: { NEO_FEATURES: DOCKER_ONLY, E2E_STACKS_IN_FILES: "1" },
});

const row = (page: Page, name: string) =>
	page.getByRole("row", { name, exact: true });

/** "New" -> "New file" -> the name; the editor opens on the new file. */
async function newFile(page: Page, name: string) {
	await page.getByRole("button", { name: "New", exact: true }).click();
	// The phone's menu is an action sheet of plain buttons.
	await page
		.getByRole("menuitem", { name: /New file/ })
		.or(page.getByRole("button", { name: /New file/ }))
		.click();
	await page.getByLabel("Name", { exact: true }).fill(name);
	await page.getByRole("button", { name: "Create" }).click();
}

async function saveAndClose(page: Page, file: string, text: string) {
	await page.getByLabel(`Contents of ${file}`).fill(text);
	await page.getByRole("button", { name: "Save" }).click();
	await expect(page.getByRole("button", { name: "Save" })).toBeDisabled();
	await page.getByRole("button", { name: "Close the editor" }).click();
}

/** The Builds tab: Build, and the row of build `number` is done. */
async function build(page: Page, number: number) {
	await page.getByRole("tab", { name: "Builds" }).click();
	await page.getByRole("button", { name: "Build", exact: true }).click();
	await expect(
		page.getByRole("row", { name: new RegExp(`#${number}\\b`) }),
	).toContainText("Succeeded", { timeout: 60_000 });
}

test("an image project: build, use the image in a stack, rebuild, redeploy the stack", async ({
	page,
	server,
}) => {
	test.setTimeout(240_000);
	await firstRunSetup(page, server);

	// 1. From Dockerfile creates the project and opens its Files tab with the starter Dockerfile.
	await gotoApp(page, "/docker/images");
	// (the title bar or the phone's navigation bar has the same action; the page's own button comes last)
	await appFrame(page, "docker")
		.getByRole("button", { name: "From Dockerfile" })
		.last()
		.click();
	const create = page.getByRole("dialog", { name: "From Dockerfile" });
	await create.getByLabel("Name").fill("hello");
	await create.getByRole("button", { name: "Create" }).click();
	// the project opens in the same window, on its Files tab
	await expect(
		appFrame(page, "docker").getByRole("heading", { name: "hello", level: 1 }),
	).toBeVisible();
	await expect(row(page, "Dockerfile")).toBeVisible();

	// 2. A two-file build context: the Dockerfile and msg.txt.
	await row(page, "Dockerfile").dblclick();
	await saveAndClose(
		page,
		"Dockerfile",
		"FROM debian:13-slim\nCOPY msg.txt /msg.txt\n",
	);
	await newFile(page, "msg.txt");
	await saveAndClose(page, "msg.txt", "one\n");
	await expect(row(page, "msg.txt")).toBeVisible();

	// 3. Build #1 succeeds and is the latest.
	await build(page, 1);
	const first = page.getByRole("row", { name: /#1\b/ });
	await expect(first.getByText("latest", { exact: true })).toBeVisible();
	await expect(page.getByText("local/hello:latest").first()).toBeVisible();

	// 4. A stack that runs local/hello:latest (an inline stack from the wizard's compose editor).
	await gotoApp(page, "/docker/new");
	const editor = page.getByRole("textbox", { name: /compose/i }).first();
	const checked = page.waitForResponse(
		(r) =>
			r.url().includes("stacks.compose.validate") &&
			(r.request().postData() ?? "").includes("local/hello"),
	);
	await editor.fill(
		"services:\n  web:\n    image: local/hello:latest\n    command: sleep 3600\n",
	);
	await checked;
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByLabel("Stack name").fill("shop");
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(page.getByText("Review and deploy")).toBeVisible();
	await page.getByRole("button", { name: "Deploy stack" }).click();
	await expect(
		appFrame(page, "docker").getByRole("heading", { name: "shop", level: 1 }),
	).toBeVisible({ timeout: 40_000 });
	await expect(page.getByText("Running").first()).toBeVisible();

	// Nothing is stale yet.
	await gotoApp(page, "/docker/images/hello/builds");
	await expect(page.getByText(/older build/)).toHaveCount(0);
	await expect(page.getByText(/Newer local build available/)).toHaveCount(0);

	// 5. msg.txt changes, build #2 is the latest and the stack runs the older build.
	await gotoApp(page, "/docker/images/hello/files");
	await row(page, "msg.txt").dblclick();
	await saveAndClose(page, "msg.txt", "two\n");
	await build(page, 2);
	await expect(
		page
			.getByRole("row", { name: /#2\b/ })
			.getByText("latest", { exact: true }),
	).toBeVisible();
	await expect(
		page
			.getByRole("row", { name: /#1\b/ })
			.getByText("latest", { exact: true }),
	).toHaveCount(0);
	await expect(page.getByText("1 stack runs an older build")).toBeVisible({
		timeout: 20_000,
	});
	await gotoApp(page, "/docker/images");
	await expect(
		page.getByText("Newer local build available for local/hello"),
	).toBeVisible();
	await gotoApp(page, "/docker");
	await expect(page.getByText(/Newer local build available/)).toBeVisible();

	// 6. Redeploy 1 stack: the dialog deploys shop and the badges are gone.
	await gotoApp(page, "/docker/images/hello/builds");
	await page.getByRole("button", { name: "Redeploy 1 stack" }).click();
	const dialog = page.getByRole("dialog", { name: /Redeploy 1 stack/ });
	await dialog.getByRole("button", { name: "Redeploy", exact: true }).click();
	await expect(dialog.getByText("Redeployed")).toBeVisible({ timeout: 90_000 });
	await dialog
		.getByRole("button", { name: "Close", exact: true })
		.last()
		.click();
	await expect(page.getByText("1 stack runs an older build")).toHaveCount(0, {
		timeout: 20_000,
	});
	await gotoApp(page, "/docker/images");
	await expect(page.getByText(/Newer local build available/)).toHaveCount(0);

	// 7. Deleting the project while the stack runs its image is refused, and the refusal names the stack.
	await gotoApp(page, "/docker/images/hello/settings");
	await page.getByRole("button", { name: "Delete project…" }).click();
	const del = page.getByRole("dialog", { name: "Delete hello?" });
	await del.getByLabel(/Type/).fill("hello");
	await del.getByRole("button", { name: "Delete project" }).click();
	await expect(del.getByRole("alert")).toContainText("shop");
});
