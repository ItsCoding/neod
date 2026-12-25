import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FromNoteBar, useFromNote } from "./FromNoteBar";
import {
	dropUnclaimed,
	FROM_NOTE_MS,
	putForTerminal,
	takeFromNote,
} from "./from-note";

vi.mock("@/components/shell/nav", () => ({ useGo: () => go }));
const go = vi.fn();

const from = { line: "uptime", page: "Handy commands", noteId: "abcdefghijkl" };

const paste = vi.fn();
const focus = vi.fn();
function Terminal({
	id,
	interactive = true,
	mirror = false,
	ended = false,
}: {
	id: string;
	interactive?: boolean;
	mirror?: boolean;
	ended?: boolean;
}) {
	const note = useFromNote(id, { interactive, mirror, ended, paste, focus });
	return (
		<div>
			<textarea aria-label="Terminal" />
			<button onClick={() => note.typed(Uint8Array.of(13))} type="button">
				type enter
			</button>
			<FromNoteBar note={note} />
		</div>
	);
}

const run = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const button = () =>
	screen.getByRole("button", { name: /^Put it (at the prompt|again)$/ });
const said = () => screen.getByRole("status").textContent ?? "";

beforeEach(() => {
	vi.useFakeTimers();
	paste.mockClear();
	focus.mockClear();
});
afterEach(() => {
	vi.useRealTimers();
	for (const id of ["a", "b", "c", "d", "e", "f"]) takeFromNote(id);
});

