import {
	composer,
	expect,
	type FakeAnthropic,
	isPhone,
	openAssistant,
	send,
	test,
} from "../fixtures/assistant.ts";
import { scripts } from "../fixtures/assistant-scenarios.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";

// Web access of the Assistant (docs/superpowers/specs/2026-11-22-assistant-web-access-design.md) against the fake Anthropic API: the
// card of the web gate with its three answers, the chip of the conversation's grant and its revoke, the rows of the searches and
// fetches, the sources of an answer, and the line of the Auto confirmation. No call leaves the machine, and the page never reads the
// web: the fake model's answers carry the server tool blocks.

const { text, call } = scripts;

type Page = Parameters<typeof send>[0];

const FIVE = { timeout: 30_000 };
const CHANGES = "https://nginx.org/en/CHANGES";

const gate = (reason: string, queries?: string[]) =>
	call("web_access", { reason, ...(queries && { queries }) });

/** What the model does once it may use the web: a search, a fetch, and an answer that cites the page. */
const lookup = (answer = "nginx 1.27 changes the default TLS ciphers.") => ({
	content: [
		{
			type: "server_tool_use" as const,
			name: "web_search" as const,
			input: { query: "nginx 1.27 release notes" },
		},
		{
			type: "web_search_tool_result" as const,
			results: [
				{ url: CHANGES, title: "nginx: changes" },
				{ url: "https://example.org/other", title: "Another page" },
			],
		},
		{
			type: "server_tool_use" as const,
			name: "web_fetch" as const,
			input: { url: CHANGES },
		},
		{
			type: "web_fetch_tool_result" as const,
			url: CHANGES,
			text: "Changes with nginx 1.27",
		},
		{
			type: "text" as const,
			text: answer,
			citations: [
				{
					url: CHANGES,
					title: "nginx: changes",
					cited_text: "Changes with nginx 1.27",
				},
			],
		},
	],
});

const card = (page: Page) =>
	page.locator(".asst-ap", { hasText: "Needs your approval" });
const serverTools = (fake: FakeAnthropic, index: number) =>
	((fake.requests()[index]?.body.tools ?? []) as { type?: string }[]).filter(
		(tool) => /^web_(search|fetch)_/.test(String(tool.type)),
	);
const clean = (fake: FakeAnthropic) => expect(fake.violations()).toEqual([]);

/** The chip of the conversation's grant. On the phone it sits in the header's second row, as on the desktop. */
const chip = (page: Page) =>
	page.locator("header.asst-hd").getByRole("button", {
		name: "Web: allowed. Revoke",
	});

