import type { ThreadItem } from "@neo/server";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ClaudeThread } from "./ClaudeThread";
import { EMPTY_VIEW, type ViewState } from "./store";
import { ThreadSearch } from "./ThreadSearch";

const base = { at: "t", lane: "main" } as const;
const say = (id: string, text: string): ThreadItem => ({
	...base,
	id,
	kind: "assistant-text",
	messageId: "m",
	text,
});
const bash = (id: string, stdout: string): ThreadItem => ({
	...base,
	id,
	kind: "tool-call",
	messageId: "m",
	name: "Bash",
	input: { command: "run it" },
	status: "done",
	result: {
		at: "t",
		text: stdout,
		isError: false,
		truncated: false,
		images: 0,
		view: { stdout },
	},
});

interface Page {
	items: ThreadItem[];
	cursor: string | null;
}

function Harness({
	items,
	cursor = null,
	pages = [],
	onLoad = () => {},
}: {
	items: ThreadItem[];
	cursor?: string | null;
	pages?: Page[];
	onLoad?: () => void;
}) {
	const [state, setState] = useState<ViewState>({
		...EMPTY_VIEW,
		sessionId: "s1",
		items,
		olderCursor: cursor,
	});
	const [hit, setHit] = useState<string | null>(null);
	const [open, setOpen] = useState(true);
	const [queue] = useState(() => [...pages]);
	const loadOlder = async () => {
		onLoad();
		const page = queue.shift();
		if (!page) return;
		setState((s) => ({
			...s,
			items: [...page.items, ...s.items],
			olderCursor: page.cursor,
		}));
	};
	return (
		<>
			{open ? (
				<ThreadSearch
					state={state}
					onLoadOlder={loadOlder}
					onHit={setHit}
					onClose={() => setOpen(false)}
				/>
			) : null}
			<ClaudeThread
				state={state}
				onLoadOlder={() => {}}
				loadingOlder={false}
				hitId={open ? hit : null}
			/>
		</>
	);
}

const scroll = vi.fn();
beforeEach(() => {
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
	scroll.mockReset();
	Element.prototype.scrollIntoView = scroll;
});
afterEach(() => vi.unstubAllGlobals());

const box = () => screen.getByRole("searchbox", { name: "Search this chat" });

describe("ThreadSearch", () => {
	const items = [
		say("a1", "first deploy note"),
		say("a2", "something else"),
		say("a3", "second deploy note"),
		say("a4", "third deploy note"),
	];

	it("steps through hits and marks the row, Escape closes", async () => {
		const user = userEvent.setup();
		const { container } = render(<Harness items={items} />);
		await user.type(box(), "deploy");
		expect(screen.getByText("1 of 3")).toBeTruthy();
		expect(container.querySelector(".is-hit")?.textContent).toContain("first");
		await user.click(screen.getByRole("button", { name: "Next" }));
		expect(screen.getByText("2 of 3")).toBeTruthy();
		expect(container.querySelector(".is-hit")?.textContent).toContain("second");
		expect(scroll).toHaveBeenCalledWith({ block: "center" });
		await user.click(box());
		await user.keyboard("{Enter}");
		expect(screen.getByText("3 of 3")).toBeTruthy();
		await user.keyboard("{Shift>}{Enter}{/Shift}");
		expect(screen.getByText("2 of 3")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Previous" }));
		await user.click(screen.getByRole("button", { name: "Previous" }));
		expect(screen.getByText("3 of 3")).toBeTruthy();
		await user.click(box());
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("searchbox")).toBeNull();
		expect(container.querySelector(".is-hit")).toBeNull();
	});

	it("says no match, and nothing below two characters", async () => {
		const user = userEvent.setup();
		render(<Harness items={items} />);
		await user.type(box(), "d");
		expect(screen.queryByText("No match")).toBeNull();
		await user.type(box(), "xyz");
		expect(screen.getByText("No match")).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Next" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("searches older messages until a page brings a hit", async () => {
		const user = userEvent.setup();
		const onLoad = vi.fn();
		render(
			<Harness
				items={[say("n1", "nothing here")]}
				cursor="m:n1"
				onLoad={onLoad}
				pages={[
					{ items: [say("p1", "old one")], cursor: "m:p1" },
					{ items: [say("p2", "old two")], cursor: "m:p2" },
					{ items: [say("p3", "the needle is here")], cursor: "m:p3" },
					{ items: [say("p4", "never read")], cursor: null },
				]}
			/>,
		);
		await user.type(box(), "needle");
		expect(screen.getByText("No match")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Search older messages" }),
		);
		await waitFor(() => expect(screen.getByText("1 of 1")).toBeTruthy());
		expect(onLoad).toHaveBeenCalledTimes(3);
	});

	it("stops after ten pages, and offers nothing without older rows", async () => {
		const user = userEvent.setup();
		const onLoad = vi.fn();
		const pages = Array.from({ length: 15 }, (_, i) => ({
			items: [say(`p${i}`, `page ${i}`)],
			cursor: `m:p${i}`,
		}));
		const { unmount } = render(
			<Harness
				items={[say("n1", "nothing")]}
				cursor="m:n1"
				pages={pages}
				onLoad={onLoad}
			/>,
		);
		await user.type(box(), "needle");
		await user.click(
			screen.getByRole("button", { name: "Search older messages" }),
		);
		await waitFor(() => expect(onLoad).toHaveBeenCalledTimes(10));
		await waitFor(() =>
			expect(
				(
					screen.getByRole("button", {
						name: "Search older messages",
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);
		unmount();
		render(<Harness items={items} />);
		expect(
			screen.queryByRole("button", { name: "Search older messages" }),
		).toBeNull();
	});

	it("opens a tool card that holds the hit", async () => {
		const user = userEvent.setup();
		render(
			<Harness items={[say("a1", "hello"), bash("b1", "build finished ok")]} />,
		);
		expect(screen.queryByText("build finished ok")).toBeNull();
		await user.type(box(), "finished");
		await screen.findByText("build finished ok");
	});

	it("never sends the query anywhere", async () => {
		const fetchSpy = vi.fn();
		vi.stubGlobal("fetch", fetchSpy);
		const user = userEvent.setup();
		render(<Harness items={items} />);
		await user.type(box(), "deploy");
		fireEvent.keyDown(box(), { key: "Enter" });
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
