import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";
import { DeleteDialog, ForgetDialog } from "../dialogs";

vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const counts = { paragraphs: 12, pages: 3, mine: 2, taken: 4 };
const text = () => screen.getByRole("dialog").textContent ?? "";
const press = (name: RegExp | string) =>
	fireEvent.click(screen.getByRole("button", { name }));

function deleting(props: Partial<Parameters<typeof DeleteDialog>[0]> = {}) {
	const run = vi.fn().mockResolvedValue(undefined);
	render(
		<DeleteDialog
			title="Delete the data of tax-notes?"
			sessions={2}
			bytes={100}
			{...counts}
			choose
			run={run}
			onClose={() => {}}
			{...props}
		/>,
	);
	return run;
}

describe("the delete dialog and the pages", () => {
	test("says what goes, and what a kept page becomes", () => {
		deleting();
		expect(text()).toContain("12 paragraphs neod wrote, on 3 pages in Notes");
		// neod's count holds those the owner took over, which stay unless ticked: the line says so
		expect(text()).toContain("(4 of them you took over)");
		expect(text()).toContain(
			"2 pages you wrote on: each becomes an ordinary note outside Memory, with only your text.",
		);
		expect(text()).toContain("4 paragraphs you made your own with Edit.");
	});

	// a topic page is about more than one project: neod's count of pages with the owner's words holds no such page
	test("says that lines on a topic page stay, whatever is ticked", () => {
		deleting();
		fireEvent.click(
			screen.getByRole("checkbox", { name: /Keep what I wrote/ }),
		);
		expect(text()).toContain("What you wrote on a topic page stays there.");
	});

	test("keeps the owner's words unless a box says otherwise", async () => {
		const run = deleting();
		press("Delete 2 sessions");
		await waitFor(() =>
			expect(run).toHaveBeenCalledWith({ keepMine: true, takenToo: false }),
		);
	});

	test("the two ticks are sent as set", async () => {
		const run = deleting();
		fireEvent.click(
			screen.getByRole("checkbox", { name: /Keep what I wrote/ }),
		);
		expect(text()).toContain("Your own text on 2 pages is deleted too.");
		fireEvent.click(screen.getByRole("checkbox", { name: /took over/ }));
		press("Delete 2 sessions");
		await waitFor(() =>
			expect(run).toHaveBeenCalledWith({ keepMine: false, takenToo: true }),
		);
	});

	test("a part of a project leaves the owner's words, and asks nothing", async () => {
		const run = deleting({ choose: false });
		expect(screen.queryByRole("checkbox")).toBeNull();
		expect(text()).toContain("What you wrote yourself stays.");
		press("Delete 2 sessions");
		await waitFor(() => expect(run).toHaveBeenCalledWith({}));
	});

	test("says nothing of pages where there are none", () => {
		deleting({ paragraphs: 0, pages: 0, mine: 0, taken: 0 });
		expect(text()).not.toContain("Notes");
		expect(text()).not.toContain("topic page");
		expect(screen.queryByRole("checkbox")).toBeNull();
	});

	test("forgetting a project has the same counts and ticks", async () => {
		const run = vi.fn().mockResolvedValue(undefined);
		render(
			<ForgetDialog
				name="tax-notes"
				{...counts}
				run={run}
				onClose={() => {}}
				onDone={() => {}}
			/>,
		);
		expect(text()).toContain("12 paragraphs neod wrote");
		expect(text()).toContain("What you wrote on a topic page stays there.");
		press("Forget project");
		await waitFor(() =>
			expect(run).toHaveBeenCalledWith({ keepMine: true, takenToo: false }),
		);
	});
});
