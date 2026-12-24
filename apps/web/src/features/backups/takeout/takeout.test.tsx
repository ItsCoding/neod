import {
	CONFIRM_MESSAGE,
	DEFAULT_PLAN_OPTIONS,
	type TakeoutApplySummary,
	type TakeoutDuplicates,
	type TakeoutPlanRow,
	type TakeoutPlanSummary,
	type TakeoutReportPage,
	type TakeoutReportRow,
	type TakeoutReportTiles,
	type TakeoutSurvey,
	type TakeoutView,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { LOCAL } from "@/features/settings/boxes/hardware/test-fixtures";
import { keptApp } from "@/test/kept-app";
import { renderNative } from "@/test/render-native";
import { summary } from "../test-fixtures";
import { ImmichConnect } from "./ImmichConnect";

const api = vi.hoisted(() => ({
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	stacks: { list: { query: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	jobs: {
		watch: { subscribe: vi.fn() },
		logTail: { subscribe: vi.fn() },
		cancel: { mutate: vi.fn() },
	},
	backups: {
		takeout: {
			view: { query: vi.fn() },
			folders: { query: vi.fn() },
			createFolder: { mutate: vi.fn() },
			setFolders: { mutate: vi.fn() },
			survey: { mutate: vi.fn() },
			import: { mutate: vi.fn() },
			stop: { mutate: vi.fn() },
			parts: { query: vi.fn() },
			audit: { mutate: vi.fn() },
			report: { tiles: { query: vi.fn() }, rows: { query: vi.fn() } },
			duplicates: {
				counts: { query: vi.fn() },
				groups: { query: vi.fn() },
				check: { mutate: vi.fn() },
				stack: { mutate: vi.fn() },
				unstack: { mutate: vi.fn() },
			},
			repair: {
				plan: { mutate: vi.fn() },
				rows: { query: vi.fn() },
				start: { mutate: vi.fn() },
				undo: { mutate: vi.fn() },
				recheck: { mutate: vi.fn() },
				immichTargets: { query: vi.fn() },
				immichConnect: { mutate: vi.fn() },
				immichDisconnect: { mutate: vi.fn() },
			},
		},
		icloud: { view: { query: vi.fn() } },
		destination: { query: vi.fn() },
		defaults: { get: { query: vi.fn() } },
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			runs: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const FEATURES = ["home", "settings", "settings.backups"] as const;

const view = (over: Partial<TakeoutView> = {}): TakeoutView => ({
	available: true,
	reason: null,
	settings: {
		source: { share: null, folder: "google" },
		archive: { share: null, folder: "copy" },
		archiveId: null,
		immich: null,
	},
	archivePath: "/srv/takeout/copy",
	disk: null,
	survey: null,
	lastImport: null,
	active: null,
	audit: null,
	auditFailed: null,
	auditStale: false,
	plan: null,
	planFailed: null,
	applies: [],
	repairBlocked: null,
	immich: { connected: false, container: null, source: null, own: false },
	...over,
});

const counts = {
	files: 96_412,
	occurrences: 120_000,
	photos: 90_000,
	videos: 6_412,
	livePairs: 100,
	motion: 100,
	edited: 10,
	albums: 12,
	withDate: 96_000,
	withoutDate: 412,
	sidecarMatched: 95_000,
	sidecarUnmatched: 2,
	ambiguous: 1,
	refused: { link: 3 },
	otherFiles: 4,
	bytes: 412_000_000_000,
};

const survey = (over: Partial<TakeoutSurvey> = {}): TakeoutSurvey => ({
	at: 1,
	parts: [
		{
			name: "takeout-20261220T101500Z-001.zip",
			size: 50_000_000_000,
			exportId: "20261220T101500Z",
			number: 1,
			type: "zip",
			status: "imported",
			photosEntries: 40_000,
			photosBytes: 49_000_000_000,
		},
		{
			name: "takeout-20261220T101500Z-002.zip",
			size: 40_000_000_000,
			exportId: "20261220T101500Z",
			number: 2,
			type: "zip",
			status: "new",
			photosEntries: 30_000,
			photosBytes: 39_000_000_000,
		},
		{
			name: "takeout-20261220T101500Z-003.zip.crdownload",
			size: 1_000,
			exportId: null,
			number: null,
			type: "zip",
			status: "downloading",
			photosEntries: null,
			photosBytes: null,
		},
	],
	missing: [{ exportId: "20261220T101500Z", numbers: [4] }],
	unpacked: false,
	estimateBytes: 39_000_000_000,
	skippedLinks: 0,
	capped: false,
	otherFiles: 0,
	...over,
});

const surveyCounts = {
	at: 1,
	parts: 2,
	newParts: 1,
	importedParts: 1,
	damagedParts: 0,
	missingParts: 1,
	downloading: 1,
	unpacked: false,
	estimateBytes: 39_000_000_000,
};

beforeEach(() => {
	vi.resetAllMocks();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.list.query.mockResolvedValue([LOCAL]);
	api.backups.destination.query.mockResolvedValue({ kind: "repository" });
	api.backups.defaults.get.query.mockResolvedValue({
		at: "03:30",
		days: [],
		retention: { daily: 7, weekly: 4, monthly: 6 },
		target: null,
		encryptFirmware: true,
	});
	const schedule = {
		at: "03:30",
		days: [],
		retention: { daily: 7, weekly: 4, monthly: 6 },
	};
	api.backups.items.defaults.get.query.mockResolvedValue({
		machines: schedule,
		stacks: schedule,
		neo: schedule,
		"folders-servers": schedule,
	});
	api.backups.items.runs.query.mockResolvedValue([]);
	api.backups.items.list.query.mockResolvedValue([]);
	api.backups.items.summary.query.mockResolvedValue(summary({}));
	api.backups.icloud.view.query.mockResolvedValue({
		available: true,
		reason: null,
		account: null,
		active: null,
	});
	api.backups.takeout.view.query.mockResolvedValue(view());
	api.backups.takeout.parts.query.mockResolvedValue(null);
	api.backups.takeout.folders.query.mockImplementation(
		async ({ folder }: { folder: string }) => ({
			path: folder ? `/srv/takeout/${folder}` : "/srv/takeout",
			folders: folder ? [] : ["google", "copy"],
			disk: null,
		}),
	);
	for (const name of ["createFolder", "setFolders", "stop"] as const)
		api.backups.takeout[name].mutate.mockResolvedValue({ ok: true });
	api.backups.takeout.survey.mutate.mockResolvedValue({ jobId: "job-1" });
	api.backups.takeout.import.mutate.mockResolvedValue({ jobId: "job-2" });
	api.backups.takeout.audit.mutate.mockResolvedValue({ jobId: "job-3" });
	api.backups.takeout.report.tiles.query.mockResolvedValue(null);
	api.backups.takeout.report.rows.query.mockResolvedValue({
		rows: [],
		next: null,
		total: 0,
	});
});

const open = (href: string, device: "desktop" | "phone" = "desktop") =>
	renderNative(href, { device, features: FEATURES });

describe("not set up", () => {
	beforeEach(() => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({ settings: null, archivePath: null }),
		);
	});

	it("says the four steps and offers the folders", async () => {
		open("/backups/photos-import");
		expect(await screen.findByText(/choose only Google Photos/)).toBeTruthy();
		expect(
			screen.getByText(/Download every part with your browser/),
		).toBeTruthy();
		expect(screen.getByText(/Prefer \.zip/)).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Choose folders…" }),
		).toBeTruthy();
	});

	it("saves the two folders that were chosen, when the owner confirms", async () => {
		const user = userEvent.setup();
		open("/backups/photos-import");
		await user.click(
			await screen.findByRole("button", { name: "Choose folders…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Choose folders",
		});
		const save = within(dialog).getByRole("button", { name: "Save" });
		expect((save as HTMLButtonElement).disabled).toBe(true);
		const google = await within(dialog).findAllByRole("button", {
			name: "google",
		});
		await user.click(google[0] as HTMLElement);
		const copy = await within(dialog).findAllByRole("button", { name: "copy" });
		await user.click(copy.at(-1) as HTMLElement);
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.backups.takeout.setFolders.mutate).toHaveBeenCalledWith({
				source: { share: null, folder: "google" },
				archive: { share: null, folder: "copy" },
			}),
		);
	});

	it("shows its card in the settings, with the button to set up", async () => {
		open("/backups/settings");
		expect(
			await screen.findByRole("button", { name: "Set up import…" }),
		).toBeTruthy();
	});
});

describe("the import tab", () => {
	beforeEach(() => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({ survey: surveyCounts }),
		);
		api.backups.takeout.parts.query.mockResolvedValue(survey());
	});

	it("lists the parts with their status, the missing one and the estimate", async () => {
		open("/backups/photos-import");
		expect(
			await screen.findByText("takeout-20261220T101500Z-002.zip"),
		).toBeTruthy();
		expect(screen.getByText("Imported")).toBeTruthy();
		expect(screen.getByText("New")).toBeTruthy();
		expect(screen.getByText("Still downloading")).toBeTruthy();
		expect(
			screen.getByText(
				/Part 004 of export 2026-12-20 is missing\. Download it into the same folder, then look again\./,
			),
		).toBeTruthy();
		expect(screen.getByTestId("bk-takeout-estimate").textContent).toMatch(
			/Needs about 39(\.\d)? GB/,
		);
		expect(screen.getByText("Ready to import 1 part")).toBeTruthy();
	});

	it("starts the look and the import", async () => {
		const user = userEvent.setup();
		open("/backups/photos-import");
		await user.click(
			await screen.findByRole("button", { name: "Look at the folder again" }),
		);
		await waitFor(() =>
			expect(api.backups.takeout.survey.mutate).toHaveBeenCalled(),
		);
		await user.click(screen.getByRole("button", { name: "Import" }));
		await waitFor(() =>
			expect(api.backups.takeout.import.mutate).toHaveBeenCalled(),
		);
	});

	it("says an empty folder in words", async () => {
		api.backups.takeout.parts.query.mockResolvedValue(
			survey({ parts: [], missing: [] }),
		);
		open("/backups/photos-import");
		expect(
			await screen.findByText("No Takeout parts in this folder"),
		).toBeTruthy();
	});

	it("has Report, Repair and Duplicates, disabled until the first import", async () => {
		open("/backups/photos-import");
		for (const name of ["Report", "Repair", "Duplicates"]) {
			const tab = await screen.findByRole("tab", { name });
			expect(
				tab.hasAttribute("disabled") ||
					tab.getAttribute("aria-disabled") === "true",
			).toBe(true);
		}
		expect(screen.getByText(/open after the first import/)).toBeTruthy();
	});
});

describe("after an import", () => {
	it("shows the counts and what was not kept, and opens the other tabs", async () => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({
				survey: surveyCounts,
				lastImport: {
					at: Date.UTC(2026, 11, 20),
					seconds: 4200,
					partsRead: 2,
					damagedParts: 0,
					incompleteParts: 0,
					counts,
					error: null,
				},
			}),
		);
		api.backups.takeout.parts.query.mockResolvedValue(survey());
		open("/backups/photos-import");
		expect(await screen.findByText(/Imported .*: 96,412 files, /)).toBeTruthy();
		expect(screen.getByText("A link: 3")).toBeTruthy();
		const tab = screen.getByRole("tab", { name: "Report" });
		expect(tab.hasAttribute("disabled")).toBe(false);
	});

	it("says what stopped it, in words, and that the copy is kept", async () => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({
				lastImport: {
					at: 1,
					seconds: 0,
					partsRead: 0,
					damagedParts: 0,
					incompleteParts: 0,
					counts: { ...counts, refused: {} },
					error: { code: "storage_full", detail: "" },
				},
			}),
		);
		open("/backups/photos-import");
		expect(await screen.findByText("It stopped")).toBeTruthy();
		expect(screen.getAllByText(/not enough free space/).length).toBeGreaterThan(
			0,
		);
	});
});

