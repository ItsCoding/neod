import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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
// The search index runs in neod's own process there, with a stand-in for the model that only knows shared words.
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

/** Waits until everything that arrived is in the search index, by words and by meaning. */
async function indexed(page: Page) {
	await expect
		.poll(async () => {
			const url = new URL("/trpc/memory.storage.get", page.url()).href;
			const answer = await (await page.request.get(url)).json();
			const { index } = answer.result.data;
			return index.paused ?? index.rowsLeft + index.meaningLeft;
		})
		.toBe(0);
}

/** The requests of the search, to see where the typed text goes. */
function searches(page: Page) {
	const asked: { url: string; body: string }[] = [];
	page.on("request", (request) => {
		// calls made at the same moment go as one request, `/trpc/memory.warm,memory.search`
		const { pathname } = new URL(request.url());
		if (pathname.replace("/trpc/", "").split(",").includes("memory.search"))
			asked.push({ url: request.url(), body: request.postData() ?? "" });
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
	// a second project that stays, so that there is still something to search after the first one is deleted
	await laptop.ask("site");
	await laptop.answer("site", "yes");
	await laptop.rows("site", "session-2", "Readme", [
		{ kind: "message", text: "Tidy the readme of the site." },
	]);

	await gotoApp(page, "/memory/projects");
	await app.getByRole("link", { name: /invoice-tool/ }).click();
	const projectUrl = page.url();
	await indexed(page);
	const asked = searches(page);
	await app.getByRole("button", { name: "Search this project" }).click();
	await app
		.getByRole("searchbox", { name: "Search everything" })
		.fill("rounding");
	// by meaning every passage of the conversation is a match, the best one first
	await expect(app.getByText(/matches in 1 conversation/)).toBeVisible();
	// what was typed goes in the body of a POST, never in an address
	expect(page.url()).not.toContain("rounding");
	expect(asked.length).toBeGreaterThan(0);
	for (const request of asked) {
		expect(request.url).not.toContain("rounding");
		expect(request.body).toContain("rounding");
	}

	await app
		.getByRole("link", { name: /Why is the rounding of the invoice total/ })
		.click();
	const found = app.locator(".is-found");
	await expect(found).toContainText(
		"Why is the rounding of the invoice total wrong?",
	);
	await expect(found).toBeInViewport();
	await expect(found.locator("mark").first()).toHaveText("rounding");
	await expect(app.getByText(/^\d+ of \d+$/)).toBeVisible();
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

	// what was deleted is found no more; a search by meaning still lists the nearest of what is left
	await gotoApp(page, "/memory");
	await app
		.getByRole("searchbox", { name: "Search everything" })
		.fill("rounding");
	await expect(app.getByRole("link", { name: /Readme/ })).toBeVisible();
	await expect(app.getByRole("link", { name: /invoice/i })).toHaveCount(0);

	await gotoApp(page, "/memory/storage");
	await expect(app.getByText(/The search index takes/)).toBeVisible();
	const rebuild = app.getByRole("button", { name: "Rebuild index" });
	await expect(rebuild).toBeEnabled();
	await rebuild.click();
	await expect(rebuild).toBeVisible();
});

test("a delivery shows on Usage and Timeline; deleted, it is gone", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/memory");
	const app = appFrame(page, "memory");
	await app.getByRole("button", { name: "Add a computer" }).click();
	const add = page.getByRole("dialog", { name: "Add a computer" });
	const command = add.locator(".mm-cmdbox code");
	await expect(command).toContainText("curl -fsS https://neo.lab.example.test");
	const laptop = await connectComputer(
		server,
		(await command.textContent()) ?? "",
		"laptop",
	);
	await page
		.getByRole("dialog", { name: "laptop is connected" })
		.getByRole("button", { name: "Done" })
		.click();

	await laptop.ask("invoice-tool");
	await laptop.answer("invoice-tool", "yes");
	await laptop.rows("invoice-tool", "session-1", "Invoice total", [
		{ kind: "message", text: "Round the sum, not each line." },
	]);
	const at = Date.now() - 3_600_000;
	await laptop.activity("invoice-tool", "session-1", [
		{
			type: "usage",
			key: "t1:main:0",
			at,
			model: "claude-opus-5-6",
			agent: false,
			input: 200_000,
			output: 40_000,
			cacheRead: 900_000,
			cacheWrite: 10_000,
			cost: 3,
		},
		{
			type: "limit",
			at,
			window: "seven_day",
			percent: 40,
			resetsAt: at + 3 * 86_400_000,
			account: "0123456789abcdef",
		},
		{
			type: "commit",
			at,
			sha: "a".repeat(40),
			author: "0123456789abcdef",
			nth: 0,
			branch: "main",
			added: 12,
			removed: 3,
			files: 1,
			subject: "fix(total): round the sum",
			byClaude: true,
		},
	]);

	await gotoApp(page, "/memory/usage");
	const week = app.getByRole("region", { name: "Weekly limit" });
	await expect(week.getByText("40 %", { exact: true })).toBeVisible();
	// nothing reported a 5-hour limit: a dash, no 0 %
	await expect(
		app.getByRole("region", { name: "5-hour limit" }).getByText("Not known"),
	).toBeVisible();
	const who = app.getByRole("region", { name: "Who used it" });
	await expect(who.getByText("laptop").first()).toBeVisible();
	await expect(who.getByText(/250 k/).first()).toBeVisible();

	await gotoApp(page, "/memory/timeline");
	await expect(app.getByRole("link", { name: "Invoice total" })).toBeVisible();
	await app
		.getByRole("button", { name: /fix\(total\): round the sum/ })
		.click();
	await expect(app.locator(".is-found")).toBeVisible();

	// the shared folder, with a file put there by hand: its text is shown
	const shared = join(server.filesDir, "Agent files");
	mkdirSync(shared, { recursive: true });
	writeFileSync(join(shared, "open-points.txt"), "Ask about the export.\n");
	await gotoApp(page, "/memory/files");
	await app.getByRole("button", { name: "open-points.txt" }).first().click();
	await expect(page.getByText("Ask about the export.")).toBeVisible();

	await gotoApp(page, "/memory/storage");
	await app.getByRole("combobox", { name: "What to delete" }).selectOption({
		label: "invoice-tool",
	});
	await app.getByRole("button", { name: "Delete…" }).click();
	const sure = page.getByRole("dialog", { name: /Delete conversations from/ });
	await expect(sure).toContainText("the files they wrote into Agent files");
	await sure.getByRole("button", { name: "Delete 1 session" }).click();
	await confirmWithPassword(page);
	await expect(sure).toHaveCount(0);

	await gotoApp(page, "/memory/timeline");
	await expect(app.getByText("Nothing yet")).toBeVisible();
	await expect(app.getByText(/round the sum/)).toHaveCount(0);
	await gotoApp(page, "/memory/usage");
	await expect(app.getByRole("region", { name: "Who used it" })).toContainText(
		"No tokens in this time.",
	);
});
