import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The speed test on the mock host: the real server (router, service, tables) with the fake engine, which answers in about ten
// seconds and sends no packet out of the machine. Network > Speed runs a test and lists it; Network > Automation holds the
// schedule.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,desktop,activity",
	},
});

const RUN = { timeout: 30_000 };

test("Run now shows the progress, then the numbers and a row in the table of runs", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/speed");
	const frame = appFrame(page, "network");
	await expect(frame.getByText(/^(last run|No test yet)/)).toBeVisible(RUN);

	// a scheduled run may already be going (a fresh host is due at once); Run now then has nothing to start
	const runNow = frame.getByRole("button", { name: "Run now" });
	if (await runNow.isEnabled()) await runNow.click();
	await expect(frame.getByRole("status").getByText(/^Measuring/)).toBeVisible(
		RUN,
	);

	// the numbers arrive with the run and the table gets its row when it ends
	await expect(runNow).toBeEnabled(RUN);
	const download = frame.getByRole("region", { name: "Download" });
	await expect(download.getByText(/^\d+(\.\d)? Mbps$/)).toBeVisible();
	await expect(frame.getByRole("table")).toBeVisible(RUN);
	await expect(frame.getByRole("row")).toHaveCount(2);
	await expect(
		frame.getByRole("row").nth(1).getByText("Ok", { exact: true }),
	).toBeVisible();
	await expect(frame.getByLabel(/^Streaming: \d of 5$/)).toBeVisible();
});

test("Network > Automation shows the schedule and saves a new one", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await gotoApp(page, "/network/automation");
	await expect(page.getByText("Currently every 6 hours")).toBeVisible(RUN);
	const input = page.getByLabel("Run a test every");
	await expect(input).toHaveValue("6");
	await input.fill("10");
	await page.getByLabel("Unit").selectOption("minutes");
	await expect(
		page.getByText("Choose between 15 minutes and 30 days"),
	).toBeVisible();
	// Save stays focusable and says why it cannot be used
	// (the Discovery card below has a Save of its own: this one is the one in the speed test's form)
	const save = page
		.locator("form")
		.filter({ has: input })
		.getByRole("button", { name: "Save" });
	await expect(save).toHaveAttribute("aria-disabled", "true");

	await input.fill("1");
	await page.getByLabel("Unit").selectOption("hours");
	await save.click();
	await expect(page.getByText("Currently every hour")).toBeVisible();
});

test("the old Activity address /activity/speed lands on the Speed page of the Network app", async ({
	page,
	server,
}) => {
	await firstRunSetup(page, server);
	await page.goto("/activity/speed");
	const frame = appFrame(page, "network");
	await expect(frame.getByText(/^(last run|No test yet)/)).toBeVisible(RUN);
});
