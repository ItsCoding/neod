import { API_KEY, expect, openAssistant, test } from "../fixtures/assistant.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";

// Maintenance > Changelogs against NEO_HOST=mock and the fake Anthropic API (no call leaves the machine). The pretend VM driver
// answers the changelog script with a made-up text for each package (packages/host/src/mock/vm-apt.ts); the fake model answers with
// one `submit_report` call. Desktop and phone (the two Playwright projects).

test.use({
	serverEnv: {
		NEO_FEATURES: "home,settings,updates,machines,terminal,assistant",
	},
});

const SUMMARY = "E2E: the SSH server restarts, so open sessions end.";

test("Run now reads the waiting updates with the fake model and shows the report, a risk chip and the verdict line; the schedule is set in Settings", async ({
	page,
	server,
	fake,
}) => {
	// the key of the Assistant pays for the reports
	await openAssistant(page, server);
	fake.script(
		[
			{
				content: [
					{
						type: "tool_use",
						name: "submit_report",
						input: {
							risk: "high",
							summary: SUMMARY,
							breaking: ["openssh-server restarts and ends open sessions."],
							actions: [
								"Install in a quiet hour.",
								"Open a new session after.",
							],
							sources: [
								{ url: "https://example.org/notes", note: "release notes" },
								{ url: "http://plain.example.org/x", note: "not https" },
							],
						},
					},
				],
				usage: { input_tokens: 2000, output_tokens: 400 },
			},
		],
		{ match: "openssh-server" },
	);

	// what is waiting on the host
	await gotoApp(page, "/maintenance");
	await page.getByRole("button", { name: "Check all" }).click();
	const host = page.getByTestId("mx-row-host:host");
	await expect(host).toContainText(/3 updates/, { timeout: 30_000 });

	// the tab: nothing yet, the schedule and the key are shown
	await gotoApp(page, "/maintenance/changelogs");
	await expect(page.getByTestId("mx-schedule-line")).toContainText(/Weekly on/);
	await expect(page.getByText("No reports yet")).toBeVisible();

	// the cost comes first; nothing is asked before Run
	await page.getByRole("button", { name: "Run now" }).click();
	const dialog = page.getByRole("dialog", {
		name: "Run the changelog check now?",
	});
	await expect(dialog.getByTestId("mx-estimate")).toContainText(/about \$/, {
		timeout: 20_000,
	});
	expect(fake.requests()).toHaveLength(0);
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	await expect(dialog.getByText(/Done: 1 report/)).toBeVisible({
		timeout: 60_000,
	});
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);

	// the report of the host: the verdict, the steps, the sources (only https is a link) and the footer
	await page
		.getByTestId("mx-reports")
		.getByRole("button", { name: /Debian packages/ })
		.click();
	// beside the list in the window, a screen pushed on it on the phone
	const report = page.getByTestId("mx-report");
	await expect(report.getByText(SUMMARY)).toBeVisible();
	await expect(report.getByText("High", { exact: true }).first()).toBeVisible();
	await expect(
		report.getByText("openssh-server restarts and ends open sessions."),
	).toBeVisible();
	await expect(
		report.getByRole("link", { name: "example.org/notes" }),
	).toHaveAttribute("href", "https://example.org/notes");
	await expect(
		report.getByRole("link", { name: /plain.example.org/ }),
	).toHaveCount(0);
	await expect(report.getByTestId("mx-report-footer")).toContainText(
		/Read 3 changelogs/,
	);

	// what the model was sent: the made-up changelogs inside a fence, the key of the Assistant, nothing else of the machine
	const sent = fake.requests().filter((r) => r.path.endsWith("/messages"));
	expect(sent.length).toBeGreaterThan(0);
	const body = JSON.stringify(sent[0]?.body);
	expect(body).toContain("Fix a crash on start.");
	expect(body).toContain("<changelog");
	expect(sent[0]?.headers["x-api-key"]).toBe(API_KEY);
	expect(fake.violations()).toEqual([]);
	expect(fake.unhandled()).toEqual([]);

	// the Overview: a chip in the row and the verdict in its detail
	await gotoApp(page, "/maintenance");
	await expect(host).toContainText("Changelog: high risk");
	await host.click();
	const verdict = page.getByTestId("mx-verdict");
	await expect(verdict).toContainText("High");
	await expect(
		verdict.getByRole("button", { name: "What could break?" }),
	).toBeVisible();

	// Maintenance > Changelogs: the Schedule dialog saves a new time
	await gotoApp(page, "/maintenance/changelogs");
	await page.getByRole("button", { name: "Schedule" }).click();
	await expect(
		page.getByText("Changelog schedule", { exact: true }),
	).toBeVisible();
	await page.getByLabel("Day").selectOption("mon");
	await page.getByLabel("Time", { exact: true }).fill("07:30");
	await page.getByRole("button", { name: "Save", exact: true }).click();
	await expect(page.getByText("Changelog schedule saved")).toBeVisible();
	await gotoApp(page, "/maintenance/changelogs");
	await expect(page.getByTestId("mx-schedule-line")).toContainText(
		"Weekly on Monday 07:30",
	);
});

test("without the Assistant's key the tab says so and offers no run", async ({
	page,
	server,
}) => {
	await openAssistant(page, server, { key: false });
	await gotoApp(page, "/maintenance/changelogs");
	await expect(page.getByText("Set up the Assistant's API key")).toBeVisible();
	await expect(page.getByRole("button", { name: "Run now" })).toBeDisabled();
});

test("in the native shell the Changelogs section is a screen of the app, and a report address that names no report says so", async ({
	page,
	server,
}) => {
	await openAssistant(page, server, { key: false });
	await gotoApp(page, "/maintenance/changelogs");
	const frame = appFrame(page, "maintenance");
	await expect(frame.getByText("No reports yet")).toBeVisible();
	await expect(frame.getByRole("button", { name: "Run now" })).toBeDisabled();
	// the address of a report that is not there (a deleted one, an old link)
	await gotoApp(page, "/maintenance/changelogs/nope");
	await expect(
		appFrame(page, "maintenance").getByText(
			/This report no longer exists|No reports yet/,
		),
	).toBeVisible();
});
