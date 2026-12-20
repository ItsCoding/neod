import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

test("wizard creates a linux machine from an ISO and lands on its page", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/new");
	const frame = appFrame(page, "machines");

	const next = frame.getByRole("button", { name: "Next" });
	// Source: Install from an ISO is the default, with the first library image picked.
	await expect(frame.getByText("Installation image")).toBeVisible();
	await next.click();
	// Guest OS: Linux is the default.
	await next.click();
	// Hardware: the name, with its live check.
	const name = frame.getByLabel("Name", { exact: true });
	await name.fill("dev-debian-01");
	await expect(frame.getByText(/already exists/)).toBeVisible();
	await name.fill("e2e-linux");
	await expect(frame.getByText(/already exists/)).toHaveCount(0);
	await next.click();
	// Disk, Network.
	await next.click();
	await next.click();
	// Review.
	await expect(frame.getByText("e2e-linux").first()).toBeVisible();
	await frame.getByRole("button", { name: "Create machine" }).click();

	// The job's steps are shown, then the page of the new machine takes the place of the wizard in the same window.
	await expect(
		frame.getByRole("heading", { level: 1, name: "e2e-linux" }),
	).toBeVisible({ timeout: 30_000 });
	await expect(page.locator('[data-app-frame="machines"]')).toHaveCount(1);
	// The list has it.
	await gotoApp(page, "/machines");
	await expect(
		appFrame(page, "machines")
			.getByRole("row", { name: /e2e-linux/ })
			.or(
				appFrame(page, "machines").locator("article", { hasText: "e2e-linux" }),
			),
	).toBeVisible();
});

test("creating a machine changes the capacity in the sidebar without a reload", async ({
	isMobile,
	page,
	server,
}) => {
	test.skip(isMobile, "the capacity sidebar is a desktop view");
	await firstRunSetup(page, server);
	await gotoApp(page, "/machines/new");
	const frame = appFrame(page, "machines");
	const assigned = async () => {
		const text = await frame
			.locator(".mch-navcap")
			.getByText(/^\d+ \/ \d+$/)
			.first()
			.innerText();
		return Number(text.split("/")[0]);
	};
	await expect(frame.locator(".mch-navcap")).toBeVisible();
	const before = await assigned();

	const next = frame.getByRole("button", { name: "Next" });
	await next.click();
	await next.click();
	await frame.getByLabel("Name", { exact: true }).fill("e2e-capacity");
	await next.click();
	await next.click();
	await next.click();
	await frame.getByRole("button", { name: "Create machine" }).click();
	await expect(
		frame.getByRole("heading", { level: 1, name: "e2e-capacity" }),
	).toBeVisible({ timeout: 30_000 });

	// the new machine's threads are counted, and nothing reloaded the page
	await expect.poll(assigned, { timeout: 15_000 }).toBeGreaterThan(before);
});
