import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { traySummary, UploadTray } from "./UploadTray";
import type { FolderUploadItem, FolderUploads } from "./useFolderUploads";
import type { UploadItem, Uploads } from "./useUploads";

const file = (
	name: string,
	state: UploadItem["state"],
	extra: Partial<UploadItem> = {},
): UploadItem => ({
	id: Math.random(),
	dir: "/home/user",
	name,
	file: new File(["x"], name),
	state,
	loaded: 0,
	...extra,
});

const folder = (
	name: string,
	state: FolderUploadItem["state"],
): FolderUploadItem => ({
	id: Math.random(),
	dir: "/home/user",
	name,
	state,
	files: 4,
	dirs: 1,
	bytes: 400,
	doneFiles: 0,
	loaded: 0,
	conflicts: 0,
	skipped: 0,
});

const uploadsOf = (items: UploadItem[]) =>
	({
		items,
		replace: vi.fn(),
		skip: vi.fn(),
		retry: vi.fn(),
		cancel: vi.fn(),
		dismiss: vi.fn(),
		clearFinished: vi.fn(),
	}) as unknown as Uploads;
const foldersOf = (items: FolderUploadItem[]) =>
	({
		items,
		decide: vi.fn(),
		undo: vi.fn(),
		cancel: vi.fn(),
		dismiss: vi.fn(),
		clearFinished: vi.fn(),
	}) as unknown as FolderUploads;

describe("traySummary", () => {
	it("counts files and folders by state", () => {
		expect(
			traySummary(
				[
					file("a", "uploading"),
					file("b", "exists"),
					file("c", "error"),
					file("d", "done"),
				],
				[folder("e", "uploading"), folder("f", "done")],
			),
		).toBe("2 uploading, 1 already exist, 1 failed, 2 uploaded");
	});

	it("says what is waiting when nothing of those is going on", () => {
		expect(traySummary([file("a", "queued")], [])).toBe("1 waiting");
		expect(traySummary([file("a", "cancelled")], [])).toBe("Nothing running");
	});
});

describe("UploadTray", () => {
	it("is nothing without uploads, in either presentation", () => {
		const { container, rerender } = render(
			<UploadTray uploads={uploadsOf([])} folders={foldersOf([])} />,
		);
		expect(container.firstChild).toBeNull();
		rerender(
			<UploadTray uploads={uploadsOf([])} folders={foldersOf([])} compact />,
		);
		expect(container.firstChild).toBeNull();
	});

	it("is the window's foot on a wide frame: the list is there, no bar", () => {
		render(
			<UploadTray
				uploads={uploadsOf([file("a.txt", "uploading")])}
				folders={foldersOf([])}
			/>,
		);
		const tray = screen.getByRole("region", { name: "Uploads" });
		expect(within(tray).getByText("a.txt")).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Uploads/ })).toBeNull();
	});

	it("is a bar with the summary on a compact frame, and the bar opens the Uploads sheet", async () => {
		const user = userEvent.setup();
		const uploads = uploadsOf([
			file("a.txt", "uploading"),
			file("b.txt", "exists"),
		]);
		render(<UploadTray uploads={uploads} folders={foldersOf([])} compact />);
		const bar = screen.getByRole("button", { name: /^Uploads/ });
		expect(bar.textContent).toContain("1 uploading, 1 already exist");
		// the list is not on the screen until the bar is pressed
		expect(screen.queryByText("a.txt")).toBeNull();
		await user.click(bar);
		const sheet = await screen.findByRole("dialog", { name: "Uploads" });
		expect(within(sheet).getByText("a.txt")).toBeTruthy();
		// what the rows offer is offered in the sheet
		await user.click(within(sheet).getByRole("button", { name: "Skip" }));
		expect(uploads.skip).toHaveBeenCalled();
		await user.click(within(sheet).getByRole("button", { name: "Done" }));
		expect(screen.queryByRole("dialog", { name: "Uploads" })).toBeNull();
	});

	it("the sheet of a compact frame holds the folder uploads and Clear finished", async () => {
		const user = userEvent.setup();
		const folders = foldersOf([folder("photos", "done")]);
		render(<UploadTray uploads={uploadsOf([])} folders={folders} compact />);
		await user.click(screen.getByRole("button", { name: /^Uploads/ }));
		const sheet = await screen.findByRole("dialog", { name: "Uploads" });
		expect(within(sheet).getByText("photos")).toBeTruthy();
		await user.click(
			within(sheet).getByRole("button", { name: "Clear finished" }),
		);
		expect(folders.clearFinished).toHaveBeenCalled();
	});
});

describe("progress and the end of a transfer", () => {
	afterEach(() => vi.useRealTimers());

	it("says percent, speed and the time left of an upload that is going", () => {
		vi.useFakeTimers();
		vi.setSystemTime(10_000);
		const big = new File([new Uint8Array(10)], "big.bin");
		Object.defineProperty(big, "size", { value: 4_000_000 });
		render(
			<UploadTray
				uploads={uploadsOf([
					file("big.bin", "uploading", {
						file: big,
						loaded: 1_000_000,
						startedAt: 8000,
					}),
				])}
				folders={foldersOf([])}
			/>,
		);
		// 1 MB in 2 s: 500 kB/s, 3 MB left take 6 s
		expect(
			screen.getByText("1 MB of 4 MB · 25% · 500 kB/s · 6 s left"),
		).toBeTruthy();
	});

	it("a finished upload leaves the tray by itself after 10 s; a failed one stays", () => {
		vi.useFakeTimers();
		const uploads = uploadsOf([
			file("ok.txt", "done", { id: 1 }),
			file("bad.txt", "error", { id: 2, error: "No space" }),
		]);
		const folders = foldersOf([{ ...folder("photos", "done"), id: 3 }]);
		render(<UploadTray uploads={uploads} folders={folders} />);
		act(() => {
			vi.advanceTimersByTime(9_000);
		});
		expect(uploads.dismiss).not.toHaveBeenCalled();
		act(() => {
			vi.advanceTimersByTime(1_100);
		});
		expect(uploads.dismiss).toHaveBeenCalledTimes(1);
		expect(uploads.dismiss).toHaveBeenCalledWith(1);
		expect(folders.dismiss).toHaveBeenCalledWith(3);
	});

	it("in a split the tray names its pane", () => {
		render(
			<UploadTray
				uploads={uploadsOf([file("a.txt", "uploading")])}
				folders={foldersOf([])}
				paneLabel="Left pane"
			/>,
		);
		expect(
			screen.getByRole("region", { name: "Uploads, Left pane" }),
		).toBeTruthy();
	});
});
