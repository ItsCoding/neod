import {
	expect,
	FACTS,
	filledMemory,
	PARAGRAPHS,
	switchOn,
	test,
	writeNow,
	written,
} from "../fixtures/memory-pages.ts";
import { appFrame, gotoApp } from "../fixtures/native.ts";

// Memory's written pages on the mock host, with a fake Anthropic: switching page writing on, a run, the map and deleting.

test("switch on, write now, the map, and delete with its counts", async ({
	page,
	server,
	fake,
	ahead,
}) => {
	test.setTimeout(240_000);
	await filledMemory(page, server);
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

	await gotoApp(page, "/memory/check");
	await expect(
		app.getByText(/Nothing to check|Page with few links/).first(),
	).toBeVisible();

	// the map: the list is an equal way, so the run goes through it on every width
	await gotoApp(page, "/memory/map");
	await app.getByRole("button", { name: "List", exact: true }).click();
	const fact = app.getByRole("button", { name: FACTS[0] }).first();
	await fact.click();
	await expect(app.getByRole("link", { name: "Open the fact" })).toBeVisible();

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
	await expect(forget).toContainText("2 paragraphs neod wrote, on 1 page");
});
