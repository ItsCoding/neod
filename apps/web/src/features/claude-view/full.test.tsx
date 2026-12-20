import type { ThreadItem, ToolCallItem, ToolResultView } from "@neo/server";
import {
	fireEvent,
	render,
	renderHook,
	screen,
	waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ full: vi.fn(), image: vi.fn() }));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		terminal: {
			claude: {
				full: { query: mocks.full },
				image: { query: mocks.image },
			},
		},
	},
}));

import { ToolCard } from "./cards/ToolCard";
import { FullContext, useFull } from "./full";
import { ItemRow } from "./ThreadRows";

const SESSION = "11111111-1111-4111-8111-111111111111";
const target = { terminalId: "t1", sessionId: SESSION };
const wrap = (children: ReactNode, value: typeof target | null = target) => (
	<FullContext.Provider value={value}>{children}</FullContext.Provider>
);

const CUT = "\n[... 99 more characters]";
const lines = (n: number) =>
	Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n");

function call(
	result: {
		text?: string;
		view?: ToolResultView;
		images?: number;
		persisted?: string;
		src?: number;
	},
	over: Partial<ToolCallItem> = {},
	input: unknown = { command: "ls" },
	name = "Bash",
): ToolCallItem {
	return {
		id: "toolu_1",
		at: "t",
		lane: "main",
		kind: "tool-call",
		messageId: "m",
		name,
		input,
		status: "done",
		src: 10,
		result: {
			at: "t",
			text: result.text ?? "",
			isError: false,
			truncated: false,
			images: result.images ?? 0,
			...(result.view ? { view: result.view } : {}),
			...(result.persisted ? { persisted: result.persisted } : {}),
			...(result.src !== undefined ? { src: result.src } : {}),
		},
		...over,
	} as ToolCallItem;
}

const open = () => fireEvent.click(screen.getAllByRole("button")[0] as Element);

beforeEach(() => {
	mocks.full.mockReset();
	mocks.image.mockReset();
});
afterEach(() => vi.restoreAllMocks());

describe("Show all", () => {
	it("fetches the whole stdout of a cut Bash result and folds it to 200 lines", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: lines(300),
			cut: false,
			bytes: 3000,
		});
		const item = call({
			text: `${lines(5)}${CUT}`,
			view: { stdout: `${lines(5)}${CUT}` },
			src: 42,
		});
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		await screen.findByText(/Show all 300 lines/);
		expect(mocks.full).toHaveBeenCalledWith({
			id: "t1",
			sessionId: SESSION,
			src: 42,
			itemId: "toolu_1",
			field: "stdout",
		});
		expect(screen.queryByText(/line 201/)).toBeNull();
	});

	it("says where the rest is when even the whole answer was cut", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: "head",
			cut: true,
			bytes: 1.5 * 1024 * 1024,
		});
		const item = call({
			text: `x${CUT}`,
			view: { stdout: `x${CUT}` },
			src: 42,
		});
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		await screen.findByText("The rest is in the terminal (1.5 MB)");
	});

	it("shows the error text when the fetch fails and offers it again", async () => {
		mocks.full.mockRejectedValueOnce(new Error("Open the chat view first"));
		const item = call({ text: `x${CUT}`, src: 42 }, {}, { command: "ls" });
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		await screen.findByText("Open the chat view first");
		expect(screen.getByRole("button", { name: "Show all" })).toBeTruthy();
	});

	it("never renders fetched text as HTML", async () => {
		const evil = '<img src="x" onerror="alert(1)"><b>bold</b>';
		mocks.full.mockResolvedValue({
			kind: "text",
			text: evil,
			cut: false,
			bytes: evil.length,
		});
		const item = call({ text: `x${CUT}`, src: 42 });
		const { container } = render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		await waitFor(() => expect(container.textContent).toContain("onerror"));
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("b")).toBeNull();
	});

	it("offers nothing without a src, in a lane, or without a session", () => {
		const cut = `x${CUT}`;
		const without = call({ text: cut });
		const view = render(wrap(<ToolCard item={without} live={false} />));
		open();
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
		view.unmount();
		const withSrc = call({ text: cut, src: 42 });
		const lane = render(wrap(<ToolCard item={withSrc} live={false} />, null));
		open();
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
		lane.unmount();
		render(<ToolCard item={withSrc} live={false} />);
		open();
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
	});

	it("fetches the whole input of a generic card whose input was cut", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: '{"a":1}',
			cut: false,
			bytes: 7,
		});
		const item = call({ text: "" }, {}, { blob: `long${CUT}` }, "mcp__x__tool");
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByText("input"));
		fireEvent.click(screen.getByRole("button", { name: "Show all" }));
		await waitFor(() =>
			expect(mocks.full).toHaveBeenCalledWith(
				expect.objectContaining({ src: 10, field: "input" }),
			),
		);
	});
});

