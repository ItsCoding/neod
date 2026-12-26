import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import type { FilesApi } from "./client";
import { FilePreview, type LinkedFiles } from "./FilePreview";

const CANNOT = "This browser cannot show this file.";

function show(
	path: string,
	siblings = [path],
	read = vi.fn(),
	readOnly = false,
) {
	const api = {
		read,
		where: {},
		key: (...parts: string[]) => ["files", ...parts],
		listKey: (p: string) => ["files", "list", p],
	} as unknown as FilesApi;
	const on = {
		onNavigate: vi.fn(),
		onEdit: vi.fn(),
		onDownload: vi.fn(),
		onClose: vi.fn(),
	};
	const client = new QueryClient();
	// StrictMode, as the app runs it
	const tree = (at: string) => (
		<StrictMode>
			<QueryClientProvider client={client}>
				<FilePreview
					path={at}
					siblings={siblings}
					api={api}
					readOnly={readOnly}
					{...on}
				/>
			</QueryClientProvider>
		</StrictMode>
	);
	const view = render(tree(path));
	return {
		...on,
		read,
		unmount: view.unmount,
		rerender: (at: string) => view.rerender(tree(at)),
	};
}

const dialog = () => screen.getByRole("dialog");
const media = (selector: string) =>
	dialog().querySelector(selector) as HTMLElement;
const button = (name: string) =>
	within(dialog()).getByRole("button", { name }) as HTMLButtonElement;
const SRC = (name: string) => `/api/files/preview?path=%2Fd%2F${name}`;

describe("FilePreview", () => {
	it.each([
		["a.png", "img"],
		["b.mp4", "video[controls]"],
		["c.mp3", "audio[controls]"],
	])(
		"shows %s, and says so when the browser cannot",
		async (name, selector) => {
			const user = userEvent.setup();
			const { onDownload } = show(`/d/${name}`);
			expect(media(selector).getAttribute("src")).toBe(SRC(name));
			expect(within(dialog()).queryByText(CANNOT)).toBeNull();
			fireEvent.error(media(selector));
			expect(within(dialog()).getByText(CANNOT)).toBeTruthy();
			expect(media(selector)).toBeNull();
			// the one in the message
			const offered = within(dialog()).getAllByRole("button", {
				name: "Download",
			});
			await user.click(offered[0] as HTMLElement);
			expect(onDownload).toHaveBeenCalledWith(`/d/${name}`);
		},
	);

	it("renders Markdown without HTML or images, and offers Edit", async () => {
		const user = userEvent.setup();
		const read = vi.fn().mockResolvedValue({
			kind: "text",
			content:
				'# Title\n\n<script>x</script><img src="http://e/y.png">\n\n![i](http://e/x.png)',
		});
		const { onEdit } = show("/d/r.md", ["/d/r.md"], read);
		expect(
			await within(dialog()).findByRole("heading", { name: "Title" }),
		).toBeTruthy();
		expect(read).toHaveBeenCalledWith("/d/r.md");
		expect(dialog().querySelector("script, img")).toBeNull();
		await user.click(button("Edit"));
		expect(onEdit).toHaveBeenCalledWith("/d/r.md");
		expect((await axe(dialog())).violations).toEqual([]);
	});

	it.each<[string, () => Promise<unknown>]>([
		["too large", async () => ({ kind: "toolarge", size: 3e6 })],
		["not text", async () => ({ kind: "binary", size: 3 })],
		["refused", () => Promise.reject(new Error("Permission denied"))],
	])("Markdown that is %s cannot be shown", async (_why, answer) => {
		show("/d/r.md", ["/d/r.md"], vi.fn(answer));
		expect(
			await within(dialog()).findByText("This file cannot be shown."),
		).toBeTruthy();
		expect(
			within(dialog()).getAllByRole("button", { name: "Download" }).length,
		).toBeGreaterThan(0);
	});

	const THREE = ["/d/a.png", "/d/b.png", "/d/c.png"];

	it("steps through the files of the folder, without wrapping", async () => {
		const user = userEvent.setup();
		const { onNavigate } = show("/d/a.png", THREE);
		expect(within(dialog()).getByText("1 of 3")).toBeTruthy();
		expect(button("Previous").disabled).toBe(true);
		await user.click(button("Next"));
		expect(onNavigate).toHaveBeenLastCalledWith("/d/b.png");
		onNavigate.mockClear();
		fireEvent.keyDown(button("Next"), { key: "ArrowRight" });
		expect(onNavigate).toHaveBeenLastCalledWith("/d/b.png");
		onNavigate.mockClear();
		fireEvent.keyDown(button("Next"), { key: "ArrowLeft" });
		// the browser's back and forward are left alone
		fireEvent.keyDown(button("Next"), { key: "ArrowRight", altKey: true });
		expect(onNavigate).not.toHaveBeenCalled();
		expect((await axe(dialog())).violations).toEqual([]);
	});

	it("has no next one at the end", () => {
		const { onNavigate } = show("/d/c.png", THREE);
		expect(button("Next").disabled).toBe(true);
		fireEvent.keyDown(button("Previous"), { key: "ArrowRight" });
		expect(onNavigate).not.toHaveBeenCalled();
		fireEvent.keyDown(button("Previous"), { key: "ArrowLeft" });
		expect(onNavigate).toHaveBeenCalledWith("/d/b.png");
	});

	it.each(["b.mp4", "c.mp3"])(
		"lets go of %s when it goes away, so that its stream ends",
		(name) => {
			const load = vi
				.spyOn(HTMLMediaElement.prototype, "load")
				.mockImplementation(() => {});
			const { unmount } = show(`/d/${name}`);
			const player = media("video, audio");
			// the development build runs effects twice: the file is still there afterwards
			expect(player.getAttribute("src")).toBe(SRC(name));
			load.mockClear();
			unmount();
			expect(player.hasAttribute("src")).toBe(false);
			expect(load).toHaveBeenCalledTimes(1);
			load.mockRestore();
		},
	);

	it("lets go of a video that is stepped away from", () => {
		const load = vi
			.spyOn(HTMLMediaElement.prototype, "load")
			.mockImplementation(() => {});
		const { rerender } = show("/d/a.mp4", ["/d/a.mp4", "/d/b.mp4"]);
		const first = media("video");
		rerender("/d/b.mp4");
		expect(first.hasAttribute("src")).toBe(false);
		expect(media("video").getAttribute("src")).toBe(SRC("b.mp4"));
		load.mockRestore();
	});

	it("has Edit for an SVG, not for a photo, and none when read-only", async () => {
		const user = userEvent.setup();
		const svg = show("/d/l.svg");
		await user.click(button("Edit"));
		expect(svg.onEdit).toHaveBeenCalledWith("/d/l.svg");
		svg.unmount();
		for (const [path, readOnly] of [
			["/d/a.png", false],
			["/d/l.svg", true],
			["/d/r.md", true],
		] as const) {
			const shown = show(
				path,
				[path],
				vi.fn(async () => ({ kind: "text", content: "x" })),
				readOnly,
			);
			expect(
				within(dialog()).queryByRole("button", { name: "Edit" }),
				path,
			).toBeNull();
			shown.unmount();
		}
	});

	it("leaves the arrow keys to a player that has the focus", () => {
		const { onNavigate } = show("/d/a.mp4", ["/d/a.mp4", "/d/b.mp4"]);
		fireEvent.keyDown(media("video"), { key: "ArrowRight" });
		expect(onNavigate).not.toHaveBeenCalled();
	});

	it("tells a picture that is stepped away from to stop loading, not the one that stays", () => {
		const { rerender, unmount } = show("/d/a.png", ["/d/a.png", "/d/b.png"]);
		const first = media("img");
		// the development build runs effects twice: the picture on the page keeps its address
		expect(first.getAttribute("src")).toBe(SRC("a.png"));
		rerender("/d/b.png");
		expect(first.hasAttribute("src")).toBe(false);
		const second = media("img");
		expect(second.getAttribute("src")).toBe(SRC("b.png"));
		unmount();
		expect(second.hasAttribute("src")).toBe(false);
	});
});

