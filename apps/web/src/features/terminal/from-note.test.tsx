import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FromNoteBar, useFromNote } from "./FromNoteBar";
import { FROM_NOTE_MS, putForTerminal, takeFromNote } from "./from-note";

vi.mock("@/components/shell/nav", () => ({ useGo: () => go }));
const go = vi.fn();

const from = { line: "uptime", page: "Handy commands", noteId: "abcdefghijkl" };

let output = 0;
function Terminal({
	id,
	interactive = true,
	mirror = false,
	paste,
}: {
	id: string;
	interactive?: boolean;
	mirror?: boolean;
	paste: (text: string) => void;
}) {
	const note = useFromNote(id, {
		interactive,
		mirror,
		ended: false,
		lastOutput: () => output,
		paste,
	});
	return (
		<>
			<button onClick={() => note.typed(Uint8Array.of(13))} type="button">
				type enter
			</button>
			<FromNoteBar note={note} />
		</>
	);
}

const run = (ms: number) => act(() => vi.advanceTimersByTime(ms));

beforeEach(() => {
	vi.useFakeTimers();
	output = 0;
});
afterEach(() => {
	vi.useRealTimers();
	for (const id of ["a", "b", "c", "d", "e", "f"]) takeFromNote(id);
});

describe("a line from a note", () => {
	it("is put at the prompt once, as it is, when the terminal has been quiet", () => {
		const paste = vi.fn();
		output = Date.now();
		putForTerminal("a", from);
		const view = render(<Terminal id="a" paste={paste} />);
		run(300);
		expect(paste).not.toHaveBeenCalled();
		run(600);
		expect(paste).toHaveBeenCalledExactlyOnceWith("uptime");
		expect(screen.getByRole("status").textContent).toContain(
			"Press Enter to run · Put here from “Handy commands”. neod did not run it.",
		);
		view.unmount();
		render(<Terminal id="a" paste={paste} />);
		run(2000);
		expect(paste).toHaveBeenCalledTimes(1);
	});

	it.each([
		"ls\n",
		"ls\rrm x",
		"ls\u001b[201~\rrm x",
		"ls\u0003",
		"",
		" ls",
		"a\u2028b",
	])("is never taken when it is not one plain line: %j", (line) => {
		const paste = vi.fn();
		putForTerminal("b", { ...from, line });
		render(<Terminal id="b" paste={paste} />);
		run(5000);
		expect(paste).not.toHaveBeenCalled();
	});

	it("waits until this device may type, and says so", () => {
		const paste = vi.fn();
		putForTerminal("c", from);
		const view = render(
			<Terminal id="c" interactive={false} mirror paste={paste} />,
		);
		run(2000);
		expect(paste).not.toHaveBeenCalled();
		expect(screen.getByRole("status").textContent).toContain("Take over");
		view.rerender(<Terminal id="c" paste={paste} />);
		run(1000);
		expect(paste).toHaveBeenCalledOnce();
	});

	it("is not put into a terminal that keeps printing", () => {
		const paste = vi.fn();
		putForTerminal("d", from);
		render(<Terminal id="d" paste={paste} />);
		for (let i = 0; i < 80; i++) {
			output = Date.now();
			run(200);
		}
		output = 0;
		run(2000);
		expect(paste).not.toHaveBeenCalled();
		expect(screen.getByRole("status").textContent).toContain("was not put");
	});

	it("is forgotten after a while, and goes to its own session only", () => {
		const paste = vi.fn();
		putForTerminal("e", from);
		render(<Terminal id="f" paste={paste} />);
		run(2000);
		expect(paste).not.toHaveBeenCalled();
		run(FROM_NOTE_MS);
		expect(takeFromNote("e")).toBeNull();
	});

	it("leads back to the note, and the hint goes with the owner's Enter", () => {
		putForTerminal("a", from);
		render(<Terminal id="a" paste={vi.fn()} />);
		run(1000);
		fireEvent.click(screen.getByRole("button", { name: "Back to the note" }));
		expect(go).toHaveBeenCalledWith("/notes/abcdefghijkl");
		fireEvent.click(screen.getByRole("button", { name: "type enter" }));
		expect(screen.queryByRole("status")).toBeNull();
	});
});
