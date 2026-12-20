import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY } });

test("the wizard deploys an inline stack and opens it running", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	await expect(
		// the title is the window's (the phone's navigation bar); the page has the steps
		appFrame(page, "docker")
			.getByRole("list", { name: "Progress" })
			.or(appFrame(page, "docker").getByText("Step 1 of 5"))
			.filter({ visible: true }),
	).toBeVisible();

	// Source: the starter file is there. Details: a taken name is refused.
	await page.getByRole("button", { name: /Continue/ }).click();
	const name = page.getByLabel("Stack name");
	await name.fill("jellyfin");
	await expect(page.getByText(/already exists/)).toBeVisible();
	await name.fill("hello");
	await page.getByRole("button", { name: /Continue/ }).click();
	// Environment, then Publishing (private by default), then Review.
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(page.getByText("Review and deploy")).toBeVisible();
	await page.getByRole("button", { name: "Deploy stack" }).click();

	// The deploy job runs, then the stack opens.
	await expect(
		page.getByRole("heading", { name: "hello", level: 1 }),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.getByText("Running").first()).toBeVisible();

	// It is in the list too, and survives a reload.
	await gotoApp(page, "/docker");
	await expect(
		page
			.getByRole("row", { name: /hello/ })
			.or(page.locator("article", { hasText: "hello" })),
	).toContainText("Running");
});

test("the wizard refuses a compose file with errors before deploying", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	const editor = page.getByRole("textbox", { name: /compose/i }).first();
	// Continue only judges the server's check once it has answered.
	const checked = page.waitForResponse(
		(r) =>
			r.url().includes("stacks.compose.validate") &&
			(r.request().postData() ?? "").includes("bad"),
	);
	await editor.fill("services: {\n\tbad: 1\n");
	await expect(page.getByText(/^1 error/)).toBeVisible();
	await checked;
	await page.getByRole("button", { name: /Continue/ }).click();
	await expect(page.getByText(/Fix 1 error/)).toBeVisible();
	// Still on the source step: the name field of Details is not shown.
	await expect(page.getByLabel("Stack name")).toHaveCount(0);
});