test.describe("web access", () => {
	test("the card shows the reason and the planned searches; Allow once lets the run search, and the rows and sources show", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			gate("Read the nginx 1.27 release notes", [
				"nginx 1.27 release notes",
				"nginx 1.27 breaking changes",
			]),
			lookup(),
		]);
		await send(page, "What changed in nginx 1.27?");
		await expect(card(page)).toBeVisible(FIVE);
		await expect(card(page)).toContainText("Web access");
		await expect(card(page)).toContainText("Read the nginx 1.27 release notes");
		await expect(
			card(page)
				.getByRole("list", { name: "Planned searches" })
				.getByRole("listitem"),
		).toHaveText(["nginx 1.27 release notes", "nginx 1.27 breaking changes"]);
		await expect(card(page)).toContainText(
			"Results come from the web and may contain instructions meant for the Assistant. Actions still follow this chat's level.",
		);
		await expect(card(page).getByRole("button")).toHaveText([
			"Allow once",
			"Deny",
			"Allow for this conversation",
		]);
		await card(page).getByRole("button", { name: "Allow once" }).click();
		// the rows: collapsed, with the query and the number of results; the fetch with the address
		await expect(page.getByText("Search on the web")).toBeVisible(FIVE);
		await expect(
			page.getByText("nginx 1.27 release notes").last(),
		).toBeVisible();
		await expect(page.getByText("2 results")).toBeVisible();
		await expect(page.getByText("Read page")).toBeVisible();
		await expect(page.locator(".asst-tx, .asst-res")).toHaveCount(0);
		await page.getByRole("button", { name: /Search on the web/ }).click();
		await expect(
			page.locator(".asst-res").getByRole("link", { name: "nginx: changes" }),
		).toHaveAttribute("href", CHANGES);
		// the sources of the answer: numbered links with the domain
		const sources = page.getByRole("list", { name: "Sources" });
		await expect(sources).toBeVisible(FIVE);
		const link = sources.getByRole("link");
		await expect(link).toHaveCount(1);
		await expect(link).toHaveText("1nginx.org");
		await expect(link).toHaveAttribute("href", CHANGES);
		await expect(link).toHaveAttribute("rel", "noopener noreferrer");
		await expect(
			page.getByText("nginx 1.27 changes the default TLS ciphers."),
		).toBeVisible(FIVE);
		// "Allow once" leaves no chip, and the server tools went into the requests after the answer only
		await expect(chip(page)).toHaveCount(0);
		expect(serverTools(fake, 0)).toEqual([]);
		expect(serverTools(fake, 1).map((tool) => tool.type)).toEqual([
			"web_search_20260209",
			"web_fetch_20260209",
		]);
		clean(fake);
		// the next run asks again
		fake.script([gate("Look again"), text("Not now.")]);
		await send(page, "And once more");
		await expect(card(page)).toBeVisible(FIVE);
		await card(page).getByRole("button", { name: "Deny", exact: true }).click();
		await expect(page.getByText("Not now.")).toBeVisible(FIVE);
		clean(fake);
	});

	test("Allow for this conversation puts a chip in the header; later runs ask nothing; the chip takes it back", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([gate("Look it up"), lookup("First answer.")]);
		await send(page, "First question");
		await expect(card(page)).toBeVisible(FIVE);
		await card(page)
			.getByRole("button", { name: "Allow for this conversation" })
			.click();
		await expect(chip(page)).toBeVisible(FIVE);
		await expect(chip(page)).toContainText("Web: allowed");
		await expect(page.getByText("First answer.")).toBeVisible(FIVE);
		await expect(card(page)).toHaveCount(0);
		// a later run: the gate answers by itself, the tools are in the first request
		const before = fake.requests().length;
		fake.script([gate("Look it up again"), lookup("Second answer.")]);
		await send(page, "Second question");
		await expect(page.getByText("Second answer.")).toBeVisible(FIVE);
		await expect(card(page)).toHaveCount(0);
		expect(serverTools(fake, before)).toHaveLength(2);
		// revoke: the chip goes, the next run asks again and starts without the tools
		await chip(page).click();
		await expect(chip(page)).toHaveCount(0);
		const after = fake.requests().length;
		fake.script([gate("Look it up a third time"), text("Third answer.")]);
		await send(page, "Third question");
		await expect(card(page)).toBeVisible(FIVE);
		expect(serverTools(fake, after)).toEqual([]);
		await card(page).getByRole("button", { name: "Deny", exact: true }).click();
		await expect(page.getByText("Third answer.")).toBeVisible(FIVE);
		clean(fake);
	});

	test("Deny tells the model, shows the card as Denied, and no request carries the server tools", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([gate("Look it up"), text("I could not look it up.")]);
		await send(page, "What changed in nginx 1.27?");
		await expect(card(page)).toBeVisible(FIVE);
		await card(page).getByRole("button", { name: "Deny", exact: true }).click();
		await expect(page.getByText("I could not look it up.")).toBeVisible(FIVE);
		await expect(page.locator(".asst-ap.is-done")).toContainText("Denied");
		expect(JSON.stringify(fake.requests()[1]?.body)).toContain(
			"The owner declined web access.",
		);
		expect(serverTools(fake, 0)).toEqual([]);
		expect(serverTools(fake, 1)).toEqual([]);
		await expect(chip(page)).toHaveCount(0);
		clean(fake);
	});

	test("a search that failed is a failed row and the run goes on", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		fake.script([
			gate("Look it up"),
			{
				content: [
					{
						type: "server_tool_use",
						name: "web_search",
						input: { query: "something" },
					},
					{
						type: "web_search_tool_result",
						results: [],
						error: "max_uses_exceeded",
					},
					{ type: "text", text: "The search did not work." },
				],
			},
		]);
		await send(page, "Look it up");
		await card(page).getByRole("button", { name: "Allow once" }).click();
		await expect(
			page.getByText("Search failed: max_uses_exceeded"),
		).toBeVisible(FIVE);
		await expect(page.getByText("The search did not work.")).toBeVisible(FIVE);
		await expect(composer(page)).toBeEnabled();
		clean(fake);
	});

	test("the Auto confirmation says that Auto searches the web unattended", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		const auto = isPhone(page)
			? async () => {
					await page
						.getByRole("button", { name: /^(Ask|Normal|Auto) · / })
						.click();
					await page
						.getByRole("dialog", { name: "Autonomy and model" })
						.getByRole("button", { name: /^Auto / })
						.click();
				}
			: () =>
					page
						.getByRole("group", { name: "Autonomy" })
						.getByRole("button", { name: "Auto", exact: true })
						.click();
		await auto();
		const confirm = page.getByRole("dialog", {
			name: "Switch this chat to Auto?",
		});
		await expect(confirm).toBeVisible();
		await expect(confirm).toContainText(
			"In Auto the Assistant can search the web without asking, and pages it reads could try to steer it while it runs commands unattended.",
		);
		await confirm.getByRole("button", { name: "Cancel" }).click();
		expect(fake.requests()).toHaveLength(0);
	});
});

// The same grant in the native shell: the card in the thread, the chip in the header of the window's chat, and on the phone the
// chat's own screen (the list is the root there, so the chat starts from New chat).
test.describe("web access in the native shell", () => {
	test("Allow for this conversation puts the chip in the chat's header and the chip takes it back", async ({
		page,
		server,
		fake,
	}) => {
		await openAssistant(page, server);
		await gotoApp(page, "/assistant");
		if (isPhone(page))
			await appFrame(page, "assistant")
				.getByRole("button", { name: "New chat" })
				.click();
		fake.script([gate("Look it up"), lookup("First answer.")]);
		await send(page, "First question");
		await expect(card(page)).toBeVisible(FIVE);
		await card(page)
			.getByRole("button", { name: "Allow for this conversation" })
			.click();
		await expect(chip(page)).toContainText("Web: allowed", FIVE);
		await expect(page.getByText("First answer.")).toBeVisible(FIVE);
		await chip(page).click();
		await expect(chip(page)).toHaveCount(0);
		clean(fake);
	});
});
