import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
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

const CLOCK_PRELOAD = fileURLToPath(
	new URL("../support/memory-clock-preload.mjs", import.meta.url),
);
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

	// with the graph beside the results the first press shows the conversation's dot, the second opens it
	const result = app.getByRole("link", {
		name: /Why is the rounding of the invoice total/,
	});
	// the graph stands there before its button does; a phone shows results alone
	const phone = test.info().project.name === "phone";
	if (!phone) {
		await expect(app.getByRole("button", { name: "Hide graph" })).toBeVisible();
		await result.click();
		await expect(result).toHaveAttribute("aria-current", "true");
	}
	await result.click();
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

// Facts, with neod's own stand-in for the model (every typed message becomes a decision that quotes it). Drawing waits for a
// session to be quiet for 20 minutes, so the server's clock is moved on.
const CLOCK = join(tmpdir(), `neo-e2e-clock-${randomUUID()}`);

test.describe("facts", () => {
	test.use({
		serverEnv: {
			NEO_FEATURES:
				"home,settings,settings.network,gateway,gateway.lan-dns,desktop,memory",
			E2E_NODE_ARGS: `--import ${CLOCK_PRELOAD}`,
			E2E_CLOCK_FILE: CLOCK,
		},
	});
	test.afterEach(() => rmSync(CLOCK, { force: true }));

	test("draw, correct, mark wrong, allow a shared project and take it back, delete by age", async ({
		page,
		server,
	}) => {
		test.setTimeout(240_000);
		await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
		await gotoApp(page, "/memory");
		const app = appFrame(page, "memory");
		const connect = async (name: string) => {
			await gotoApp(page, "/memory/computers");
			await app.getByRole("button", { name: "Add a computer" }).first().click();
			const add = page.getByRole("dialog", { name: "Add a computer" });
			const command = add.locator(".mm-cmdbox code");
			await expect(command).toContainText("curl -fsS");
			const computer = await connectComputer(
				server,
				(await command.textContent()) ?? "",
				name,
			);
			await page
				.getByRole("dialog", { name: `${name} is connected` })
				.getByRole("button", { name: "Done" })
				.click();
			await computer.ask("invoice-tool");
			await computer.answer(
				"invoice-tool",
				"yes",
				"https://git.example.com/user/invoice-tool",
			);
			return computer;
		};
		const laptop = await connect("laptop");
		await laptop.rows("invoice-tool", "session-1", "Release steps", [
			{ kind: "message", text: "We deploy with make release.", typed: true },
			{ kind: "answer", text: "Noted. <b>Releases</b> go through make." },
			{ kind: "message", text: "The staging port is 8443.", typed: true },
			{ kind: "message", text: "Invoices are rounded once.", typed: true },
		]);

		// off until the owner switches it on, and the switch says where conversations go
		await gotoApp(page, "/memory/storage");
		await app
			.getByRole("switch", { name: "Draw facts from conversations" })
			.click({ force: true });
		const on = page.getByRole("dialog", { name: "Switch on Draw facts?" });
		await expect(on).toContainText("Anthropic");
		await on.getByRole("button", { name: "Switch on" }).click();
		await confirmWithPassword(page);
		await app.getByRole("button", { name: "Draw…" }).click();
		await page
			.getByRole("dialog", { name: /older sessions of invoice-tool/ })
			.getByRole("button", { name: "Draw 1 session" })
			.click();
		writeFileSync(CLOCK, String(21 * 60_000));

		const drawn = async () => {
			const url = new URL("/trpc/memory.facts.list", page.url());
			url.searchParams.set("input", "{}");
			const answer = await (await page.request.get(url.href)).json();
			return answer.result.data.total as number;
		};
		// a round of drawing comes once a minute
		await expect.poll(drawn, { timeout: 100_000 }).toBe(3);

		await gotoApp(page, "/memory/facts");
		await app.getByRole("link", { name: /staging port is 8443/ }).click();
		await expect(app.getByText("You said").first()).toBeVisible();
		await app.getByRole("button", { name: "Correct…" }).click();
		const correct = page.getByRole("dialog", { name: "Correct the fact" });
		await correct
			.getByLabel("The right wording")
			.fill("The staging port is 9443.");
		await correct.getByRole("button", { name: "Save" }).click();
		await expect(correct).toHaveCount(0);
		await expect(
			app.getByText("The staging port is 9443.").first(),
		).toBeVisible();
		// the old wording stays in the history
		await expect(app.getByText("The staging port is 8443.")).toBeVisible();

		await gotoApp(page, "/memory/facts");
		await app.getByRole("link", { name: /make release/ }).click();
		await app.getByRole("button", { name: "Mark wrong" }).click();
		await expect(
			app.getByRole("button", { name: "It is not wrong" }),
		).toBeVisible();

		// a second computer with the same repository sees only what it sent, until the owner allows more
		await connect("work-laptop");
		await gotoApp(page, "/memory/computers");
		const work = app.getByRole("region", { name: "work-laptop" });
		await expect(
			work.getByText("invoice-tool, only what it sent"),
		).toBeVisible();
		await work.getByRole("button", { name: "Allow more projects…" }).click();
		const allow = page.getByRole("dialog", {
			name: "What may work-laptop see?",
		});
		await allow.getByRole("checkbox", { name: /invoice-tool/ }).check();
		await allow.getByRole("button", { name: "Save" }).click();
		await confirmWithPassword(page);
		await expect(
			work.getByText("invoice-tool, also from other computers"),
		).toBeVisible();
		await work
			.getByRole("button", {
				name: "Stop work-laptop seeing what other computers sent to invoice-tool",
			})
			.click();
		await expect(
			work.getByText("invoice-tool, only what it sent"),
		).toBeVisible();

		// deleting by age takes the drawn facts and leaves what the owner wrote
		await gotoApp(page, "/memory/storage");
		await app.getByRole("button", { name: "By age" }).click();
		await app
			.getByRole("combobox", { name: "What to delete" })
			.selectOption({ label: "Everything" });
		await app.getByRole("button", { name: "Delete…" }).click();
		const sure = page.getByRole("dialog", {
			name: "Delete all conversations?",
		});
		await expect(sure).toContainText("Facts drawn from them:");
		await expect(sure).toContainText(
			"What you wrote in neod or asked it to remember stays.",
		);
		await sure.getByRole("textbox").fill("delete");
		await sure.getByRole("button", { name: "Delete 1 session" }).click();
		await confirmWithPassword(page);
		await expect(sure).toHaveCount(0);
		await gotoApp(page, "/memory/facts");
		await expect(
			app.getByRole("link", { name: /staging port is 9443/ }),
		).toBeVisible();
		await expect(app.getByText("Invoices are rounded once.")).toHaveCount(0);
		await expect.poll(drawn).toBe(1);
	});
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
	// its rows are two hours old: just after midnight it stands on two days
	await expect(
		app.getByRole("link", { name: "Invoice total" }).first(),
	).toBeVisible();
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

test("a list ticked with the neod command waits for one click", async ({
	page,
	server,
}) => {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/memory/computers");
	const app = appFrame(page, "memory");
	await app.getByRole("button", { name: "Add a computer" }).first().click();
	const add = page.getByRole("dialog", { name: "Add a computer" });
	const command = add.locator(".mm-cmdbox code").first();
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

	const item = {
		answer: "yes",
		older: true,
		sessions: 3,
		notes: 0,
	};
	const state = await laptop.list([
		{ ...item, name: "shop-api", label: "~/work/shop-api" },
		{ ...item, name: "garden-notes", label: "~/work/garden-notes" },
	]);
	await expect(
		app.getByRole("heading", { name: "Remember 2 projects from laptop?" }),
		// the page looks for lists every few seconds
	).toBeVisible({ timeout: 15_000 });
	expect(await state()).toBe("waiting");
	await app.getByRole("button", { name: "Remember these" }).click();
	await expect.poll(state).toBe("confirmed");
	await expect(app.getByRole("button", { name: "Remember these" })).toHaveCount(
		0,
	);
});
