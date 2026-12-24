import {
	act,
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { installEditorDom } from "../editor/test-dom";
import { copyContent } from "./copy";
import { VersionPage } from "./VersionPage";

beforeAll(() => installEditorDom());
afterEach(() => vi.restoreAllMocks());

const p = (text: string, more: Record<string, unknown> = {}) => ({
	type: "p",
	children: [{ text }],
	...more,
});
const cell = (text: string) => ({ type: "td", children: [p(text)] });
const table = (...rows: string[][]) => ({
	type: "table",
	children: rows.map((row) => ({ type: "tr", children: row.map(cell) })),
});
const editable = () =>
	document.querySelector("[data-slate-editor]") as HTMLElement;

const mount = (
	content: unknown[],
	now: unknown[] | null = null,
	changes = false,
) =>
	render(<VersionPage changes={changes} content={content} pageNow={now} />, {
		wrapper: ToastProvider,
	});

describe("the page as it was", () => {
	it("shows it in the editor, to read only", async () => {
		mount([
			{ type: "h1", children: [{ text: "Garden first" }] },
			p("Dig in compost", { indent: 1, listStyleType: "disc" }),
			{ type: "toggle", id: "t", children: [{ text: "Seeds" }] },
			table(["a", "b"]),
			{
				type: "column_group",
				children: [
					{ type: "column", width: "50%", children: [p("left")] },
					{ type: "column", width: "50%", children: [p("right")] },
				],
			},
			{ type: "from_later", neoVoid: true, children: [{ text: "" }] },
		]);
		await waitFor(() => expect(editable().textContent).toContain("right"));
		expect(editable().getAttribute("contenteditable")).toBe("false");
		expect(editable().querySelector("h1")?.textContent).toBe("Garden first");
		expect(editable().querySelector("table")).toBeTruthy();
		expect(editable().textContent).toContain("Needs a newer neod");
		expect(screen.getByRole("region", { name: "The page then" })).toBeTruthy();
		// Nothing to edit with.
		expect(screen.queryByRole("toolbar")).toBeNull();
		// No paragraph is added at the end, as the editor of a page does.
		expect(editable().lastElementChild?.textContent).toContain("newer neod");
	});
});

describe("a version of an empty page", () => {
	// What the server keeps of a page nothing was ever written on: a text outside any block.
	const never = [{ text: "" }];

	it("shows a page that was never written on", async () => {
		mount(never);
		await waitFor(() =>
			expect(
				editable().querySelector('[data-slate-node="element"]'),
			).toBeTruthy(),
		);
		cleanup();
		mount(never, [p("written since")], true);
		await waitFor(() =>
			expect(editable().textContent).toContain("written since"),
		);
		expect(editable().querySelector("del")).toBeNull();
	});

	it("shows an empty page", async () => {
		mount([]);
		await waitFor(() =>
			expect(editable().querySelector("[data-slate-node]")).toBeTruthy(),
		);
	});

	it("shows what was written since, and an element that lost its text", async () => {
		mount([{ type: "p", children: [] }], [p("new")], true);
		await waitFor(() => expect(editable().textContent).toContain("new"));
		cleanup();
		mount([], [], true);
		expect(
			await screen.findByText("Nothing has changed since then."),
		).toBeTruthy();
	});
});

describe("a viewer that is drawn again", () => {
	// Filling a long page a second time takes minutes: it must not happen for nothing.
	const content = [p("one"), p("two")];
	const block = () => editable().querySelector('[data-slate-node="element"]');

	it("leaves the blocks alone when nothing is different", async () => {
		const view = mount(content);
		await waitFor(() => expect(block()).toBeTruthy());
		const first = block();
		view.rerender(
			<VersionPage changes={false} content={content} pageNow={null} />,
		);
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(block()).toBe(first);
	});

	it("leaves a comparison alone when the page reads the same", async () => {
		const view = mount(content, [p("one")], true);
		await waitFor(() => expect(block()).toBeTruthy());
		const first = block();
		view.rerender(
			<VersionPage changes content={content} pageNow={[p("one")]} />,
		);
		await act(() => new Promise((done) => setTimeout(done, 50)));
		expect(block()).toBe(first);
	});
});

describe("the changes since then", () => {
	const before = [
		p("before the first warm day."),
		p("Fix the fence"),
		table(["kept", "1"]),
		p("same"),
	];
	const now = [
		p("before the first warm weekend."),
		table(["kept", "2"]),
		p("same"),
		p("The drain needs a trench."),
		table(["new row"]),
	];

	it("marks words and blocks with more than colour", async () => {
		const { container } = mount(before, now, true);
		await waitFor(() =>
			expect(editable().textContent).toContain("The drain needs"),
		);
		expect(editable().querySelector("del")?.textContent).toContain("day");
		expect(editable().querySelector("ins")?.textContent).toContain("weekend");
		expect(editable().querySelector("del .sr-only")?.textContent).toBe(
			"Removed: ",
		);
		expect(editable().querySelector("ins .sr-only")?.textContent).toBe(
			"Added: ",
		);
		const added = [...editable().querySelectorAll(".nt-diff.is-added")];
		const removed = [...editable().querySelectorAll(".nt-diff.is-removed")];
		expect(removed.map((n) => n.textContent)).toEqual([
			expect.stringContaining("Removed: Fix the fence"),
		]);
		// The paragraph and the table, each marked once, with its own sign and word.
		expect(added).toHaveLength(2);
		expect(added[0]?.querySelector(".nt-diff-sign")?.textContent).toBe("+");
		expect(removed[0]?.querySelector(".nt-diff-sign")?.textContent).toBe("−");
		// A row of a table stays a row.
		expect(editable().querySelector("tbody > div")).toBeNull();
		expect(editable().querySelector("tr > div")).toBeNull();
		expect(screen.getByText(/is new since then/)).toBeTruthy();
		const results = await axe(container, {
			rules: {
				"color-contrast": { enabled: false },
				region: { enabled: false },
			},
		});
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("follows the page", async () => {
		const view = mount(before, before, true);
		expect(
			await screen.findByText("Nothing has changed since then."),
		).toBeTruthy();
		view.rerender(<VersionPage changes content={before} pageNow={now} />);
		await waitFor(() => expect(editable().textContent).toContain("weekend"));
		expect(screen.queryByText("Nothing has changed since then.")).toBeNull();
	});

	it("opens folded parts, so that no change is hidden", async () => {
		const page = (inner: string) => [
			{ type: "toggle", id: "t", children: [{ text: "Seeds" }] },
			p(inner, { indent: 1 }),
		];
		mount(page("tomatoes"), page("beans"), true);
		await waitFor(() => expect(editable().textContent).toContain("beans"));
	});

	it("says when only whole blocks are compared", async () => {
		const many = Array.from({ length: 3001 }, (_, i) => p(`line ${i}`));
		mount(many.slice(0, 2), many, true);
		expect(
			await screen.findByText(/only whole blocks are compared/),
		).toBeTruthy();
	}, 60_000);
});

/** jsdom has no `execCommand`: a `copy` event with a clipboard of its own, as a browser fires it. */
function clipboard() {
	const data: Record<string, string> = {};
	document.execCommand = vi.fn(() => {
		const event = new Event("copy", { bubbles: true, cancelable: true });
		Object.assign(event, {
			clipboardData: {
				setData: (type: string, value: string) => {
					data[type] = value;
				},
			},
		});
		document.body.dispatchEvent(event);
		return true;
	});
	return data;
}
const fragment = (data: Record<string, string>) =>
	JSON.parse(
		decodeURIComponent(atob(data["application/x-slate-fragment"] as string)),
	);

describe("copying", () => {
	it("puts blocks on the clipboard for the editor and as text", async () => {
		const data = clipboard();
		const done = await copyContent(
			[p("Zoë", { id: "x" }), p("two")],
			"<p>Zoë</p>",
		);
		expect(done).toBe(true);
		expect(fragment(data)).toEqual([p("Zoë"), p("two")]);
		expect(data["text/plain"]).toBe("Zoë\ntwo");
		expect(data["text/html"]).toContain("data-slate-fragment=");
	});

	it("copies the part that is selected with its pictures, for other programs", async () => {
		const data = clipboard();
		vi.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				({
					ok: true,
					headers: new Headers(),
					blob: async () => new Blob(["png"], { type: "image/png" }),
				}) as unknown as Response,
		);
		mount([
			p("Before"),
			{
				type: "img",
				url: "/api/notes/files/abcdefghij12",
				children: [{ text: "" }],
			},
			p("After the picture"),
		]);
		await waitFor(() => expect(editable().textContent).toContain("After"));
		const strings = [...editable().querySelectorAll("[data-slate-string]")];
		const range = document.createRange();
		range.setStart(strings[0]?.firstChild as Node, 0);
		range.setEnd(strings.at(-1)?.firstChild as Node, 5);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent(document, new Event("selectionchange"));
		await screen.findByRole("button", { name: "Copy this part" });
		await waitFor(() => expect(fetch).toHaveBeenCalled());
		// Pressed again until the bytes are there.
		await waitFor(async () => {
			await userEvent.click(
				screen.getByRole("button", { name: "Copy this part" }),
			);
			expect(data["text/html"]).toContain('src="data:image/png');
		});
	});

	it("copies the part that is selected", async () => {
		const data = clipboard();
		mount([p("Dig in compost"), p("Fix the fence")]);
		await waitFor(() => expect(editable().textContent).toContain("fence"));
		expect(screen.queryByRole("button", { name: "Copy this part" })).toBeNull();
		const strings = editable().querySelectorAll("[data-slate-string]");
		const range = document.createRange();
		range.setStart(strings[0]?.firstChild as Node, 7);
		range.setEnd(strings[1]?.firstChild as Node, 3);
		window.getSelection()?.removeAllRanges();
		window.getSelection()?.addRange(range);
		fireEvent(document, new Event("selectionchange"));
		await userEvent.click(
			await screen.findByRole("button", { name: "Copy this part" }),
		);
		expect(fragment(data)).toEqual([p("compost"), p("Fix")]);
	});
});

describe("the changes of a very long page", () => {
	const long = Array.from({ length: 900 }, (_, i) => p(`line ${i}`));

	it("are compared again only on request", async () => {
		const view = mount(long, long, true);
		await waitFor(() => expect(editable().textContent).toContain("line 899"));
		const now = [p("typed elsewhere"), ...long];
		view.rerender(<VersionPage changes content={long} pageNow={now} />);
		expect(screen.getByRole("status").textContent).toContain(
			"The page has changed",
		);
		expect(editable().textContent).not.toContain("typed elsewhere");
		await userEvent.click(
			screen.getByRole("button", { name: "Compare again" }),
		);
		await waitFor(() =>
			expect(editable().textContent).toContain("typed elsewhere"),
		);
		expect(screen.queryByRole("button", { name: "Compare again" })).toBeNull();
	}, 60_000);
});
