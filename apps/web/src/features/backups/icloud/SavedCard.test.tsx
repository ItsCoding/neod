import type { ICloudLastRunView } from "@neo/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import "@/test/locale-en-gb";
import { SavedCard } from "./SavedCard";
import { namesWords, savedLine, took } from "./saved";

const AT = Date.UTC(2026, 11, 17, 3, 30, 0);
const run = (over: Partial<ICloudLastRunView> = {}): ICloudLastRunView => ({
	at: AT,
	checked: 100,
	downloaded: 12,
	bytes: 3_400_000_000,
	skippedCount: 0,
	skipped: [],
	versionsBytes: null,
	notes: [],
	immich: null,
	...over,
});

const FULL: ICloudLastRunView["summary"] = {
	photos: { items: 12_480, fresh: 7, bytes: 38_400_000_000 },
	sharedLibrary: { items: 310, fresh: 0, bytes: 900_000_000 },
	hidden: { items: 42, fresh: 1, bytes: 100_000_000 },
	sharedAlbums: { albums: 6, items: 128, fresh: 0, bytes: 400_000_000 },
	albums: { count: 27, names: ["Trip", "Party", "<b>Summer</b>"] },
	favorites: 311,
	drive: {
		folders: 240,
		files: 5_204,
		fresh: 5,
		bytes: 2_100_000_000,
		top: [
			{ name: "Documents", files: 3_100, bytes: 1_400_000_000 },
			{ name: "", files: 4, bytes: 4_000 },
		],
		topCount: 8,
	},
};

const view = (lastRun: ICloudLastRunView | null, onShowSkipped?: () => void) =>
	render(
		<SavedCard
			lastRun={lastRun}
			zone="UTC"
			{...(onShowSkipped ? { onShowSkipped } : {})}
		/>,
	);

describe("What was saved", () => {
	it("says there is nothing yet before the first run", () => {
		view(null);
		expect(screen.getByText("What was saved")).toBeTruthy();
		expect(screen.getByText(/Nothing has been copied yet/)).toBeTruthy();
	});

	it("shows when, how long and how much was added", () => {
		view(run({ durationMs: 4_380_000, summary: FULL }));
		const card = screen.getByTestId("bk-icloud-saved");
		expect(within(card).getByText(/03:30 · took 1 h 13 min/)).toBeTruthy();
		expect(within(card).getByText(/3\.4 GB added/)).toBeTruthy();
		expect(within(card).getByText(/12 files/)).toBeTruthy();
	});

	it("lists every part the summary holds, with counts and sizes", () => {
		view(run({ summary: FULL }));
		const card = screen.getByTestId("bk-icloud-saved");
		const text = card.textContent ?? "";
		expect(text).toContain("12,480 pictures");
		expect(text).toContain("38 GB");
		expect(text).toContain("7 new");
		expect(text).toContain("Hidden photos");
		expect(text).toContain("42 pictures");
		expect(text).toContain("Shared Photo Library");
		expect(text).toContain("310 pictures");
		expect(text).toContain("6 albums");
		expect(text).toContain("128 pictures");
		expect(text).toContain("Favorites");
		expect(text).toContain("311");
		expect(text).toContain("5,204 files in 240 folders");
	});

	it("names the albums as plain text and says how many more there are", () => {
		view(run({ summary: FULL }));
		// the markup in a name stays text
		expect(screen.getByText(/<b>Summer<\/b>/)).toBeTruthy();
		expect(document.querySelector("b")).toBeNull();
		expect(screen.getByText(/\+24 more/)).toBeTruthy();
	});

	it("lists the Drive folders with their files and sizes, and the ones left out", () => {
		view(run({ summary: FULL }));
		const list = screen.getByRole("list", { name: "Drive folders saved" });
		const rows = within(list).getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[0]?.textContent).toContain("Documents");
		expect(rows[0]?.textContent).toContain("3,100 files");
		expect(rows[0]?.textContent).toContain("1.4 GB");
		expect(rows[1]?.textContent).toContain("Files at the top");
		expect(rows[2]?.textContent).toBe("+6 more folders");
	});

	it("shows only what exists for a run that has no summary", () => {
		view(run());
		const card = screen.getByTestId("bk-icloud-saved");
		expect(within(card).getByText(/3\.4 GB added/)).toBeTruthy();
		expect(within(card).queryByText("Favorites")).toBeNull();
		expect(card.textContent).toContain(
			"This run did not say what the archive holds",
		);
		expect(card.textContent).not.toContain("NaN");
	});

	it("shows only the parts that are in the summary", () => {
		view(run({ summary: { photos: FULL?.photos as never } }));
		const card = screen.getByTestId("bk-icloud-saved");
		expect(card.textContent).toContain("12,480 pictures");
		expect(card.textContent).not.toContain("iCloud Drive");
		expect(card.textContent).not.toContain("Hidden photos");
	});

	it("points to the list of what could not be saved", async () => {
		const show = vi.fn();
		view(
			run({
				summary: FULL,
				skippedCount: 3,
				skipped: [{ path: "Drive/odd", reason: "unknown_type" }],
			}),
			show,
		);
		expect(screen.getByText("3 items could not be saved")).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Show the list" }),
		);
		expect(show).toHaveBeenCalledOnce();
	});

	it("says nothing about items that could not be saved when none could not", () => {
		view(run({ summary: FULL }));
		expect(screen.queryByText(/could not be saved/)).toBeNull();
		expect(screen.queryByRole("button", { name: "Show the list" })).toBeNull();
	});
});

describe("the words", () => {
	it("took", () => {
		expect(took(20_000)).toBe("20 s");
		expect(took(12 * 60_000)).toBe("12 min");
		expect(took(3_600_000)).toBe("1 h");
		expect(took(65 * 60_000)).toBe("1 h 5 min");
	});

	it("the names and the short line of the Overview row", () => {
		expect(namesWords(["a", "b"], 2)).toBe("a, b");
		expect(namesWords(["a", "b"], 9)).toBe("a, b +7 more");
		expect(savedLine(FULL)).toBe("12,960 pictures · 5,204 files");
		expect(savedLine(undefined)).toBe("");
		expect(savedLine({ drive: FULL?.drive as never })).toBe("5,204 files");
	});
});