describe("saved outputs", () => {
	it("opens the file Claude Code saved on a tap", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: "the saved text",
			cut: false,
			bytes: 14,
		});
		const item = call({
			text: "<persisted-output>",
			persisted: "15.8KB",
			view: { savedName: "abc.txt" },
			src: 42,
		});
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(
			screen.getByRole("button", { name: "Show saved output (15.8KB)" }),
		);
		await screen.findByText("the saved text");
		expect(mocks.full).toHaveBeenCalledWith(
			expect.objectContaining({ field: "saved", src: 42 }),
		);
	});
});

describe("images", () => {
	const URLS: string[] = [];
	beforeEach(() => {
		URLS.length = 0;
		let n = 0;
		URL.createObjectURL = vi.fn(() => {
			const url = `blob:test/${++n}`;
			URLS.push(url);
			return url;
		});
		URL.revokeObjectURL = vi.fn();
	});

	it("fetches an image only after the tap and revokes the URL on unmount", async () => {
		mocks.image.mockResolvedValue({
			mediaType: "image/png",
			part: 0,
			parts: 1,
			data: "QUJD",
		});
		const item = call({ images: 1, src: 42 });
		const { container, unmount } = render(
			wrap(<ToolCard item={item} live={false} />),
		);
		expect(mocks.image).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole("button", { name: "Show image" }));
		await waitFor(() => expect(container.querySelector("img")).not.toBeNull());
		expect(container.querySelector("img")?.getAttribute("src")).toBe(
			"blob:test/1",
		);
		expect(mocks.image).toHaveBeenCalledWith({
			id: "t1",
			sessionId: SESSION,
			src: 42,
			itemId: "toolu_1",
			index: 0,
			part: 0,
		});
		unmount();
		expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test/1");
	});

	it("keeps the old chip where images cannot be fetched", () => {
		render(<ToolCard item={call({ images: 2, src: 42 })} live={false} />);
		expect(screen.getByText("2 images not shown")).toBeTruthy();
	});

	it("gives a user message one button per image", () => {
		const item = {
			id: "u1",
			at: "t",
			lane: "main",
			kind: "user-message",
			text: "look",
			origin: "human",
			images: 2,
			src: 7,
		} as ThreadItem;
		render(wrap(<ItemRow item={item} live={false} />));
		expect(
			screen.getByRole("button", { name: "Show image 1 of 2" }),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Show image 2 of 2" }),
		).toBeTruthy();
	});

	it("joins the parts of one image into one blob of its type", async () => {
		mocks.image
			.mockResolvedValueOnce({
				mediaType: "image/png",
				part: 0,
				parts: 2,
				data: "QUJD",
			})
			.mockResolvedValueOnce({
				mediaType: "image/png",
				part: 1,
				parts: 2,
				data: "REVG",
			});
		let blob: Blob | undefined;
		URL.createObjectURL = vi.fn((b: Blob) => {
			blob = b;
			return "blob:joined";
		});
		const { result } = renderHook(() => useFull(), {
			wrapper: ({ children }) => wrap(children),
		});
		const url = await result.current?.image(42, "toolu_1", 0);
		expect(url).toBe("blob:joined");
		expect(blob?.size).toBe(6);
		expect(blob?.type).toBe("image/png");
		expect(mocks.image.mock.calls.map((c) => c[0].part)).toEqual([0, 1]);
	});

	it("refuses an image type that is not allowed", async () => {
		mocks.image.mockResolvedValue({
			mediaType: "image/svg+xml",
			part: 0,
			parts: 1,
			data: "QUJD",
		});
		const { result } = renderHook(() => useFull(), {
			wrapper: ({ children }) => wrap(children),
		});
		await expect(result.current?.image(42, "toolu_1", 0)).rejects.toThrow();
		expect(URL.createObjectURL).not.toHaveBeenCalled();
	});
});

