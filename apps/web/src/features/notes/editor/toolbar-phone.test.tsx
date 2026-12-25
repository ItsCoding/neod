// On a phone the toolbar is one row that scrolls, with everything in it.
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalNoteEditor } from "./Editor";
import { installEditorDom } from "./test-dom";

beforeEach(() => {
	installEditorDom();
	vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(390);
});

describe("the toolbar on a phone", () => {
	it("is one scrolling row with every button, and no menu of the rest", async () => {
		render(<LocalNoteEditor />);
		await waitFor(() =>
			expect(document.querySelector("[data-tb-scroll]")).not.toBeNull(),
		);
		const row = document.querySelector("[data-tb-scroll]") as HTMLElement;
		expect(row.className).toContain("overflow-x-auto");
		for (const name of [
			"Text and background colour",
			"Subscript",
			"Alignment",
		]) {
			expect(row.contains(screen.getByRole("button", { name }))).toBe(true);
		}
		expect(screen.queryByRole("button", { name: "More tools" })).toBeNull();
	});
});

describe("the names of the lists", () => {
	it("are those of the / menu in the toolbar too", async () => {
		render(<LocalNoteEditor />);
		for (const name of ["Check list", "Fold-out"])
			expect(await screen.findByRole("button", { name })).toBeTruthy();
		fireEvent.pointerDown(
			screen.getByRole("button", { name: "Turn into" }),
			new MouseEvent("pointerdown", { bubbles: true }),
		);
		const menu = await screen.findByRole("menu");
		for (const name of ["Check list", "Fold-out"])
			expect(
				within(menu).getByRole("menuitemradio", { name }),
			).toBeTruthy();
		expect(menu.textContent).not.toMatch(/Toggle|To-do list/);
	});
});