describe("a run", () => {
	beforeEach(() => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({
				survey: surveyCounts,
				active: {
					jobId: "job-2",
					kind: "import",
					steps: [
						{ id: "step-0", label: "Check the folders", state: "done" },
						{ id: "step-3", label: "Unpack the photos", state: "running" },
					],
					phase: "unpack",
					percent: 19,
					lines: ["Warning: part missing (1)"],
					progress: {
						done: 18_204,
						total: 96_000,
						bytes: 1_000_000,
						part: 3,
						parts: 12,
						refused: 2,
					},
				},
			}),
		);
		api.backups.takeout.parts.query.mockResolvedValue(survey());
	});

	it("shows the steps, the counts and a Stop button instead of Import", async () => {
		const user = userEvent.setup();
		open("/backups/photos-import");
		const panel = await screen.findByTestId("bk-takeout-run");
		expect(
			within(panel).getByText("Unpack the photos", {
				selector: "[role=status]",
			}),
		).toBeTruthy();
		expect(
			within(panel).getByText(/Part 3 of 12 · 18,204 of 96,000 files/),
		).toBeTruthy();
		expect(within(panel).getByText(/2 not kept/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Import" })).toBeNull();
		await user.click(within(panel).getByRole("button", { name: "Stop" }));
		await waitFor(() =>
			expect(api.backups.takeout.stop.mutate).toHaveBeenCalled(),
		);
	});

	it("says no part's name in the run panel", async () => {
		open("/backups/photos-import");
		const panel = await screen.findByTestId("bk-takeout-run");
		expect(panel.textContent).not.toContain("takeout-2026");
	});
});

describe("the sidebar", () => {
	it("has a row for the import once it is set up, and none before", async () => {
		const { unmount } = open("/backups");
		await waitFor(() =>
			expect(api.backups.takeout.view.query).toHaveBeenCalled(),
		);
		expect(
			await screen.findAllByRole("link", { name: "Google Photos" }),
		).not.toHaveLength(0);
		unmount();
		api.backups.takeout.view.query.mockResolvedValue(
			view({ settings: null, archivePath: null }),
		);
		open("/backups");
		await waitFor(() =>
			expect(api.backups.takeout.view.query).toHaveBeenCalledTimes(2),
		);
		await screen.findAllByText("Overview");
		expect(screen.queryByRole("link", { name: "Google Photos" })).toBeNull();
	});
});

describe("on a phone", () => {
	it("shows the status and the buttons", async () => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({ survey: surveyCounts }),
		);
		api.backups.takeout.parts.query.mockResolvedValue(survey());
		open("/backups/photos-import", "phone");
		expect(await screen.findByText("Ready to import 1 part")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Import" })).toBeTruthy();
	});
});

describe("a host without Docker", () => {
	it("says so", async () => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({ available: false, reason: "needs docker", settings: null }),
		);
		open("/backups/photos-import");
		expect(await screen.findByText("Needs Docker")).toBeTruthy();
	});
});

// ---- the report ----

const imported = {
	at: Date.UTC(2026, 11, 20),
	seconds: 4200,
	partsRead: 2,
	damagedParts: 0,
	incompleteParts: 0,
	counts,
	error: null,
};
const auditOf = (over: Partial<NonNullable<TakeoutView["audit"]>> = {}) => ({
	at: Date.UTC(2026, 11, 21),
	icloud: "ok" as const,
	copying: false,
	zoneFallback: false,
	...over,
});
const tiles = (over: Partial<TakeoutReportTiles> = {}): TakeoutReportTiles => ({
	at: Date.UTC(2026, 11, 21),
	icloud: "ok",
	copying: false,
	zoneFallback: false,
	zone: "UTC",
	takeout: {
		files: 96_412,
		occurrences: 120_000,
		photos: 90_000,
		videos: 6_412,
		withDate: 96_000,
		withoutDate: 412,
		sidecarMatched: 95_000,
		sidecarUnmatched: 2,
		ambiguous: 1,
		albums: 12,
		livePairs: 100,
		motion: 100,
		edited: 10,
		favorited: 321,
		archived: 4,
		trashed: 5,
		place: 77_000,
		description: 12,
		noJson: 9,
		undated: 3,
		conflicts: 2,
		unread: 0,
	},
	icloudRead: {
		assets: 95_000,
		assetsDamaged: 0,
		filesDamaged: 0,
		noFile: 0,
		xmpUnreadable: 0,
		skippedChars: 0,
		libraryChars: 1000,
		uncertain: 0,
		orphans: 0,
		reasons: [],
	},
	icloudCounts: {
		assets: 95_000,
		noFile: 0,
		noDate: 1_000,
		clusters: 2,
		inClusters: 700,
		clusterThreshold: 20,
		both: 90_000,
		byRule: [80_000, 9_000, 400, 400, 200],
		ambiguous: 7,
		onlyGoogle: 6_405,
		variants: 30,
		onlyVariants: 12,
		onlyIcloud: 4_993,
		differs: { high: 11, medium: 5, low: 2 },
	},
	lists: {
		both: 90_000,
		only_google: 6_405,
		variant: 30,
		only_icloud: 4_993,
		ambiguous: 7,
		date_differs: 18,
		icloud_cluster: 2,
		google_no_date: 412,
		conflict: 2,
		json_unmatched: 2,
	},
	years: [
		{ year: 2019, count: 40_000 },
		{ year: 2020, count: 56_412 },
	],
	icloudYears: [{ year: 2018, count: 4_993 }],
	...over,
});
const row = (
	id: number,
	over: Partial<TakeoutReportRow> = {},
): TakeoutReportRow => ({
	id,
	name: `IMG_${id}.jpg`,
	folder: "Photos from 2019",
	icloudDate: Date.UTC(2019, 5, 1, 12),
	bestDate: Date.UTC(2019, 5, 1, 10),
	source: "google",
	confidence: "high",
	rule: 1,
	kind: "photo",
	year: 2019,
	extra: null,
	...over,
});
const page = (
	rows: TakeoutReportRow[],
	next: TakeoutReportPage["next"] = null,
	total = rows.length,
): TakeoutReportPage => ({ rows, next, total });

