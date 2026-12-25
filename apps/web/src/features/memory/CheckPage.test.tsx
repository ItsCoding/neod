import { type MemoryCheckItem, MemoryPageSettings } from "@neo/shared";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer, project } from "./fixtures";
import { fact } from "./pages/test-fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const item = (over: Partial<MemoryCheckItem>): MemoryCheckItem => ({
	id: "item-1",
	kind: "page-vs-own",
	foundAt: Date.UTC(2026, 11, 20),
	page: { id: "pg", noteId: "note-pg", title: "Backups" },
	facts: [],
	paragraph: null,
	textHash: null,
	...over,
});

const newer = fact({ id: "f-new", text: "Dates are stored in UTC." });
const older = fact({ id: "f-old", text: "Dates are stored in local time." });

function open(items: MemoryCheckItem[], on = true) {
	api.memory.check.list.query.mockResolvedValue(items);
	api.memory.writing.get.query.mockResolvedValue({
		...MemoryPageSettings.parse({}),
		on,
	});
	return renderMemory("/memory/check");
}

const card = async (kind: string) =>
	(await screen.findByText(kind)).closest("li") as HTMLElement;
const press = (box: HTMLElement, name: string) =>
	fireEvent.click(within(box).getByRole("button", { name }));

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([project()]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
});

describe("the weekly check", () => {
	test("nothing to check, and it says when page writing is off", async () => {
		open([], false);
		expect(await screen.findByText("Nothing to check")).toBeTruthy();
		expect(screen.getByText("Page writing is off")).toBeTruthy();
	});

	test("a sentence against a fact: open the page, or my sentence is right", async () => {
		api.memory.check.right.mutate.mockResolvedValue(undefined);
		open([item({ facts: [newer], textHash: "h" })]);
		const box = await card("Page and fact disagree");
		expect(box.textContent).toContain(
			"A newer fact says “Dates are stored in UTC”. neod did not change your sentence.",
		);
		expect(box.textContent).toContain("neod did not change your sentence.");
		press(box, "My sentence is right");
		await waitFor(() =>
			expect(api.memory.check.right.mutate).toHaveBeenCalledWith({
				id: "item-1",
			}),
		);
	});

	test("two facts: the newer one is confirmed, the older one marks the newer wrong", async () => {
		api.memory.facts.confirm.mutate.mockResolvedValue(undefined);
		api.memory.facts.wrong.mutate.mockResolvedValue(undefined);
		open([item({ kind: "facts-disagree", page: null, facts: [newer, older] })]);
		const box = await card("Two facts disagree");
		press(box, "The newer one");
		await waitFor(() =>
			expect(api.memory.facts.confirm.mutate).toHaveBeenCalledWith({
				id: "f-new",
			}),
		);
		await waitFor(() =>
			expect(
				within(box).getByRole("button", { name: "The older one" }),
			).toHaveProperty("disabled", false),
		);
		press(box, "The older one");
		await waitFor(() =>
			expect(api.memory.facts.wrong.mutate).toHaveBeenCalledWith({
				ids: ["f-new"],
			}),
		);
	});

	test("long not confirmed, few links and a source that is gone", async () => {
		api.memory.check.dismiss.mutate.mockResolvedValue(undefined);
		open([
			item({ id: "a", kind: "not-confirmed", page: null, facts: [older] }),
			item({ id: "b", kind: "few-links" }),
			item({
				id: "c",
				kind: "source-gone",
				paragraph: { id: "par", text: "The mail server is on the NAS." },
			}),
		]);
		expect(
			within(await card("Long not confirmed")).getByRole("button", {
				name: "Still true",
			}),
		).toBeTruthy();
		expect((await card("Source is gone")).textContent).toContain(
			"The mail server is on the NAS.",
		);
		press(await card("Page with few links"), "Leave it");
		await waitFor(() =>
			expect(api.memory.check.dismiss.mutate).toHaveBeenCalledWith({
				id: "b",
			}),
		);
	});

	test("a night that would take out too much: the project and the count", async () => {
		api.memory.check.dismiss.mutate.mockResolvedValue(undefined);
		open([
			item({ kind: "drops-held", project: project().id, count: 7, page: null }),
		]);
		const box = await card("Nothing was taken out");
		expect(box.textContent).toContain(
			`take out 7 paragraphs neod wrote about ${project().name}`,
		);
		press(box, "Keep them");
		await waitFor(() =>
			expect(api.memory.check.dismiss.mutate).toHaveBeenCalled(),
		);
	});

	test("names and sentences stay text", async () => {
		open([
			item({
				facts: [fact({ text: "<img src=x onerror=alert(1)>" })],
				page: {
					id: "pg",
					noteId: "note-pg",
					title: "<b>bold</b>",
				},
			}),
		]);
		const box = await card("Page and fact disagree");
		expect(box.querySelector("img, b")).toBeNull();
		expect(box.textContent).toContain("<img src=x onerror=alert(1)>");
	});
});