describe("whole messages", () => {
	const item = (kind: string, extra: object = {}): ThreadItem =>
		({
			id: "m1",
			at: "t",
			lane: "main",
			kind,
			messageId: "m",
			text: `start${CUT}`,
			cut: true,
			src: 5,
			...extra,
		}) as ThreadItem;

	it("fetches the whole assistant text and draws it as Markdown", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: "the **whole** text",
			cut: false,
			bytes: 18,
		});
		const { container } = render(
			wrap(<ItemRow item={item("assistant-text")} live={false} />),
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Show the whole message" }),
		);
		await waitFor(() =>
			expect(container.querySelector("strong")).not.toBeNull(),
		);
		expect(mocks.full).toHaveBeenCalledWith(
			expect.objectContaining({ itemId: "m1", field: "text", src: 5 }),
		);
		expect(
			screen.queryByRole("button", { name: "Show the whole message" }),
		).toBeNull();
	});

	it("offers the button for a user message and keeps its text plain", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: "<b>x</b>",
			cut: true,
			bytes: 2 * 1024 * 1024,
		});
		const { container } = render(
			wrap(
				<ItemRow
					item={item("user-message", { origin: "human", images: 0 })}
					live={false}
				/>,
			),
		);
		fireEvent.click(
			screen.getByRole("button", { name: "Show the whole message" }),
		);
		await screen.findByText("The rest is in the terminal (2.0 MB)");
		expect(container.querySelector("b")).toBeNull();
	});

	it("offers nothing for an item that was not cut", () => {
		render(
			wrap(
				<ItemRow
					item={item("assistant-text", { cut: undefined, text: "short" })}
					live={false}
				/>,
			),
		);
		expect(
			screen.queryByRole("button", { name: "Show the whole message" }),
		).toBeNull();
	});
});

describe("diffs on demand", () => {
	it("Write without a patch offers the whole file", async () => {
		mocks.full.mockResolvedValue({
			kind: "text",
			text: "whole file",
			cut: false,
			bytes: 10,
		});
		const item = call(
			{ text: "ok", view: { writeType: "create" }, src: 42 },
			{},
			{ file_path: "/w/n.ts", content: `head${CUT}` },
			"Write",
		);
		render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(
			screen.getByRole("button", { name: "Show the whole file" }),
		);
		await screen.findByText("whole file");
		expect(mocks.full).toHaveBeenCalledWith(
			expect.objectContaining({ field: "content", src: 10, itemId: "toolu_1" }),
		);
	});

	it("an Edit whose patch was cut fetches the full diff", async () => {
		mocks.full.mockResolvedValue({
			kind: "patch",
			hunks: [
				{
					oldStart: 1,
					oldLines: 1,
					newStart: 1,
					newLines: 2,
					lines: ["-a", "+b", "+c"],
				},
			],
			cut: false,
		});
		const item = call(
			{
				text: "ok",
				src: 42,
				view: {
					patchTruncated: true,
					structuredPatch: [
						{
							oldStart: 1,
							oldLines: 1,
							newStart: 1,
							newLines: 1,
							lines: ["-a"],
						},
					],
				},
			},
			{},
			{ file_path: "/w/a.ts", old_string: "a", new_string: "b" },
			"Edit",
		);
		const { container } = render(wrap(<ToolCard item={item} live={false} />));
		open();
		fireEvent.click(screen.getByRole("button", { name: "Show the full diff" }));
		await waitFor(() =>
			expect(container.querySelectorAll(".cv-dl")).toHaveLength(3),
		);
		expect(mocks.full).toHaveBeenCalledWith(
			expect.objectContaining({ field: "patch", src: 42 }),
		);
	});
});