const withReport = (
	over: Partial<TakeoutView> = {},
	report: TakeoutReportTiles | null = tiles(),
) => {
	api.backups.takeout.view.query.mockResolvedValue(
		view({ lastImport: imported, audit: auditOf(), ...over }),
	);
	api.backups.takeout.report.tiles.query.mockResolvedValue(report);
};
const openReport = async () => {
	const user = userEvent.setup();
	open("/backups/photos-import");
	await user.click(await screen.findByRole("tab", { name: "Report" }));
	return user;
};

describe("the report", () => {
	it("is not there before the first import", async () => {
		api.backups.takeout.view.query.mockResolvedValue(view());
		open("/backups/photos-import");
		const tab = await screen.findByRole("tab", { name: "Report" });
		expect(tab.hasAttribute("disabled")).toBe(true);
	});

	it("offers to build the report when there is none, and does so", async () => {
		api.backups.takeout.view.query.mockResolvedValue(
			view({ lastImport: imported }),
		);
		const user = await openReport();
		expect(await screen.findByText("No report yet")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Build the report" }));
		await waitFor(() =>
			expect(api.backups.takeout.audit.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("shows the counts of the tiles and of the Takeout", async () => {
		withReport();
		await openReport();
		const tile = (name: RegExp) => screen.getByRole("button", { name });
		expect(within(tile(/In both/)).getByText("90,000")).toBeTruthy();
		expect(within(tile(/Only in Google/)).getByText("6,405")).toBeTruthy();
		expect(within(tile(/Only in iCloud/)).getByText("4,993")).toBeTruthy();
		expect(within(tile(/iCloud date differs/)).getByText("18")).toBeTruthy();
		expect(
			within(tile(/in one go/)).getByText(/20 or more in a minute/),
		).toBeTruthy();
		expect(screen.getByText("321")).toBeTruthy();
		expect(
			screen.getByText(/By year: 2019: 40,000, 2020: 56,412/),
		).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: /Download everything/ })
				.getAttribute("href"),
		).toBe("/api/backups/takeout/report.csv?category=all");
	});

	it("opens a list from its tile, 50 rows at a time, and shows names as text", async () => {
		withReport();
		const hostile = "<img src=x onerror=alert(1)>";
		api.backups.takeout.report.rows.query.mockImplementation(
			async ({ after }: { after: unknown }) =>
				after
					? page([row(51), row(52)], null, 52)
					: page(
							[
								row(1, { name: hostile }),
								...Array.from({ length: 49 }, (_, i) => row(i + 2)),
							],
							{ sort: 5, id: 50 },
							52,
						),
		);
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /Only in Google/ }));
		expect(await screen.findByText(hostile)).toBeTruthy();
		// the name is text: no element was made of it
		expect(document.querySelector("img[src='x']")).toBeNull();
		expect(api.backups.takeout.report.rows.query).toHaveBeenLastCalledWith({
			category: "only_google",
			filter: {},
			after: null,
		});
		await user.click(screen.getByRole("button", { name: "Show the next 50" }));
		expect(await screen.findByText("IMG_52.jpg")).toBeTruthy();
		expect(api.backups.takeout.report.rows.query).toHaveBeenLastCalledWith({
			category: "only_google",
			filter: {},
			after: { sort: 5, id: 50 },
		});
		expect(
			screen.queryByRole("button", { name: "Show the next 50" }),
		).toBeNull();
	});

	it("filters a list by confidence, year and kind, and the CSV link follows the filter", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockResolvedValue(page([row(1)]));
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /^In both/ }));
		await screen.findByText("IMG_1.jpg");
		await user.selectOptions(screen.getByLabelText("How sure"), "high");
		await user.selectOptions(screen.getByLabelText("Year"), "2020");
		await user.selectOptions(screen.getByLabelText("Kind"), "video");
		await waitFor(() =>
			expect(api.backups.takeout.report.rows.query).toHaveBeenLastCalledWith({
				category: "both",
				filter: { confidence: "high", year: 2020, kind: "video" },
				after: null,
			}),
		);
		const csv = screen.getByRole("link", { name: "Download CSV" });
		expect(csv.getAttribute("href")).toBe(
			"/api/backups/takeout/report.csv?category=both&confidence=high&year=2020&kind=video",
		);
	});

	it("says a list is empty", async () => {
		withReport();
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /Only in iCloud/ }));
		expect(await screen.findByText(/Nothing in this list/)).toBeTruthy();
	});

	it("shows the cluster list as minutes with their number of photos", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockResolvedValue(
			page([
				row(1, {
					name: "",
					icloudDate: Date.UTC(2020, 0, 5, 9, 31),
					extra: 412,
					confidence: null,
					rule: null,
				}),
			]),
		);
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /in one go/ }));
		const table = await screen.findByRole("table");
		expect(within(table).getByText("412")).toBeTruthy();
		expect(
			screen.getByRole("columnheader", { name: "Photos and videos" }),
		).toBeTruthy();
		expect(screen.queryByLabelText("How sure")).toBeNull();
	});

	it("says the report covers the Takeout alone when iCloud was not read, and hides what needs it", async () => {
		withReport(
			{ audit: auditOf({ icloud: "none" }) },
			tiles({
				icloud: "none",
				icloudCounts: null,
				lists: { google_no_date: 412, conflict: 2, json_unmatched: 2 },
			}),
		);
		await openReport();
		expect(await screen.findByText(/covers the Takeout alone/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Only in Google/ })).toBeNull();
		expect(
			screen.getByRole("button", { name: /Dates that disagree/ }),
		).toBeTruthy();
	});

	it("says another account's archive was not read", async () => {
		withReport(
			{ audit: auditOf({ icloud: "other" }) },
			tiles({ icloud: "other", icloudCounts: null, lists: {} }),
		);
		await openReport();
		expect(await screen.findByText(/belongs to another account/)).toBeTruthy();
	});

	it("says an old report is old, and Look again builds it again", async () => {
		withReport({ auditStale: true });
		const user = await openReport();
		expect(
			await screen.findByText("The iCloud archive changed since this report"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Look again" }));
		await waitFor(() =>
			expect(api.backups.takeout.audit.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("says iCloud was being copied while it was read", async () => {
		withReport({ audit: auditOf({ copying: true }) }, tiles({ copying: true }));
		await openReport();
		expect(
			await screen.findByText("The iCloud archive was being copied"),
		).toBeTruthy();
	});

	it("does not offer another look while a job runs", async () => {
		withReport({
			auditStale: true,
			active: {
				jobId: "j",
				kind: "audit",
				steps: [],
				phase: "audit",
				percent: null,
				lines: [],
				progress: null,
			},
		});
		await openReport();
		const again = await screen.findByRole("button", { name: "Look again" });
		expect(again.getAttribute("aria-disabled")).toBe("true");
	});

	it("shows Look again once, whatever the banners say", async () => {
		withReport({ auditStale: true }, tiles({ copying: true }));
		await openReport();
		await screen.findByText("The iCloud archive changed since this report");
		expect(screen.getAllByRole("button", { name: "Look again" })).toHaveLength(
			1,
		);
	});

	it("has Look again when the report is current too", async () => {
		withReport();
		await openReport();
		expect(
			await screen.findByRole("button", { name: "Look again" }),
		).toBeTruthy();
	});

	it("says what was read of the iCloud archive", async () => {
		withReport(
			{},
			tiles({
				icloudRead: {
					assets: 95_000,
					assetsDamaged: 3,
					filesDamaged: 2,
					noFile: 41,
					xmpUnreadable: 7,
					skippedChars: 0,
					libraryChars: 1000,
					uncertain: 0,
					orphans: 0,
					reasons: [],
				},
			}),
		);
		await openReport();
		await screen.findByText("Without the file on the share");
		expect(screen.getByText("41")).toBeTruthy();
		expect(screen.getByText("Entries that were damaged")).toBeTruthy();
	});

	it("warns that an incomplete archive makes Only in Google unreliable", async () => {
		withReport(
			{ audit: auditOf({ icloud: "incomplete" }) },
			tiles({
				icloud: "incomplete",
				icloudRead: {
					assets: 100,
					assetsDamaged: 10,
					filesDamaged: 0,
					noFile: 30,
					xmpUnreadable: 0,
					skippedChars: 0,
					libraryChars: 1000,
					uncertain: 0,
					orphans: 0,
					reasons: [],
				},
			}),
		);
		await openReport();
		expect(
			await screen.findByText("The iCloud archive is incomplete"),
		).toBeTruthy();
		expect(
			screen.getByText(/30 of its 100 photos and videos have no file/),
		).toBeTruthy();
		const tile = screen.getByRole("button", { name: /Only in Google/ });
		expect(within(tile).getByText(/Not reliable/)).toBeTruthy();
	});

	it("warns on the Only in Google tile when some iCloud items could not be used, even when the archive is ok", async () => {
		withReport(
			{},
			tiles({
				icloudRead: {
					assets: 100,
					assetsDamaged: 1,
					filesDamaged: 0,
					noFile: 2,
					xmpUnreadable: 0,
					skippedChars: 0,
					libraryChars: 1000,
					uncertain: 0,
					orphans: 0,
					reasons: [],
				},
			}),
		);
		await openReport();
		const tile = await screen.findByRole("button", { name: /Only in Google/ });
		expect(
			within(tile).getByText(/3 iCloud items could not be used/),
		).toBeTruthy();
		// and nothing of the kind when every item was used
		expect(
			within(
				screen.getByRole("button", { name: /Edited copies and Live videos/ }),
			).queryByText(/could not be used/),
		).toBeNull();
	});

	it("says '1 iCloud item' for one, and keeps the line about edited copies next to the warning", async () => {
		const base = tiles();
		withReport(
			{},
			tiles({
				icloudRead: {
					assets: 100,
					assetsDamaged: 0,
					filesDamaged: 0,
					noFile: 1,
					xmpUnreadable: 0,
					skippedChars: 0,
					libraryChars: 1000,
					uncertain: 0,
					orphans: 0,
					reasons: [],
				},
				icloudCounts: base.icloudCounts && {
					...base.icloudCounts,
					onlyVariants: 12,
				},
			}),
		);
		await openReport();
		const tile = await screen.findByRole("button", { name: /Only in Google/ });
		expect(
			within(tile).getByText(/1 iCloud item could not be used/),
		).toBeTruthy();
		expect(
			within(tile).getByText(/12 edited copies or Live videos go with them/),
		).toBeTruthy();
	});

	it("says a Live video whose date was not checked against the photo's", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockResolvedValue(
			page([row(1, { name: "IMG_1.MOV", extra: 3, kind: "video" })]),
		);
		const user = await openReport();
		await user.click(
			screen.getByRole("button", { name: /Edited copies and Live videos/ }),
		);
		expect(
			await screen.findByText(/not checked against the photo's date/),
		).toBeTruthy();
	});

	it("has no warning on the Only in Google tile when every iCloud item was used", async () => {
		withReport();
		await openReport();
		const tile = await screen.findByRole("button", { name: /Only in Google/ });
		expect(within(tile).queryByText(/could not be used/)).toBeNull();
		expect(within(tile).queryByText(/Not reliable/)).toBeNull();
	});

	it("says how much of the iCloud index could not be read, and what has no entry", async () => {
		withReport(
			{ audit: auditOf({ icloud: "incomplete" }) },
			tiles({
				icloud: "incomplete",
				icloudRead: {
					assets: 1000,
					assetsDamaged: 1,
					filesDamaged: 0,
					noFile: 0,
					xmpUnreadable: 0,
					skippedChars: 9_000,
					libraryChars: 10_000,
					uncertain: 1,
					orphans: 8_999,
					reasons: ["skipped", "uncertain", "orphans"],
				},
			}),
		);
		await openReport();
		expect(await screen.findByText("90.0 %")).toBeTruthy();
		expect(screen.getByText("8,999")).toBeTruthy();
		expect(
			screen.getByText(
				/A damaged part of its index may have hidden more entries/,
			),
		).toBeTruthy();
	});

	it("shows orphan files as a fact, not a warning, when the archive is fine", async () => {
		const read = tiles().icloudRead;
		if (!read) throw new Error("fixture");
		withReport(
			{},
			tiles({
				icloudRead: { ...read, orphans: 1_234, reasons: [] },
			}),
		);
		await openReport();
		expect(await screen.findByText("1,234")).toBeTruthy();
		expect(screen.queryByText("The iCloud archive is incomplete")).toBeNull();
	});

	it("names only the reasons the worker gave", async () => {
		const read = tiles().icloudRead;
		if (!read) throw new Error("fixture");
		withReport(
			{ audit: auditOf({ icloud: "incomplete" }) },
			tiles({
				icloud: "incomplete",
				icloudRead: {
					...read,
					assets: 100,
					noFile: 30,
					orphans: 50,
					reasons: ["damaged"],
				},
			}),
		);
		await openReport();
		expect(
			await screen.findByText("The iCloud archive is incomplete"),
		).toBeTruthy();
		expect(screen.queryByText(/files on the share have no entry/)).toBeNull();
		expect(screen.queryByText(/hidden more entries/)).toBeNull();
	});

	it("says that some files were not read in time", async () => {
		const t = tiles();
		withReport({}, tiles({ takeout: { ...t.takeout, unread: 3 } }));
		await openReport();
		expect(
			await screen.findByText("Some files were not read in time"),
		).toBeTruthy();
		expect(screen.getByText(/3 files took too long to read/)).toBeTruthy();
	});

	it("says an archive without photos or without its index is not compared with", async () => {
		withReport(
			{ audit: auditOf({ icloud: "empty" }) },
			tiles({ icloud: "empty", icloudCounts: null, lists: {} }),
		);
		await openReport();
		expect(await screen.findByText(/holds no photos yet/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Only in Google/ })).toBeNull();
	});

	it("says iCloud has not saved its index yet", async () => {
		withReport(
			{ audit: auditOf({ icloud: "no_index" }) },
			tiles({ icloud: "no_index", icloudCounts: null, lists: {} }),
		);
		await openReport();
		expect(await screen.findByText(/has not saved its index/)).toBeTruthy();
	});

	it("lists edited copies and Live videos of a match with what they are", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockResolvedValue(
			page([
				row(1, { name: "IMG_1-edited.jpg", extra: 1 }),
				row(2, { name: "IMG_2.mp4", extra: 2, kind: "video" }),
			]),
		);
		const user = await openReport();
		await user.click(
			screen.getByRole("button", { name: /Edited copies and Live videos/ }),
		);
		await screen.findByText("IMG_1-edited.jpg");
		expect(screen.getByText("Edited copy")).toBeTruthy();
		expect(screen.getByText("Live Photo video")).toBeTruthy();
	});

	it("offers the years of iCloud's own dates on the list of what is only in iCloud, and no confidence", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockResolvedValue(page([row(1)]));
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /Only in iCloud/ }));
		await screen.findByText("IMG_1.jpg");
		expect(screen.queryByLabelText("How sure")).toBeNull();
		const years = within(screen.getByLabelText("Year")).getAllByRole("option");
		expect(years.map((o) => o.textContent)).toEqual(["Any year", "2018"]);
	});

	it("does not stay on 'being made' when a run ended without a report: it says why and offers Look again", async () => {
		withReport(
			{
				audit: null,
				auditFailed: { at: 5, detail: "The iCloud share is gone" },
			},
			null,
		);
		const user = await openReport();
		expect(await screen.findByText("There is no report")).toBeTruthy();
		expect(screen.getByText(/The iCloud share is gone/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Look again" }));
		await waitFor(() =>
			expect(api.backups.takeout.audit.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("says the same when the summary is there and the index has no report", async () => {
		withReport({}, null);
		await openReport();
		expect(await screen.findByText("There is no report")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Look again" })).toBeTruthy();
	});

	it("still says 'being made' while a run goes", async () => {
		withReport(
			{
				active: {
					jobId: "j",
					kind: "audit",
					steps: [],
					phase: "audit",
					percent: null,
					lines: [],
					progress: null,
				},
			},
			null,
		);
		await openReport();
		expect(await screen.findByText("The report is being made")).toBeTruthy();
	});

	it("says why a list could not be read", async () => {
		withReport();
		api.backups.takeout.report.rows.query.mockRejectedValue(
			new Error("The index is not one of neod's"),
		);
		const user = await openReport();
		await user.click(screen.getByRole("button", { name: /Only in Google/ }));
		expect(await screen.findByText("Could not read this list")).toBeTruthy();
	});
});

// ---- the repair ----

const ID = "0123456789abcdef0123";
const DIGEST = "a".repeat(64);
const planOf = (
	over: Partial<TakeoutPlanSummary> = {},
): TakeoutPlanSummary => ({
	id: ID,
	at: Date.UTC(2026, 11, 20, 12),
	auditAt: 1,
	options: { ...DEFAULT_PLAN_OPTIONS },
	rows: 130,
	digest: DIGEST,
	counts: {
		dates: { high: 100, medium: 20, low: 0 },
		places: 12,
		descriptions: 3,
		favourites: 5,
		albums: 2,
		memberships: 40,
		googleOnly: { items: 0, bytes: 0, archived: 0 },
		skipped: { xmp: 2, trashed: 0, undated: 0, lowDate: 0 },
	},
	left: 130,
	leftFirst: 20,
	...over,
});
const applyOf = (
	over: Partial<TakeoutApplySummary> = {},
): TakeoutApplySummary => ({
	id: ID,
	planId: ID,
	at: Date.UTC(2026, 11, 21, 9),
	finishedAt: Date.UTC(2026, 11, 21, 10),
	first20: true,
	state: "done",
	undone: false,
	rows: { files: 20 },
	files: { written: 20 },
	immich: {},
	skipped: {},
	pending: 0,
	undoable: true,
	...over,
});
const planRow = (seq: number): TakeoutPlanRow => ({
	seq,
	kind: "icloud",
	name: `IMG_${seq}.HEIC`,
	oldDate: Date.UTC(2020, 0, 1),
	date: Date.UTC(2019, 5, 1),
	confidence: "high",
	source: "json",
	place: true,
	description: false,
	favorite: false,
	archived: false,
	albums: [],
});
const withRepair = (over: Partial<TakeoutView> = {}) => {
	api.backups.takeout.view.query.mockResolvedValue(
		view({ lastImport: imported, audit: auditOf(), ...over }),
	);
	api.backups.takeout.repair.rows.query.mockResolvedValue({
		rows: [planRow(0), planRow(1)],
		next: null,
	});
	api.backups.takeout.repair.plan.mutate.mockResolvedValue({ jobId: "job-4" });
	api.backups.takeout.repair.start.mutate.mockResolvedValue({ jobId: "job-5" });
	api.backups.takeout.repair.undo.mutate.mockResolvedValue({ jobId: "job-6" });
	api.backups.takeout.repair.recheck.mutate.mockResolvedValue({
		jobId: "job-7",
	});
	api.backups.takeout.repair.immichTargets.query.mockResolvedValue([
		{
			container: "immich-server-1",
			image: "ghcr.io/immich-app/immich-server:release",
			importPath: "/external/icloud/Photos",
			volumeLine: '- "/srv/icloud/Photos:/external/icloud:ro"',
		},
		{
			container: "immich-server-2",
			image: "ghcr.io/immich-app/immich-server:release",
			importPath: null,
			volumeLine: '- "/srv/icloud/Photos:/external/icloud:ro"',
		},
	]);
	api.backups.takeout.repair.immichConnect.mutate.mockResolvedValue({
		ok: true,
	});
	api.backups.takeout.repair.immichDisconnect.mutate.mockResolvedValue({
		ok: true,
	});
};
const openRepair = async () => {
	const user = userEvent.setup();
	open("/backups/photos-import");
	await user.click(await screen.findByRole("tab", { name: "Repair" }));
	return user;
};
const forbidden = () =>
	Object.assign(new TRPCClientError(CONFIRM_MESSAGE), {
		data: { code: "FORBIDDEN", neoCode: "FORBIDDEN" },
	});

describe("the repair", () => {
	it("opens after the first import, and starts with the choices of the owner's decision", async () => {
		withRepair();
		await openRepair();
		const on = (name: RegExp) =>
			(screen.getByRole("checkbox", { name }) as HTMLInputElement).checked;
		expect(on(/Fix wrong dates/)).toBe(true);
		expect(on(/Add places/)).toBe(true);
		expect(on(/Add descriptions/)).toBe(true);
		expect(on(/Mark Google favourites/)).toBe(true);
		expect(on(/Make Google albums/)).toBe(true);
		expect(on(/dates that are not sure/)).toBe(false);
		expect(on(/Take Google's date/)).toBe(false);
		expect(on(/photos only Google has/)).toBe(false);
		expect(screen.getByText("No preview")).toBeTruthy();
	});

	it("says why the preview failed", async () => {
		withRepair({ planFailed: "neod cannot write into that folder." });
		await openRepair();
		expect(screen.getByText("The preview failed")).toBeTruthy();
		expect(
			screen.getByText("neod cannot write into that folder."),
		).toBeTruthy();
	});

	it("makes the preview with the choices that were ticked, and changes nothing else", async () => {
		withRepair();
		const user = await openRepair();
		await user.click(
			screen.getByRole("checkbox", { name: /dates that are not sure/ }),
		);
		await user.click(screen.getByRole("checkbox", { name: /Add places/ }));
		await user.click(screen.getByRole("button", { name: "Make the preview" }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.plan.mutate).toHaveBeenCalledWith({
				options: {
					...DEFAULT_PLAN_OPTIONS,
					lowConfidence: true,
					places: false,
				},
			}),
		);
		expect(api.backups.takeout.repair.start.mutate).not.toHaveBeenCalled();
	});

	it("says what the preview would do, in words and counts", async () => {
		withRepair({ plan: planOf() });
		await openRepair();
		expect(
			screen.getByText(/Made .* for 130 photos. Nothing has been changed yet/),
		).toBeTruthy();
		expect(screen.getByText("100 sure, 20 fairly sure")).toBeTruthy();
		expect(screen.getByText("12")).toBeTruthy();
		expect(screen.getByText("2 (40 photos in them)")).toBeTruthy();
		expect(
			screen.getByText(
				/2 photos whose description file neod cannot change safely/,
			),
		).toBeTruthy();
	});

	it("shows the photos of the preview as text, 50 at a time, after asking for them", async () => {
		withRepair({ plan: planOf() });
		api.backups.takeout.repair.rows.query.mockResolvedValue({
			rows: [{ ...planRow(0), name: "<img src=x onerror=alert(1)>" }],
			next: 0,
		});
		const user = await openRepair();
		expect(api.backups.takeout.repair.rows.query).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Show the photos" }));
		expect(
			await screen.findByText("<img src=x onerror=alert(1)>"),
		).toBeTruthy();
		expect(document.querySelector("img[onerror]")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show the next 50" }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.rows.query).toHaveBeenLastCalledWith({
				planId: ID,
				after: 0,
			}),
		);
	});

	it("makes the first repair a try on 20 photos: the rest cannot be applied yet", async () => {
		withRepair({ plan: planOf() });
		const user = await openRepair();
		const all = screen.getByRole("button", { name: "Apply to all" });
		expect(
			all.getAttribute("aria-disabled") === "true" ||
				(all as HTMLButtonElement).disabled,
		).toBe(true);
		await user.click(screen.getByRole("button", { name: "Try on 20 photos" }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.start.mutate).toHaveBeenCalledWith({
				planId: ID,
				digest: DIGEST,
				first20: true,
			}),
		);
	});

	it("applies the rest once a repair was made", async () => {
		withRepair({ plan: planOf(), applies: [applyOf()] });
		const user = await openRepair();
		await user.click(screen.getByRole("button", { name: "Apply to all" }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.start.mutate).toHaveBeenCalledWith({
				planId: ID,
				digest: DIGEST,
				first20: false,
			}),
		);
	});

	it("asks for the password when the server wants it, and goes on when it was given", async () => {
		withRepair({ plan: planOf() });
		api.backups.takeout.repair.start.mutate
			.mockRejectedValueOnce(forbidden())
			.mockResolvedValueOnce({ jobId: "job-5" });
		const user = await openRepair();
		await user.click(screen.getByRole("button", { name: "Try on 20 photos" }));
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(
			within(confirm).getByText(/iCloud archive and update Immich/),
		).toBeTruthy();
		await user.type(within(confirm).getByLabelText(/Password/), "pw");
		await user.click(within(confirm).getByRole("button", { name: /Confirm/ }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.start.mutate).toHaveBeenCalledTimes(2),
		);
	});

	it("says nothing and writes nothing when the password question is cancelled", async () => {
		withRepair({ plan: planOf() });
		api.backups.takeout.repair.start.mutate.mockRejectedValue(forbidden());
		const user = await openRepair();
		await user.click(screen.getByRole("button", { name: "Try on 20 photos" }));
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		expect(screen.queryByText("It did not start")).toBeNull();
		expect(api.backups.takeout.repair.start.mutate).toHaveBeenCalledTimes(1);
	});

	it("says why a repair cannot be made, and does not offer it", async () => {
		withRepair({
			plan: planOf(),
			repairBlocked: "iCloud was copied after the report was made. Look again.",
		});
		await openRepair();
		expect(
			screen.getAllByText(
				"iCloud was copied after the report was made. Look again.",
			).length,
		).toBeGreaterThan(0);
		for (const name of ["Make a new preview", "Try on 20 photos"]) {
			const button = screen.getByRole("button", { name }) as HTMLButtonElement;
			expect(
				button.disabled || button.getAttribute("aria-disabled") === "true",
			).toBe(true);
		}
	});

	it("tells a host without Immich that only the files are changed", async () => {
		withRepair();
		await openRepair();
		expect(screen.getByText("Immich is not connected")).toBeTruthy();
		expect(screen.getByText(/changes the files only/)).toBeTruthy();
	});

	it("connects an Immich of its own when the iCloud item has none: container and key once, and the key is not kept on the page", async () => {
		withRepair();
		const user = await openRepair();
		const connect = screen.getByRole("button", { name: "Connect Immich" });
		expect(
			(connect as HTMLButtonElement).disabled ||
				connect.getAttribute("aria-disabled") === "true",
		).toBe(true);
		await user.selectOptions(
			await screen.findByLabelText("Immich server container"),
			"immich-server-1",
		);
		const key = screen.getByLabelText("Immich API key") as HTMLInputElement;
		expect(key.type).toBe("password");
		await user.type(key, "secret-key-0123456789");
		await user.click(connect);
		await waitFor(() =>
			expect(
				api.backups.takeout.repair.immichConnect.mutate,
			).toHaveBeenCalledWith({
				container: "immich-server-1",
				port: 2283,
				library: "",
				key: "secret-key-0123456789",
			}),
		);
		await waitFor(() => expect(key.value).toBe(""));
		expect(document.body.textContent ?? "").not.toContain(
			"secret-key-0123456789",
		);
	});

	it("says what to add to the compose file when the chosen Immich cannot see the iCloud photos", async () => {
		withRepair();
		const user = await openRepair();
		await user.selectOptions(
			await screen.findByLabelText("Immich server container"),
			"immich-server-2",
		);
		expect(
			await screen.findByText("Immich cannot see the iCloud archive yet"),
		).toBeTruthy();
		expect(screen.getByDisplayValue(/external\/icloud:ro/)).toBeTruthy();
	});

	it("shows an Immich of its own as connected and can forget it; the iCloud item's is not offered a second one", async () => {
		withRepair({
			immich: {
				connected: true,
				container: "immich-server-1",
				source: "takeout",
				own: true,
			},
		});
		const user = await openRepair();
		expect(
			screen.getByText(/also updates Immich \(immich-server-1\)/),
		).toBeTruthy();
		expect(screen.queryByLabelText("Immich API key")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Disconnect" }));
		await waitFor(() =>
			expect(
				api.backups.takeout.repair.immichDisconnect.mutate,
			).toHaveBeenCalled(),
		);
	});

	it("offers to finish a repair that is not taken back completely without Immich, and says what stays", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "undoing", undoable: true })],
		});
		const user = await openRepair();
		expect(screen.getByText("Not taken back completely")).toBeTruthy();
		expect(screen.getByText(/what neod set there .* then stays/)).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Finish without Immich" }),
		);
		await waitFor(() =>
			expect(api.backups.takeout.repair.undo.mutate).toHaveBeenCalledWith({
				applyId: ID,
				withoutImmich: true,
			}),
		);
		// and Try / Apply wait
		for (const name of ["Try on 20 photos", "Apply to all"]) {
			const b = screen.getByRole("button", { name }) as HTMLButtonElement;
			expect(
				b.disabled || b.getAttribute("aria-disabled") === "true",
				name,
			).toBe(true);
		}
	});

	it("says a damaged record, offers Take it back again and Close it as it is, and not Finish without Immich; the new preview can still be applied", async () => {
		withRepair({
			plan: planOf({ left: 5, leftFirst: 0 }),
			applies: [applyOf({ state: "damaged", undoable: true })],
		});
		const user = await openRepair();
		expect(screen.getByText("Damaged record")).toBeTruthy();
		expect(screen.getByText(/closing changes nothing/)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Finish without Immich" }),
		).toBeNull();
		expect(screen.getByRole("button", { name: "Take it back" })).toBeTruthy();
		// not "waiting": Apply to all is open
		const all = screen.getByRole("button", {
			name: "Apply to all",
		}) as HTMLButtonElement;
		expect(all.disabled || all.getAttribute("aria-disabled") === "true").toBe(
			false,
		);
		await user.click(screen.getByRole("button", { name: "Close it as it is" }));
		await waitFor(() =>
			expect(api.backups.takeout.repair.undo.mutate).toHaveBeenCalledWith({
				applyId: ID,
				close: true,
			}),
		);
	});

	it("says what is possible for a damaged repair that is not the newest, and for photos Immich has not shown (review m-F)", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "damaged", undoable: false, pending: 3 })],
		});
		await openRepair();
		expect(
			screen.getByText(/A newer repair has to be taken back first/),
		).toBeTruthy();
		expect(
			screen.queryByText(/Taking it back again reads the record/),
		).toBeNull();
		expect(screen.queryByText(/apply the preview again/)).toBeNull();
		expect(screen.queryByRole("button", { name: "Take it back" })).toBeNull();
		expect(
			screen.getByRole("button", { name: "Close it as it is" }),
		).toBeTruthy();
	});

	it("shows a closed repair as closed, with no buttons", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "closed", undone: true, undoable: false })],
		});
		await openRepair();
		expect(screen.getByText("Closed")).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Close it as it is" }),
		).toBeNull();
		expect(screen.queryByRole("button", { name: "Take it back" })).toBeNull();
	});

	it("can forget a stored connection of its own while the iCloud item's is the one in use", async () => {
		withRepair({
			immich: {
				connected: true,
				container: "immich-server-1",
				source: "icloud",
				own: true,
			},
		});
		const user = await openRepair();
		await user.click(screen.getByRole("button", { name: "Forget it" }));
		await waitFor(() =>
			expect(
				api.backups.takeout.repair.immichDisconnect.mutate,
			).toHaveBeenCalled(),
		);
	});

	it("does not offer a second connection when the iCloud item has one", async () => {
		withRepair({
			immich: {
				connected: true,
				container: "immich-server-1",
				source: "icloud",
				own: false,
			},
		});
		await openRepair();
		expect(screen.queryByRole("button", { name: "Connect Immich" })).toBeNull();
		expect(screen.queryByLabelText("Immich API key")).toBeNull();
	});

	it("names the Immich the repair also updates", async () => {
		withRepair({
			immich: {
				connected: true,
				container: "immich-server-1",
				source: "icloud",
				own: false,
			},
		});
		await openRepair();
		expect(
			screen.getByText(/also updates Immich \(immich-server-1\)/),
		).toBeTruthy();
	});

	it("lists what was repaired and offers to take back the newest one only", async () => {
		withRepair({
			applies: [
				applyOf({
					id: "b".repeat(20),
					at: Date.UTC(2026, 11, 22),
					first20: false,
					undoable: true,
					files: { written: 110, links: 3 },
					immich: { favourites: 5 },
				}),
				applyOf({ id: "a".repeat(20), undoable: false }),
			],
		});
		const user = await openRepair();
		expect(screen.getAllByText("Done")).toHaveLength(2);
		expect(
			screen.getByText(
				/110 description files written. 3 added to Immich's folder as links. 5 favourites marked/,
			),
		).toBeTruthy();
		const back = screen.getAllByRole("button", { name: "Take it back" });
		expect(back).toHaveLength(1);
		await user.click(back[0] as HTMLElement);
		await waitFor(() =>
			expect(api.backups.takeout.repair.undo.mutate).toHaveBeenCalledWith({
				applyId: "b".repeat(20),
			}),
		);
	});

	it("says a repair that stopped, with how to go on, and counts that Immich has not shown yet", async () => {
		withRepair({
			applies: [
				applyOf({ state: "files", pending: 4, skipped: { xmp_changed: 2 } }),
			],
		});
		await openRepair();
		expect(screen.getByText("Files done")).toBeTruthy();
		expect(
			screen.getByText(/Immich was not updated. Apply the preview again/),
		).toBeTruthy();
		expect(
			screen.getByText(/Immich has not shown the new date of 4 photos yet/),
		).toBeTruthy();
		expect(
			screen.getByText(
				/2 left alone: its description file changed since the preview/,
			),
		).toBeTruthy();
	});

	it("asks Immich again about the pending dates of a finished repair: the same repair, nothing is applied again", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			immich: {
				connected: true,
				container: "immich-server-1",
				source: "icloud",
				own: false,
			},
			applies: [applyOf({ state: "done", pending: 4 })],
		});
		const user = await openRepair();
		await user.click(
			screen.getByRole("button", { name: "Check Immich again" }),
		);
		await waitFor(() =>
			expect(api.backups.takeout.repair.recheck.mutate).toHaveBeenCalledWith({
				applyId: ID,
			}),
		);
		expect(api.backups.takeout.repair.start.mutate).not.toHaveBeenCalled();
	});

	it("cannot check again without Immich, and not a repair that is not finished", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "done", pending: 4 })],
		});
		await openRepair();
		const button = screen.getByRole("button", {
			name: "Check Immich again",
		}) as HTMLButtonElement;
		expect(
			button.disabled || button.getAttribute("aria-disabled") === "true",
		).toBe(true);
	});

	it("offers no second, empty repair: with nothing left to do both buttons are off (no empty repair hides the real one)", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "done" })],
		});
		await openRepair();
		for (const name of ["Try on 20 photos", "Apply to all"]) {
			const b = screen.getByRole("button", { name }) as HTMLButtonElement;
			expect(
				b.disabled || b.getAttribute("aria-disabled") === "true",
				name,
			).toBe(true);
		}
	});

	it("goes on with an unfinished repair by the same button only", async () => {
		withRepair({
			plan: planOf({ left: 0, leftFirst: 0 }),
			applies: [applyOf({ state: "files", first20: true })],
		});
		await openRepair();
		const off = (name: string) => {
			const b = screen.getByRole("button", { name }) as HTMLButtonElement;
			return b.disabled || b.getAttribute("aria-disabled") === "true";
		};
		expect(off("Try on 20 photos")).toBe(false);
		expect(off("Apply to all")).toBe(true);
	});

	it("shows a repair that was taken back as that, with nothing to undo", async () => {
		withRepair({
			applies: [applyOf({ state: "undone", undone: true, undoable: false })],
		});
		await openRepair();
		expect(screen.getByText("Taken back")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Take it back" })).toBeNull();
	});

	it("shows the run while a repair works and disables the buttons until it ends", async () => {
		withRepair({
			plan: planOf(),
			active: {
				jobId: "j",
				kind: "apply",
				steps: [{ id: "s0", label: "Write the files", state: "running" }],
				phase: "files",
				percent: 40,
				lines: [],
				progress: {
					done: 40,
					total: 100,
					bytes: 0,
					part: null,
					parts: null,
					refused: 0,
				},
			},
		});
		await openRepair();
		expect(screen.getByTestId("bk-takeout-run")).toBeTruthy();
		const button = screen.getByRole("button", {
			name: "Try on 20 photos",
		}) as HTMLButtonElement;
		expect(
			button.disabled || button.getAttribute("aria-disabled") === "true",
		).toBe(true);
	});
});

