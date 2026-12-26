import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import {
	type FakeAnthropic,
	startFakeAnthropic,
} from "../../tests/support/fake-anthropic/server.ts";
import { API_KEY, storeKey } from "./assistant.ts";
import { connectComputer } from "./memory.ts";
import {
	test as base,
	expect,
	FAKE_CLOUDFLARE_TOKEN,
	startMockServer,
} from "./mock-server.ts";
import { appFrame, gotoApp } from "./native.ts";
import { confirmWithPassword, firstRunSetupWithNames } from "./session.ts";

// Memory's written pages on the mock host: a computer sends through neod's real receiving routes, the facts are the
// owner's, and the night's requests go to the fake Anthropic of this test. Nothing leaves the machine.

const CLOCK_PRELOAD = fileURLToPath(
	new URL("../support/memory-clock-preload.mjs", import.meta.url),
);

const FEATURES =
	"home,settings,settings.network,gateway,gateway.lan-dns,desktop,memory,notes,assistant";

export const test = base.extend<{
	fake: FakeAnthropic;
	/** Moves the server's clock ahead by so many minutes in all. */
	ahead: (minutes: number) => void;
	clockFile: string;
}>({
	fake: async ({ browserName: _browser }, use) => {
		const fake = await startFakeAnthropic(0, { expectKey: API_KEY });
		await use(fake);
		await fake.close();
	},
	clockFile: async ({ browserName: _browser }, use) => {
		const dir = join(tmpdir(), `neo-pages-clock-${randomUUID()}`);
		mkdirSync(dir);
		await use(join(dir, "ahead"));
		rmSync(dir, { recursive: true });
	},
	ahead: async ({ clockFile }, use) => {
		await use((minutes) => writeFileSync(clockFile, String(minutes * 60_000)));
	},
	server: async ({ fake, serverEnv, clockFile }, use) => {
		const server = await startMockServer({
			...serverEnv,
			NEO_FEATURES: FEATURES,
			ANTHROPIC_BASE_URL: `${fake.url}/v1`,
			NEO_MOCK_DRAW: "0",
			E2E_CLOCK_FILE: clockFile,
			E2E_NODE_ARGS: `--import ${CLOCK_PRELOAD}`,
		});
		await use(server);
		await server.stop();
	},
});

export { expect };

export const FACTS = [
	"Invoice totals are rounded after the sum, not line by line.",
	"The nightly backup of the invoices starts at 02:00.",
];
export const PARAGRAPHS = [
	"The totals of an invoice are rounded once, after the sum.",
	"Its backup starts at 02:00 each night.",
] as const;

/** What the fake answers for the project's page. */
export const written = (texts: readonly string[]) => ({
	content: [
		{
			type: "text" as const,
			text: JSON.stringify({
				paragraphs: texts.map((text, at) => ({
					page: 0,
					newPage: null,
					replaces: null,
					text,
					sources: [at + 1],
					links: [],
				})),
				drop: [],
				titles: [],
			}),
		},
	],
	usage: { input_tokens: 2000, output_tokens: 200 },
});

/** What the fake answers when it checks the owner's sentences: that one of them disagrees with one fact. */
export const disagrees = (paragraph: number, fact: number) => ({
	content: [
		{
			type: "text" as const,
			text: JSON.stringify({ found: [{ paragraph, fact }] }),
		},
	],
	usage: { input_tokens: 500, output_tokens: 20 },
});

/** A call to neod's own API with the signed-in session. */
export async function neod<T>(
	page: Page,
	path: string,
	input?: unknown,
): Promise<T> {
	const url = new URL(`/trpc/${path}`, page.url());
	const me = await (
		await page.request.get(new URL("/trpc/auth.me", url).href)
	).json();
	const answer =
		input === undefined
			? await page.request.get(url.href)
			: await page.request.post(url.href, {
					data: input,
					headers: {
						origin: url.origin,
						"x-neo-csrf": me.result.data.csrfToken,
					},
				});
	const body = await answer.json();
	expect(answer.ok(), `${path}: ${JSON.stringify(body)}`).toBe(true);
	return body.result.data as T;
}

/** Sets up the owner, the Assistant's key, one computer with a project that said Yes, and two facts of the owner's. */
export async function filledMemory(
	page: Page,
	server: Parameters<typeof firstRunSetupWithNames>[1],
): Promise<{ project: string }> {
	await firstRunSetupWithNames(page, server, FAKE_CLOUDFLARE_TOKEN);
	await gotoApp(page, "/memory");
	const app = appFrame(page, "memory");
	await app.getByRole("button", { name: "Add a computer" }).click();
	const add = page.getByRole("dialog", { name: "Add a computer" });
	const command = add.locator(".mm-cmdbox code");
	await expect(command).toContainText("curl -fsS");
	await add.getByRole("button", { name: "Copy command" }).click();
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
	await laptop.rows("invoice-tool", "session-1", "Invoice totals", [
		{ kind: "message", text: "Why is the total one cent off?" },
		{ kind: "answer", text: "Each line is rounded first. Round the sum." },
	]);
	const projects = await neod<{ id: string; name: string }[]>(
		page,
		"memory.projects.list",
	);
	const project = projects[0]?.id ?? "";
	for (const text of FACTS)
		await neod(page, "memory.facts.add", { project, kind: "fact", text });

	await gotoApp(page, "/assistant");
	await storeKey(page);
	return { project };
}

/** Switches page writing on, through the dialog that says what is sent. */
export async function switchOn(page: Page) {
	await gotoApp(page, "/memory/writing");
	const app = appFrame(page, "memory");
	await app.getByRole("switch", { name: "Write pages at night" }).click({
		force: true,
	});
	const asked = page.getByRole("dialog", { name: "Write pages at night?" });
	await asked.getByRole("button", { name: "Switch on" }).click();
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	const on = page.getByText("Page writing is on");
	await expect(confirm.or(on).first()).toBeVisible();
	if (await confirm.isVisible()) await confirmWithPassword(page);
	await expect(asked).toHaveCount(0);
}

/**
 * "Write now", and waits until the answer is in: neod looks for it once a minute, so the server's clock is moved past
 * the five minutes between two looks.
 */
export async function writeNow(
	page: Page,
	move: (minutes: number) => void,
	minutes: number,
) {
	const app = appFrame(page, "memory");
	const done = async () =>
		(await neod<{ state: string }[]>(page, "memory.writing.runs")).filter(
			(run) => run.state === "done",
		).length;
	const before = await done();
	await app.getByRole("button", { name: "Write now" }).click();
	await expect(page.getByText("Writing has started.").first()).toBeVisible();
	move(minutes);
	await expect.poll(done, { timeout: 150_000 }).toBeGreaterThan(before);
	await expect(app.getByText(/Wrote or changed/).first()).toBeVisible({
		timeout: 20_000,
	});
}
