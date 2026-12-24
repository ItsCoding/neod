import type { Page } from "@playwright/test";
import { connectComputer, type FakeRow } from "../fixtures/memory.ts";
import {
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	test,
} from "../fixtures/mock-server.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import {
	confirmWithPassword,
	firstRunSetupWithNames,
} from "../fixtures/session.ts";

// The Memory app on the mock host: a computer is added with the command and then sends through neod's real receiving routes.
// The search index does not exist yet, so the search's answer is made up here; everything else is the server's.
test.use({
	serverEnv: {
		NEO_FEATURES:
			"home,settings,settings.network,gateway,gateway.lan-dns,desktop,memory",
	},
});

const FILLER: FakeRow[] = Array.from({ length: 40 }, (_, i) => ({
	kind: i % 2 ? "answer" : "message",
	text: `Step ${i + 1} of the layout work.`,
}));
const ROWS: FakeRow[] = [
	...FILLER,
	{ kind: "message", text: "Why is the rounding of the invoice total wrong?" },
	{ kind: "read", text: "", file: "src/total.ts" },
	{ kind: "command", text: "pnpm test total", output: "1 failed" },
	{
		kind: "answer",
		text: "Each line is rounded first: round the sum instead. <script>x()</script>",
	},
	...FILLER,
];

/** neod's answer to the search, made up: one conversation that matches in row 41. */
async function fakeSearch(
	page: Page,
	found: { session: string; project: string; device: string },
) {
	const asked: { url: string; body: string }[] = [];
	await page.route("**/trpc/memory.search*", async (route) => {
		asked.push({
			url: route.request().url(),
			body: route.request().postData() ?? "",
		});
		await route.fulfill({
			json: [
				{
					result: {
						data: {
							rebuilding: false,
							conversations: [
								{
									session: found.session,
									title: "The invoice total is off by a cent",
									project: found.project,
									device: found.device,
									at: Date.now() - 3_600_000,
									best: {
										address: `${found.session}/41`,
										kind: "message",
										text: "Why is the rounding of the invoice total wrong?",
										marks: [[11, 19]],
									},
									more: [],
								},
							],
						},
					},
				},
			],
		});
	});
	return asked;
}

test("add a computer, search, open at the place, Yes to No with delete", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/memory");
	const app = appFrame(page, "memory");
	await expect(
		app.getByText("Memory is on. Nothing has arrived yet."),
	).toBeVisible();

	await app.getByRole("button", { name: "Add a computer" }).click();
	const add = page.getByRole("dialog", { name: "Add a computer" });
	const command = add.locator(".mm-cmdbox code");
	await expect(command).toContainText("curl -fsS https://neo.lab.example.test");
	await add.getByRole("button", { name: "Copy command" }).click();
	await expect(add.getByText("Waiting for the computer…")).toBeVisible();
	const laptop = await connectComputer(
		server,
		(await command.textContent()) ?? "",
		"laptop",
	);
	const done = page.getByRole("dialog", { name: "laptop is connected" });
	await expect(done).toBeVisible();
	await done.getByRole("button", { name: "Done" }).click();

	await laptop.ask("invoice-tool");
	await laptop.answer(
		"invoice-tool",
		"yes",
		"https://git.example.com/user/invoice-tool",
	);
	await laptop.rows("invoice-tool", "session-1", "Invoice total", ROWS);

	await gotoApp(page, "/memory/projects");
	await app.getByRole("link", { name: /invoice-tool/ }).click();
	const projectUrl = page.url();
	const session = app.getByRole("link", { name: /Invoice total/ });
	const sessionId = (await session.getAttribute("href"))?.split("/").at(-1);
	await app.getByRole("button", { name: "Search this project" }).click();
	const asked = await fakeSearch(page, {
		session: sessionId ?? "",
		project: projectUrl.split("/").at(-1) ?? "",
		device: "unknown",
	});
	await app
		.getByRole("searchbox", { name: "Search everything" })
		.fill("rounding");
	await expect(app.getByText("1 match in 1 conversation")).toBeVisible();
	// what was typed goes in the body of a POST, never in an address
	expect(page.url()).not.toContain("rounding");
	expect(asked.length).toBeGreaterThan(0);
	for (const request of asked) {
		expect(request.url).not.toContain("rounding");
		expect(request.body).toContain("rounding");
	}

	await app
		.getByRole("link", { name: /The invoice total is off by a cent/ })
		.click();
	const found = app.locator(".is-found");
	await expect(found).toContainText(
		"Why is the rounding of the invoice total wrong?",
	);
	await expect(found).toBeInViewport();
	await expect(found.locator("mark").first()).toHaveText("rounding");
	await expect(app.getByText("1 of 1")).toBeVisible();
	await expect(app.getByText(/<script>x\(\)<\/script>/)).toBeAttached();

	await gotoApp(page, new URL(projectUrl).pathname);
	await app
		.getByRole("combobox", { name: "Answer for laptop" })
		.selectOption("no");
	const keep = page.getByRole("dialog", {
		name: "Keep or delete what is stored?",
	});
	await keep.getByRole("button", { name: "Delete…" }).click();
	const sure = page.getByRole("dialog", {
		name: "Delete invoice-tool data from laptop?",
	});
	await expect(sure).toContainText("until those backups expire");
	await sure.getByRole("button", { name: "Delete 1 session" }).click();
	await confirmWithPassword(page);
	await expect(sure).toHaveCount(0);
	await expect(
		app.getByText("No sessions stored from this project."),
	).toBeVisible();
});