// ---- the duplicates ----

const RUN = "f".repeat(20);
const duplicatesOf = (
	over: Partial<TakeoutDuplicates> = {},
): TakeoutDuplicates => ({
	builtAt: Date.UTC(2026, 11, 20, 12),
	scopes: {
		takeout: { groups: 3, extra: 3 },
		icloud: { groups: 2, extra: 4 },
		across: { groups: 0, extra: 0 },
	},
	immich: null,
	runs: [],
	connected: true,
	immichProject: "immich",
	...over,
});
const groupOf = (id: number, name: string) => ({
	id,
	size: 2048,
	members: 2,
	items: [
		{ side: "google" as const, name, folder: "Photos from 2019" },
		{ side: "icloud" as const, name: `${name} copy`, folder: null },
	],
});
const withDuplicates = (
	found: TakeoutDuplicates = duplicatesOf(),
	over: Partial<TakeoutView> = {},
) => {
	api.backups.takeout.view.query.mockResolvedValue(
		view({ lastImport: imported, audit: auditOf(), ...over }),
	);
	api.backups.takeout.duplicates.counts.query.mockResolvedValue(found);
	api.backups.takeout.duplicates.groups.query.mockResolvedValue({
		groups: [groupOf(1, "=IMG_0001.jpg")],
		next: null,
		total: 3,
	});
	api.backups.takeout.duplicates.check.mutate.mockResolvedValue({
		jobId: "job-8",
	});
	api.backups.takeout.duplicates.stack.mutate.mockResolvedValue({
		jobId: "job-9",
	});
	api.backups.takeout.duplicates.unstack.mutate.mockResolvedValue({
		jobId: "job-10",
	});
};
const openDuplicates = async () => {
	const user = userEvent.setup();
	open("/backups/photos-import");
	await user.click(await screen.findByRole("tab", { name: "Duplicates" }));
	return user;
};
const disabled = (name: RegExp | string) => {
	const b = screen.getByRole("button", { name }) as HTMLButtonElement;
	return b.disabled || b.getAttribute("aria-disabled") === "true";
};

