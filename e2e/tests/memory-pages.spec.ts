import {
	disagrees,
	expect,
	FACTS,
	filledMemory,
	neod,
	PARAGRAPHS,
	switchOn,
	test,
	writeNow,
	written,
} from "../fixtures/memory-pages.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";
import { confirmWithPassword } from "../fixtures/session.ts";

// Memory's written pages on the mock host, with a fake Anthropic: switching page writing on, a run, the map and deleting.

const MINE = " Only for customers in Germany.";
const LATER = "A reminder goes out on the fifth day.";

test("switch on, write, take a paragraph over, the map, and forget the project", async ({
	page,
	server,
	fake,
	ahead,
}) => {
	test.setTimeout(360_000);
	const { project } = await filledMemory(page, server);
	fake.script([written(PARAGRAPHS)], { match: FACTS[0] });

	// nothing goes to Anthropic before the owner confirmed what goes
	await gotoApp(page, "/memory/writing");
	const app = appFrame(page, "memory");
	await expect(app.getByText("Page writing is off").first()).toBeVisible();
	await app
		.getByRole("switch", { name: "Write pages at night" })
		.click({ force: true });
	const asked = page.getByRole("dialog", { name: "Write pages at night?" });
	await expect(asked).toContainText("the facts of your projects");
	expect(fake.batches.calls()).toEqual([]);
	await asked.getByRole("button", { name: "Cancel" }).click();

	await switchOn(page);
	await writeNow(page, ahead, 6);
	await expect(
		app.getByText(/Counted from Anthropic’s own numbers/),
	).toBeVisible();

	// the rules are the owner's to write, and stay where they are under their name
	const section = await neod<{ rules: string }>(page, "memory.pages.section");
	await gotoApp(page, `/notes/${section.rules}`);
	const rules = appFrame(page, "notes");
	await expect(rules.getByText("neod reads these rules")).toBeVisible();
	await expect(
		rules.getByRole("button", { name: "Rename", exact: true }),
	).toHaveCount(0);
	await rules.getByRole("button", { name: "Page actions" }).click();
	// a menu on a wide screen, a sheet on a phone
	const actions = page
		.getByRole("menu")
		.or(page.getByRole("dialog", { name: "Page actions" }));
	await expect(actions.getByText("Version history")).toBeVisible();
	await expect(actions.getByText("Move to trash")).toHaveCount(0);
	await page.keyboard.press("Escape");

	// the project's page in Notes: neod's words are drawn there, and the note itself has none
	const pages = await neod<{ noteId: string; kind: string }[]>(
		page,
		"memory.pages.list?input=%7B%7D",
	);
	const noteId = pages.find((p) => p.kind === "project")?.noteId ?? "";

	// Memory's search finds what neod wrote, and the hit leads to the note; asked again until the index has it
	await expect(async () => {
		await gotoApp(page, "/memory");
		const memory = appFrame(page, "memory");
		await memory
			.getByRole("searchbox", { name: "Search everything" })
			.fill("rounded once");
		await expect(
			memory.locator(`a.mm-hit[href="/notes/${noteId}"]`),
		).toContainText(PARAGRAPHS[0], { timeout: 5_000 });
	}).toPass({ timeout: 60_000 });
	// with the graph beside the results the first press shows the page's dot, the second opens it; a phone shows results
	// alone
	const hit = appFrame(page, "memory").locator(
		`a.mm-hit[href="/notes/${noteId}"]`,
	);
	if (test.info().project.name !== "phone") {
		// the graph stands there before its button does
		await expect(
			appFrame(page, "memory").getByRole("button", { name: "Hide graph" }),
		).toBeVisible();
		await hit.click();
		await expect(hit).toHaveAttribute("aria-current", "true");
	}
	await hit.click();
	const notes = appFrame(page, "notes");
	const text = notes.getByRole("textbox", { name: "Note text" });
	await expect(text).toContainText(PARAGRAPHS[0]);
	await expect(
		notes.getByText("from your conversations. Change anything"),
	).toBeVisible();
	// what the paragraphs rest on, under the text
	await expect(notes.locator(".mp-src")).toHaveCount(2);

	// the keyboard reaches neod's paragraph from the line under it, and Tab its buttons
	await text
		.locator('p[data-slate-node="element"], div[data-slate-node="element"]')
		.last()
		.click();
	await page.keyboard.press("ArrowUp");
	// the editor takes the new place from the browser a moment later
	await expect(text.locator(".mp-ref").last()).toHaveClass(/is-selected/);
	await page.keyboard.press("Tab");
	await expect(text.locator(".mp-ref").last().locator(":focus")).toHaveCount(1);

	await text
		.getByRole("button", { name: "Edit this paragraph" })
		.first()
		.click();
	await page.keyboard.type(MINE);
	await expect(text).toContainText("Changed by you. neod keeps your wording.");

	// a later run writes something new and leaves the owner's paragraph as it is
	await neod(page, "memory.facts.add", {
		project,
		kind: "fact",
		text: "Reminders go out on the fifth day.",
	});
	// the run writes the page and, apart from that, checks the owner's sentence against the new fact
	fake.script([written([LATER])], { match: "You keep the pages" });
	fake.script([disagrees(1, 1)], { match: "You look for places where" });
	await gotoApp(page, "/memory/writing");
	await writeNow(page, ahead, 12);
	await gotoApp(page, `/notes/${noteId}`);
	await expect(text).toContainText(LATER);
	await expect(text).toContainText(`${PARAGRAPHS[0]}${MINE}`);
	await expect(text).toContainText("Changed by you. neod keeps your wording.");
	await expect(text).toContainText("A newer fact says otherwise");

	// the history shows what neod and the owner did, and closes again on every width
	await notes.getByRole("button", { name: "History" }).click();
	const history = page.getByRole("complementary", { name: "History" });
	await expect(history).toContainText("You made this paragraph yours");
	await history.getByRole("button", { name: "Close the history" }).click();
	await expect(history).toHaveCount(0);

	await gotoApp(page, "/memory/check");
	// the same disagreement stands in the list of the weekly check
	await expect(app.getByText("Page and fact disagree")).toBeVisible();

	// the map: the list is an equal way, so the run goes through it on every width
	await gotoApp(page, "/memory/map");
	await app.getByRole("button", { name: "List", exact: true }).click();
	const fact = app.getByRole("button", { name: FACTS[0] }).first();
	await fact.click();
	await app.getByRole("link", { name: "Open the fact" }).click();
	await expect(app.getByRole("button", { name: "Show in map" })).toBeVisible();

	// deleting the project says what of the pages goes
	await gotoApp(page, "/memory/projects");
	await app
		.getByRole("link", { name: /invoice-tool/ })
		.first()
		.click();
	await app
		.getByRole("button", { name: /Forget/ })
		.first()
		.click();
	const forget = page.getByRole("dialog", { name: /Forget invoice-tool/ });
	await expect(forget).toContainText(
		"3 paragraphs neod wrote, on 1 page in Notes (1 of them you took over)",
	);
	await expect(forget).toContainText(
		"each becomes an ordinary note outside Memory, with only your text",
	);
	await forget.getByRole("button", { name: "Forget project" }).click();
	// deleting for good asks for the password, unless it was given just before
	const confirm = page.getByRole("dialog", { name: "Confirm it's you" });
	const left = async () =>
		(await neod<unknown[]>(page, "memory.projects.list")).length;
	// the window comes a moment after the press: wait for it, or for the project to be gone without it
	await expect
		.poll(async () => (await confirm.isVisible()) || (await left()) === 0)
		.toBe(true);
	if (await confirm.isVisible()) await confirmWithPassword(page);
	await expect.poll(left).toBe(0);

	// what is left is an ordinary note with the owner's text, and nothing of neod's
	await gotoApp(page, `/notes/${noteId}`);
	await expect(text).toContainText(`${PARAGRAPHS[0]}${MINE}`);
	await expect(text).not.toContainText(LATER);
	await expect(text).not.toContainText(PARAGRAPHS[1]);
	// an ordinary note: none of the parts of a page around it
	await expect(
		notes.getByText("from your conversations. Change anything"),
	).toHaveCount(0);
	await expect(notes.getByRole("button", { name: "Show in map" })).toHaveCount(
		0,
	);
});