describe("a line from a note", () => {
	it("is shown whole, with a warning, and typed by nothing but the button", async () => {
		const line = `echo ${"x".repeat(600)}`;
		putForTerminal("a", { ...from, line });
		render(<Terminal id="a" />);
		await run(60_000);
		expect(paste).not.toHaveBeenCalled();
		expect(said()).toContain(line);
		expect(said()).toContain("Handy commands");
		expect(said()).toContain(
			"Put it only at an empty prompt: a program or a question that waits for a key would take it as input.",
		);
		fireEvent.click(button());
		expect(paste).toHaveBeenCalledExactlyOnceWith(line);
		expect(said()).toContain("Press Enter to run. neod did not run it.");
		expect(said()).toContain(
			"If the line does not show, scroll down and put it again.",
		);
		expect(button().textContent).toBe("Put it again");
	});

	it("is not put twice by a double click", async () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		fireEvent.click(button());
		fireEvent.click(button());
		expect(paste).toHaveBeenCalledTimes(1);
		await run(1000);
		fireEvent.click(button());
		expect(paste).toHaveBeenCalledTimes(2);
	});

	it("is put by a key only when it is let go, and the terminal gets the keyboard a moment later", async () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		// Ctrl+Shift+Enter leads from the terminal to the button; it puts nothing
		fireEvent.keyDown(screen.getByLabelText("Terminal"), {
			key: "Enter",
			ctrlKey: true,
			shiftKey: true,
		});
		expect(document.activeElement).toBe(button());
		expect(paste).not.toHaveBeenCalled();
		// held: the key repeats, nothing is typed and no click is made
		expect(fireEvent.keyDown(button(), { key: "Enter" })).toBe(false);
		expect(fireEvent.keyDown(button(), { key: "Enter", repeat: true })).toBe(
			false,
		);
		expect(paste).not.toHaveBeenCalled();
		fireEvent.keyUp(button(), { key: "Enter" });
		expect(paste).toHaveBeenCalledTimes(1);
		expect(focus).not.toHaveBeenCalled();
		// a second Enter right after stays on the button and does nothing
		fireEvent.keyDown(button(), { key: "Enter" });
		fireEvent.keyUp(button(), { key: "Enter" });
		expect(paste).toHaveBeenCalledTimes(1);
		await run(1000);
		expect(focus).toHaveBeenCalledOnce();
	});

	it("is not put by letting go of an Enter that was pressed elsewhere", () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		fireEvent.keyUp(button(), { key: "Enter" });
		expect(paste).not.toHaveBeenCalled();
	});

	it.each([
		["mirror", { interactive: false, mirror: true }, "Take over"],
		["offline", { interactive: false }, "Not connected"],
		["ended", { interactive: false, ended: true }, "session has ended"],
	])("says why it cannot be put: %s", (_name, props, text) => {
		putForTerminal("b", from);
		render(<Terminal id="b" {...props} />);
		expect(said()).toContain(text);
		expect(said()).toContain("uptime");
		expect(screen.queryByRole("button", { name: /^Put it/ })).toBeNull();
	});

	it("says so when the line waited too long, and types nothing", async () => {
		putForTerminal("c", from);
		render(<Terminal id="c" />);
		await run(FROM_NOTE_MS + 1000);
		fireEvent.click(button());
		expect(paste).not.toHaveBeenCalled();
		expect(said()).toContain("waited too long");
	});

	it("goes to its own session only, and is still there when that one is opened again", () => {
		putForTerminal("e", from);
		const other = render(<Terminal id="f" />);
		expect(screen.queryByRole("status")).toBeNull();
		other.unmount();
		render(<Terminal id="e" />).unmount();
		render(<Terminal id="e" />);
		expect(said()).toContain("uptime");
	});

	it("leads back to the note; Close takes it away, and so does the Enter after it was put", () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		fireEvent.click(screen.getByRole("button", { name: "Back to the note" }));
		expect(go).toHaveBeenCalledWith("/notes/abcdefghijkl");
		// an Enter before anything was put leaves the offer
		fireEvent.click(screen.getByRole("button", { name: "type enter" }));
		expect(said()).toContain("uptime");
		fireEvent.click(button());
		fireEvent.click(screen.getByRole("button", { name: "type enter" }));
		expect(screen.queryByRole("status")).toBeNull();
		act(() => void putForTerminal("a", from));
		fireEvent.click(screen.getByRole("button", { name: "Close" }));
		expect(screen.queryByRole("status")).toBeNull();
	});

	it.each(["ls\n", "ls\rrm x", "ls\u001b[201~\rrm x", "", " ls", "a\u2028b"])(
		"is not taken when it is not one plain line, and that is said: %j",
		(line) => {
			expect(putForTerminal("b", { ...from, line })).toBe(false);
			expect(takeFromNote("b")).toBeNull();
		},
	);

	it("is dropped, and said so, when no terminal of this window asks for it", () => {
		putForTerminal("d", from);
		expect(dropUnclaimed("d")).toBe(true);
		expect(takeFromNote("d")).toBeNull();
		putForTerminal("e", from);
		render(<Terminal id="e" interactive={false} mirror />);
		expect(dropUnclaimed("e")).toBe(false);
	});

	it("is remembered as put by each terminal for itself", async () => {
		putForTerminal("a", from);
		putForTerminal("b", { ...from, line: "date" });
		const view = render(<Terminal id="a" />);
		fireEvent.click(button());
		await run(1000);
		view.rerender(<Terminal id="b" />);
		expect(button().textContent).toBe("Put it at the prompt");
		fireEvent.click(button());
		view.rerender(<Terminal id="a" />);
		expect(button().textContent).toBe("Put it again");
		// and also after its page was left
		view.unmount();
		render(<Terminal id="a" />);
		expect(button().textContent).toBe("Put it again");
	});

	const terminal = () => screen.getByLabelText("Terminal");
	const enter = (on: Element, repeat = false) =>
		fireEvent.keyDown(on, { key: "Enter", repeat });
	const lead = () =>
		fireEvent.keyDown(terminal(), {
			key: "Enter",
			ctrlKey: true,
			shiftKey: true,
		});

	it("never gives the terminal the keyboard while an Enter is still down", async () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		lead();
		enter(button());
		fireEvent.keyUp(button(), { key: "Enter" });
		await run(300);
		// a second Enter, and it is held
		enter(button());
		await run(2000);
		expect(focus).not.toHaveBeenCalled();
		fireEvent.keyUp(document.body, { key: "Enter" });
		expect(focus).toHaveBeenCalledOnce();
		expect(paste).toHaveBeenCalledTimes(1);
	});

	it("takes a press that began right after the put for the same one, however long it is held", async () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		lead();
		enter(button());
		fireEvent.keyUp(button(), { key: "Enter" });
		await run(300);
		enter(button());
		await run(2000);
		fireEvent.keyUp(button(), { key: "Enter" });
		expect(paste).toHaveBeenCalledTimes(1);
	});

	it("goes to the terminal when the window loses the keyboard with the key down", async () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		lead();
		enter(button());
		fireEvent.keyUp(button(), { key: "Enter" });
		enter(button());
		await run(1000);
		fireEvent.blur(window);
		expect(focus).toHaveBeenCalledOnce();
	});

	it.each([
		["Enter", {}],
		["m", { ctrlKey: true }],
		["j", { ctrlKey: true }],
		["o", { ctrlKey: true }],
	])(
		"lets no held %s reach the terminal that began before the line was put",
		(key, more) => {
			putForTerminal("a", from);
			render(<Terminal id="a" />);
			const heard = vi.fn();
			terminal().addEventListener("keydown", heard);
			const held = () =>
				fireEvent.keyDown(terminal(), { key, ...more, repeat: true });
			// before anything is put a held key is the owner's own business
			expect(held()).toBe(true);
			fireEvent.click(button());
			heard.mockClear();
			expect(held()).toBe(false);
			expect(heard).not.toHaveBeenCalled();
			// also when the bar is closed meanwhile
			fireEvent.click(screen.getByRole("button", { name: "Close" }));
			expect(held()).toBe(false);
			// a new press is meant, and so is holding that one
			expect(fireEvent.keyDown(terminal(), { key, ...more })).toBe(true);
			expect(held()).toBe(true);
		},
	);

	it("gives the terminal the keyboard with Escape on the button, and types nothing", () => {
		putForTerminal("a", from);
		render(<Terminal id="a" />);
		lead();
		fireEvent.keyDown(button(), { key: "Escape" });
		expect(focus).toHaveBeenCalledOnce();
		expect(paste).not.toHaveBeenCalled();
	});
});