describe("FilePreview of a place that hands out links", () => {
	/** StrictMode, as the app runs it: what is asked for twice there would show here. */
	function linked(
		path: string,
		api: Partial<LinkedFiles>,
		client = new QueryClient(),
	) {
		return render(
			<StrictMode>
				<QueryClientProvider client={client}>
					<FilePreview
						path={path}
						siblings={[]}
						api={
							{
								key: (...parts) => ["linked", ...parts],
								link: vi.fn(),
								...api,
							} as LinkedFiles
						}
						readOnly
						onNavigate={vi.fn()}
						onDownload={vi.fn()}
						onClose={vi.fn()}
					/>
				</QueryClientProvider>
			</StrictMode>,
		);
	}

	it("shows one link, though effects run twice: the first asking is called off", async () => {
		const signals: AbortSignal[] = [];
		const link = vi.fn(async (_path: string, signal: AbortSignal) => {
			signals.push(signal);
			return `/link?ticket=${signals.length}`;
		});
		linked("/d/a.png", { link });
		const img = await within(dialog()).findByRole("img");
		expect(signals.filter((signal) => !signal.aborted)).toHaveLength(1);
		expect(img.getAttribute("src")).toBe(`/link?ticket=${signals.length}`);
		// no Previous and Next where there is nothing to step to
		expect(
			within(dialog()).queryByRole("button", { name: "Previous" }),
		).toBeNull();
	});

	it("leaves a playing film alone when the page reads everything again", async () => {
		let asked = 0;
		const link = vi.fn(async () => `/link?ticket=${++asked}`);
		const client = new QueryClient();
		linked("/d/b.mp4", { link }, client);
		await vi.waitFor(() => expect(media("video")).toBeTruthy());
		const video = media("video");
		const src = video.getAttribute("src");
		const made = link.mock.calls.length;
		await act(() => client.invalidateQueries());
		expect(media("video")).toBe(video);
		expect(video.getAttribute("src")).toBe(src);
		expect(link).toHaveBeenCalledTimes(made);
		// opened again by hand, it takes a new link
		fireEvent.error(video);
		await userEvent.setup().click(button("Try again"));
		await vi.waitFor(() =>
			expect(media("video")?.getAttribute("src")).not.toBe(src),
		);
	});

	it("shows any text read only, and stops its read when it goes away", async () => {
		const signals: AbortSignal[] = [];
		const text = vi.fn((_path: string, signal: AbortSignal) => {
			signals.push(signal);
			return new Promise<never>(() => {});
		});
		const view = linked("/d/notes.txt", { text });
		await vi.waitFor(() => expect(signals.length).toBeGreaterThan(0));
		view.unmount();
		await vi.waitFor(() =>
			expect(signals.every((signal) => signal.aborted)).toBe(true),
		);
	});

	it.each([
		[
			{ kind: "toolarge" as const, size: 3_000_000 },
			"more than is opened here",
		],
		[{ kind: "binary" as const, size: 3 }, "This file cannot be shown."],
	])(
		"says that %o is not shown, with Try again and Download",
		async (answer, words) => {
			linked("/d/r.md", { text: vi.fn(async () => answer) });
			await within(dialog()).findByText("This file cannot be shown.");
			expect(dialog().textContent).toContain(words);
			expect(button("Try again")).toBeTruthy();
		},
	);
});
