import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import type { FeatureId } from "@/lib/trpc";
import { noteHref } from "./href";
import { NotesPage } from "./NotesPage";

let features: FeatureId[] | undefined;
vi.mock("@/lib/features", () => ({ useFeatures: () => features }));

// The app itself has its own tests; here it is a stand-in that shows the page it was given and can open another.
vi.mock("./NotesApp", () => ({
	NotesApp: ({
		noteId,
		onOpenNote,
	}: {
		noteId?: string | null;
		onOpenNote?: (id: string | null) => void;
	}) => (
		<div>
			<p data-testid="open">{noteId ?? "none"}</p>
			<button type="button" onClick={() => onOpenNote?.("zzzzzzzzzz99")}>
				open another
			</button>
			<button type="button" onClick={() => onOpenNote?.(null)}>
				close
			</button>
		</div>
	),
}));

const go = vi.fn();
const inWindow = (node: ReactNode) =>
	render(
		<GoOverrideContext.Provider value={go}>{node}</GoOverrideContext.Provider>,
	);

beforeEach(() => {
	go.mockReset();
	features = ["home", "notes"];
});

describe("the Notes page", () => {
	it("has the address /notes/<id> for a page and /notes for none", () => {
		expect(noteHref("abcdefghij12")).toBe("/notes/abcdefghij12");
		expect(noteHref(null)).toBe("/notes");
	});

	it("opens the page of the address (a deep link)", () => {
		inWindow(<NotesPage id="abcdefghij12" />);
		expect(screen.getByTestId("open").textContent).toBe("abcdefghij12");
	});

	it("lets the app remember the last page at plain /notes", () => {
		inWindow(<NotesPage />);
		expect(screen.getByTestId("open").textContent).toBe("none");
	});

	it("moves the address when another page is opened or the page is closed", async () => {
		inWindow(<NotesPage id="abcdefghij12" />);
		await userEvent.click(screen.getByRole("button", { name: "open another" }));
		expect(go).toHaveBeenLastCalledWith("/notes/zzzzzzzzzz99");
		await userEvent.click(screen.getByRole("button", { name: "close" }));
		expect(go).toHaveBeenLastCalledWith("/notes");
	});

	it("says so, instead of showing an app that cannot load, when the feature is off", () => {
		features = ["home"];
		inWindow(<NotesPage />);
		expect(screen.getByText("Notes is switched off")).toBeTruthy();
		expect(screen.queryByTestId("open")).toBeNull();
	});

	it("waits for the feature list before judging", () => {
		features = undefined;
		inWindow(<NotesPage />);
		expect(screen.getByTestId("open")).toBeTruthy();
	});
});
