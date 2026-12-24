import type { Page } from "@playwright/test";
import { DOCKER_ONLY, expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The stacks of a second box on the mock host (`NEO_MOCK_BOX=1`: "box-2", its agent inside the dev server with a mock Docker of
// its own). Both projects (desktop and phone) run every test.
test.use({ serverEnv: { NEO_FEATURES: DOCKER_ONLY, NEO_MOCK_BOX: "1" } });

/** Nothing of the page is wider than the window (390 px on the phone). */
async function fitsTheWindow(page: Page) {
	await expect
		.poll(() =>
			page.evaluate(
				() =>
					document.documentElement.scrollWidth -
					document.documentElement.clientWidth,
			),
		)
		.toBeLessThanOrEqual(0);
}

test("a stack is made on box-2, runs there and carries its box everywhere", async ({
	page,
	server,
}) => {
	test.setTimeout(120_000);
	await firstRunSetup(page, server);
	await gotoApp(page, "/docker/new");
	const docker = appFrame(page, "docker");
	const go = () =>
		docker.getByRole("button", { name: "Continue", exact: true }).click();

	// the second box is known: the wizard has the Where step
	await expect(docker.getByText("Step 1 of 6")).toBeAttached({
		timeout: 20_000,
	});
	await go();
	await expect(
		docker.getByRole("heading", { name: "Where should it run?" }),
	).toBeVisible();
	const far = docker.locator(".bx-wcard", { hasText: "box-2" });
	await expect(far).toContainText("Apps on box-2 are not backed up yet.");
	await expect(far).toContainText("Fits.");
	await far.click();
	await fitsTheWindow(page);
	await go();
	await docker.getByLabel(/Stack name/).fill("shelf");
	await go();
	await go();
	await expect(docker).toContainText(
		"Web addresses for apps on box-2 come in a later version.",
	);
	await go();
	await expect(docker).toContainText("Runs on");
	await docker.getByRole("button", { name: "Deploy stack" }).click();

	// the deploy runs on box-2 and ends on the stack's page
	await expect(page).toHaveURL(/\/docker\/shelf$/, { timeout: 30_000 });
	await expect(docker.getByRole("heading", { level: 1 })).toContainText(
		"shelf",
	);
	await expect(docker.locator(".hero")).toContainText("box-2");
	await expect(docker.locator(".hero")).toContainText("Not backed up");
	await expect(docker.getByRole("tab", { name: "Files" })).toHaveCount(0);
	await expect(docker.getByRole("tab", { name: "Storage" })).toHaveCount(0);
	await fitsTheWindow(page);

	await gotoApp(page, "/docker/shelf/settings");
	await expect(docker).toContainText("Hooks run on");
	await expect(
		docker.getByRole("switch", { name: "Sleep when idle" }),
	).toBeDisabled();
	await fitsTheWindow(page);

	await gotoApp(page, "/docker");
	// a table row on desktop, a card on the phone (the sidebar lists every stack whatever the filter says)
	const listed = (name: string) =>
		docker.locator("tbody tr, article").filter({ hasText: name });
	// with two computers the table still fits a window of the default size
	await expect(listed("jellyfin")).toContainText("Running");
	if (test.info().project.name === "desktop")
		await expect
			.poll(() =>
				docker
					.locator(".tbl-scroll")
					.evaluate((el) => el.scrollWidth - el.clientWidth),
			)
			.toBeLessThanOrEqual(0);
	await docker
		.getByRole("group", { name: "Filter by box" })
		.getByRole("button", { name: /^box-2/ })
		.click();
	await expect(listed("shelf")).toContainText("box-2");
	await expect(listed("shelf")).toContainText("Not backed up");
	await expect(listed("jellyfin")).toHaveCount(0);
	await fitsTheWindow(page);
});