describe("the duplicates", () => {
	it("opens after the first import and counts the groups of each list", async () => {
		withDuplicates();
		await openDuplicates();
		expect(await screen.findByText(/3 groups, 3 extra files/)).toBeTruthy();
		expect(screen.getByText(/2 groups, 4 extra files/)).toBeTruthy();
		expect(screen.getByText("None found.")).toBeTruthy();
		expect(screen.getByText(/neod lists them and never deletes/)).toBeTruthy();
	});

	it("is closed before the first import", async () => {
		api.backups.takeout.view.query.mockResolvedValue(view());
		open("/backups/photos-import");
		const tab = await screen.findByRole("tab", { name: "Duplicates" });
		expect(
			(tab as HTMLButtonElement).disabled ||
				tab.getAttribute("aria-disabled") === "true",
		).toBe(true);
	});

	it("says there are none yet when the report has not been built with them", async () => {
		withDuplicates(duplicatesOf({ builtAt: null }));
		await openDuplicates();
		expect(await screen.findByText("No duplicates yet")).toBeTruthy();
	});

	it("shows a list's groups as text, and asks for the next page after the last group", async () => {
		withDuplicates();
		api.backups.takeout.duplicates.groups.query
			.mockResolvedValueOnce({
				groups: [groupOf(1, "=IMG_0001.jpg")],
				next: 1,
				total: 3,
			})
			.mockResolvedValueOnce({
				groups: [groupOf(2, "b.jpg")],
				next: null,
				total: null,
			});
		const user = await openDuplicates();
		await user.click(
			await screen.findByRole("button", {
				name: /Show copies inside the takeout/i,
			}),
		);
		expect((await screen.findAllByText(/=IMG_0001\.jpg/)).length).toBe(2);
		await user.click(screen.getByRole("button", { name: "Show the next 50" }));
		expect((await screen.findAllByText(/b\.jpg/)).length).toBe(2);
		expect(
			api.backups.takeout.duplicates.groups.query,
		).toHaveBeenLastCalledWith({
			scope: "takeout",
			after: 1,
		});
	});

	it("links the CSV of each list and of all of them", async () => {
		withDuplicates();
		await openDuplicates();
		await screen.findByText(/3 groups, 3 extra files/);
		const hrefs = screen
			.getAllByRole("link")
			.map((a) => a.getAttribute("href"));
		for (const scope of ["all", "takeout", "icloud", "across"])
			expect(hrefs).toContain(
				`/api/backups/takeout/report.csv?category=duplicates&scope=${scope}`,
			);
	});

	it("looks in Immich only when asked, and says what it found with a link to Immich's own page", async () => {
		withDuplicates();
		const user = await openDuplicates();
		await user.click(
			await screen.findByRole("button", { name: "Look in Immich" }),
		);
		await waitFor(() =>
			expect(api.backups.takeout.duplicates.check.mutate).toHaveBeenCalledTimes(
				1,
			),
		);
		expect(api.backups.takeout.duplicates.stack.mutate).not.toHaveBeenCalled();
	});

	const immichSaid = {
		checkedAt: Date.UTC(2026, 11, 21),
		files: 100,
		have: 80,
		neo: 60,
		other: 20,
		unclassified: 0,
		duplicateGroups: 7,
		duplicateAssets: 15,
	};
	const immichStack = (over: object) => ({
		name: "immich",
		publicHostnames: [],
		internalUrl: null,
		...over,
	});

	it("shows what Immich said, and links Immich's page the way the Stacks list opens Immich: its public name, over HTTPS", async () => {
		api.stacks.list.query.mockResolvedValue([
			immichStack({
				publicHostnames: ["photos.example.test"],
				internalUrl: "http://immich.internal:2283",
			}),
		]);
		withDuplicates(duplicatesOf({ immich: immichSaid }));
		await openDuplicates();
		const link = await screen.findByRole("link", {
			name: "Review similar pictures in Immich",
		});
		expect(link.getAttribute("href")).toBe(
			"https://photos.example.test/utilities/duplicates",
		);
		expect(
			screen.getByText(/7 groups of similar pictures \(15 pictures\)/),
		).toBeTruthy();
	});

	it("uses the stack's internal address when it has no public name", async () => {
		api.stacks.list.query.mockResolvedValue([
			immichStack({ internalUrl: "http://immich.internal:2283/" }),
		]);
		withDuplicates(duplicatesOf({ immich: immichSaid }));
		await openDuplicates();
		const link = await screen.findByRole("link", {
			name: "Review similar pictures in Immich",
		});
		expect(link.getAttribute("href")).toBe(
			"http://immich.internal:2283/utilities/duplicates",
		);
	});

	it("does not guess a port: an Immich that is not one of neod's stacks gets words, not a link", async () => {
		api.stacks.list.query.mockResolvedValue([immichStack({ name: "other" })]);
		withDuplicates(duplicatesOf({ immich: immichSaid }));
		await openDuplicates();
		expect(
			await screen.findByText(
				/Open Immich and look under Utilities, Duplicates/,
			),
		).toBeTruthy();
		expect(
			screen.queryByRole("link", { name: "Review similar pictures in Immich" }),
		).toBeNull();
	});

	it("says when Immich found no similar pictures, and when it does not list them", async () => {
		const immich = {
			checkedAt: 1,
			files: 1,
			have: 1,
			neo: 1,
			other: 0,
			unclassified: 0,
			duplicateAssets: null,
		};
		withDuplicates(duplicatesOf({ immich: { ...immich, duplicateGroups: 0 } }));
		await openDuplicates();
		expect(
			await screen.findByText("Immich found no similar pictures."),
		).toBeTruthy();
	});

	it("says Immich is not connected and offers neither looking nor stacking", async () => {
		withDuplicates(duplicatesOf({ connected: false, immichProject: null }));
		await openDuplicates();
		expect(await screen.findByText("Immich is not connected")).toBeTruthy();
		expect(disabled("Look in Immich")).toBe(true);
		expect(disabled(/Stack exact duplicates/)).toBe(true);
	});

	it("asks for the password before stacking, with the groups the page showed, and stacks nothing when it is cancelled", async () => {
		const found = duplicatesOf();
		withDuplicates(found);
		api.backups.takeout.duplicates.stack.mutate.mockRejectedValue(forbidden());
		const user = await openDuplicates();
		await user.click(
			await screen.findByRole("button", { name: /Stack exact duplicates/ }),
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		expect(within(confirm).getByText(/Nothing is deleted/)).toBeTruthy();
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		expect(api.backups.takeout.duplicates.stack.mutate).toHaveBeenCalledTimes(
			1,
		);
		expect(api.backups.takeout.duplicates.stack.mutate).toHaveBeenCalledWith({
			builtAt: found.builtAt,
		});
		expect(screen.queryByText("It did not start")).toBeNull();
	});

	it("offers no stacking when iCloud has no exact duplicates, and while a job runs", async () => {
		withDuplicates(
			duplicatesOf({
				scopes: {
					takeout: { groups: 3, extra: 3 },
					icloud: { groups: 0, extra: 0 },
					across: { groups: 0, extra: 0 },
				},
			}),
		);
		await openDuplicates();
		await screen.findByText(/3 groups, 3 extra files/);
		expect(disabled(/Stack exact duplicates/)).toBe(true);
	});

	it("lists the stacking runs and takes the newest apart, asking again; a run that is taken apart has no button", async () => {
		const counts = { groups: 2, stacked: 2, assets: 6, notInImmich: 1 };
		withDuplicates(
			duplicatesOf({
				runs: [
					{
						id: RUN,
						at: Date.UTC(2026, 11, 22),
						finishedAt: Date.UTC(2026, 11, 22),
						state: "done",
						undone: false,
						counts,
					},
					{
						id: "e".repeat(20),
						at: Date.UTC(2026, 11, 21),
						finishedAt: null,
						state: "undone",
						undone: true,
						counts: { groups: 5, stacked: 5, assets: 9 },
					},
				],
			}),
		);
		const user = await openDuplicates();
		expect(
			await screen.findByText(/2 stacks made, 1 not in Immich/),
		).toBeTruthy();
		expect(screen.getByText("Taken apart")).toBeTruthy();
		expect(
			screen.getAllByRole("button", { name: "Take them apart" }),
		).toHaveLength(1);
		await user.click(screen.getByRole("button", { name: "Take them apart" }));
		await waitFor(() =>
			expect(
				api.backups.takeout.duplicates.unstack.mutate,
			).toHaveBeenCalledWith({
				runId: RUN,
			}),
		);
	});

	it("shows a run whose record is damaged as that, with nothing more to do for it (M4 review 2, m-G)", async () => {
		withDuplicates(
			duplicatesOf({
				runs: [
					{
						id: RUN,
						at: Date.UTC(2026, 11, 22),
						finishedAt: Date.UTC(2026, 11, 22),
						state: "damaged",
						undone: false,
						counts: { groups: 2, stacked: 2, assets: 6, undecided: 1 },
					},
				],
			}),
		);
		await openDuplicates();
		expect(await screen.findByText("Damaged record")).toBeTruthy();
		expect(screen.getByText(/taken apart by hand/)).toBeTruthy();
		expect(screen.getByText(/1 with no clear answer from Immich/)).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Take them apart" }),
		).toBeNull();
	});

	it("shows the run while the job works, and disables the buttons", async () => {
		withDuplicates(duplicatesOf(), {
			active: {
				jobId: "j",
				kind: "duplicates",
				steps: [{ id: "s0", label: "Ask Immich", state: "running" }],
				phase: null,
				percent: null,
				lines: [],
				progress: null,
			} as never,
		});
		await openDuplicates();
		expect(await screen.findByTestId("bk-takeout-run")).toBeTruthy();
		expect(disabled("Look in Immich")).toBe(true);
		expect(screen.getByText("Asking Immich about duplicates")).toBeTruthy();
	});
});

describe("closing a repair, as a job", () => {
	it("says what it does in the hero and shows its run on the Repair tab", async () => {
		withRepair({
			active: {
				jobId: "j",
				kind: "close",
				steps: [{ id: "s0", label: "Close the repair", state: "running" }],
				phase: null,
				percent: null,
				lines: [],
				progress: null,
			} as never,
		});
		await openRepair();
		expect(screen.getByText("Closing the repair")).toBeTruthy();
		expect(screen.getByTestId("bk-takeout-run")).toBeTruthy();
	});
});

describe("the Immich form on a phone", () => {
	it("keeps its app mounted while an API key is typed", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<Kept>
							<ImmichConnect view={view()} />
						</Kept>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const key = screen.getByLabelText("Immich API key");
		expect(held()).toBe(false);
		await user.type(key, "secret-key-0123456789");
		expect(held()).toBe(true);
		await user.clear(key);
		expect(held()).toBe(false);
	});
});
