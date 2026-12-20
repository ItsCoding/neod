import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { createJobWatch } from "@/test/job-watch";
import { mockViewport } from "@/test/media";
import { WEB_DETAIL } from "../test-fixtures";
import { TvVersionsTab } from "./TvVersionsTab";
import { isJellyfinStack, type MediaList, type MediaRow } from "./tv-versions";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	scan: vi.fn(),
	convert: vi.fn(),
	estimate: vi.fn(),
	movePreview: vi.fn(),
	move: vi.fn(),
	deleteVersion: vi.fn(),
	jobWatch: vi.fn(),
	cancel: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		host: { info: { query: mocks.hostInfo } },
		media: {
			list: { query: mocks.list },
			scan: { mutate: mocks.scan },
			convert: { mutate: mocks.convert },
			estimate: { query: mocks.estimate },
			movePreview: { query: mocks.movePreview },
			move: { mutate: mocks.move },
			deleteVersion: { mutate: mocks.deleteVersion },
			stop: { mutate: mocks.cancel },
		},
		jobs: {
			watch: { subscribe: mocks.jobWatch },
		},
	},
}));

const jobs = createJobWatch();

const row = (
	over: Partial<MediaRow> & { id: string; title: string },
): MediaRow => ({
	folder: over.title,
	relPath: `${over.title}/${over.title}.mkv`,
	size: 8 * 1e9,
	durationSec: 7200,
	video: "3840x2160 AV1 10-bit",
	hdr: "HDR10",
	audio: ["E-AC3 5.1"],
	verdict: {
		kind: "video",
		reasons: ["AV1 video (the TV has no AV1 decoder)"],
	},
	status: "needs",
	detail: null,
	progress: null,
	loose: false,
	capped: false,
	...over,
});

const DUNE = row({ id: "m1", title: "Dune (2021)" });
const HEAT = row({
	id: "m2",
	title: "Heat (1995)",
	folder: "",
	relPath: "Heat (1995).mkv",
	loose: true,
	video: "1920x1080 H.264 8-bit",
	hdr: "SDR",
	audio: ["TrueHD 7.1", "AC3 5.1"],
	verdict: { kind: "audio", reasons: ["TrueHD audio (track 1)"] },
});
const REFUSED = row({
	id: "m3",
	title: "Old DV",
	status: "refused",
	verdict: {
		kind: "refused",
		reasons: ["Dolby Vision profile 5 has no HDR10 base layer"],
	},
});
const DONE = row({ id: "m4", title: "Arrival (2016)", status: "done" });

const LIST = (over: Partial<MediaList> = {}): MediaList => ({
	rows: [DUNE, HEAT, REFUSED, DONE],
	counts: { plays: 41, audio: 1, video: 1, refused: 1, done: 1 },
	lastScan: Date.now() - 3_600_000,
	scanJob: null,
	convertJob: null,
	...over,
});

function renderTab() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<TvVersionsTab stack={WEB_DETAIL} />
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	jobs.reset();
	mocks.list.mockReset().mockResolvedValue(LIST());
	mocks.scan.mockReset().mockResolvedValue({ jobId: "scanjob" });
	mocks.convert.mockReset().mockResolvedValue({ queued: 1, jobId: "convjob" });
	mocks.estimate
		.mockReset()
		.mockImplementation(async ({ ids }: { ids: string[] }) =>
			ids.map((id) => ({
				id,
				seconds: id === "m1" ? 8640 : 600,
				bytes: id === "m1" ? 28 * 1e9 : 8 * 1e9,
			})),
		);
	mocks.movePreview.mockReset().mockResolvedValue([
		{
			id: "m2",
			title: "Heat (1995)",
			ok: true,
			targetDir: "Heat (1995)",
			moves: [
				{ from: "Heat (1995).mkv", to: "Heat (1995)/Heat (1995).mkv" },
				{ from: "Heat (1995).en.srt", to: "Heat (1995)/Heat (1995).en.srt" },
			],
		},
		{
			id: "m1",
			title: "Dune (2021)",
			ok: false,
			reason: "it is already in its own folder",
		},
	]);
	mocks.move.mockReset().mockResolvedValue({ jobId: "movejob" });
	mocks.deleteVersion.mockReset().mockResolvedValue({ ok: true });
	mocks.jobWatch.mockReset().mockImplementation(jobs.subscribe);
	mocks.cancel.mockReset().mockResolvedValue({ ok: true });
	mocks.hostInfo.mockReset().mockResolvedValue({ timeZone: "Europe/Berlin" });
	mockViewport(true);
});

const rowOf = async (title: string) => {
	const cell = (await screen.findAllByText(title))[0] as HTMLElement;
	return cell.closest("tr") as HTMLElement;
};

describe("isJellyfinStack", () => {
	it("goes by the image names of the stack", () => {
		const of = (images: string[]) => isJellyfinStack({ ...WEB_DETAIL, images });
		expect(of(["jellyfin/jellyfin:10.9"])).toBe(true);
		expect(of(["docker.io/jellyfin/jellyfin"])).toBe(true);
		expect(of(["lscr.io/linuxserver/jellyfin:latest"])).toBe(true);
		expect(of(["nginx:1.27"])).toBe(false);
		expect(of(["jellyfin/jellyfin-extra"])).toBe(false);
		expect(isJellyfinStack(undefined)).toBe(false);
	});
});

describe("TvVersionsTab", () => {
	it("before the first scan: one sentence and the Scan button", async () => {
		mocks.list.mockResolvedValue(
			LIST({
				rows: [],
				counts: { plays: 0, audio: 0, video: 0, refused: 0, done: 0 },
				lastScan: null,
			}),
		);
		const user = userEvent.setup();
		renderTab();
		expect(await screen.findByText("Nothing scanned yet")).toBeTruthy();
		expect(
			screen.getByText(/Scan the library to see which movies/),
		).toBeTruthy();
		await user.click(
			screen.getAllByRole("button", { name: "Scan" })[0] as HTMLElement,
		);
		expect(mocks.scan).toHaveBeenCalledWith({ stack: "webapp" });
	});

	it("shows the counter, the rows with their reasons and status, and has no accessibility violations", async () => {
		const { container } = renderTab();
		expect(await screen.findByText(/41 movies play directly/)).toBeTruthy();
		const dune = await rowOf("Dune (2021)");
		expect(within(dune).getByText("Video fix")).toBeTruthy();
		expect(
			within(dune).getByText("AV1 video (the TV has no AV1 decoder)"),
		).toBeTruthy();
		expect(within(dune).getByText(/3840x2160 AV1 10-bit, HDR10/)).toBeTruthy();
		expect(within(dune).getByText("Needs a TV version")).toBeTruthy();
		const heat = await rowOf("Heat (1995)");
		expect(within(heat).getByText("TrueHD 7.1 · AC3 5.1")).toBeTruthy();
		expect(within(heat).getByText(/Not in a folder of its own/)).toBeTruthy();
		expect(
			within(await rowOf("Arrival (2016)")).getByText("Has a TV version"),
		).toBeTruthy();
		expect(
			within(await rowOf("Old DV")).getByText("Cannot convert"),
		).toBeTruthy();
		expect((await axe(container)).violations.map((v) => v.id)).toEqual([]);
	});

	it("filters by chip: Video fix leaves the video movies, Warnings the loose ones", async () => {
		const user = userEvent.setup();
		renderTab();
		await rowOf("Dune (2021)");
		await user.click(screen.getByRole("button", { name: /Video fix/ }));
		expect(screen.queryByText("Heat (1995)")).toBeNull();
		expect(screen.getAllByText("Dune (2021)").length).toBeGreaterThan(0);
		await user.click(screen.getByRole("button", { name: /Video fix/ }));
		await user.click(screen.getByRole("button", { name: /Warnings/ }));
		expect(screen.getByText("Heat (1995)")).toBeTruthy();
		expect(screen.queryAllByText("Dune (2021)")).toHaveLength(0);
		await user.click(screen.getByRole("button", { name: /Done/ }));
		expect(screen.getAllByText("Arrival (2016)").length).toBeGreaterThan(0);
	});

	it("Make TV version asks with the estimates; a loose movie offers to be moved first and the conversion is queued after the move", async () => {
		const user = userEvent.setup();
		renderTab();
		const dune = await rowOf("Dune (2021)");
		const heat = await rowOf("Heat (1995)");
		expect(
			(
				screen.getByRole("button", {
					name: "Make TV version",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		await user.click(
			within(dune).getByRole("checkbox", { name: "Select Dune (2021)" }),
		);
		await user.click(
			within(heat).getByRole("checkbox", { name: "Select Heat (1995)" }),
		);
		await user.click(
			screen.getByRole("button", { name: "Make TV version (2)" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Make TV version",
		});
		expect(
			await within(dialog).findByText(/about 2 h 24 min, 28 GB/),
		).toBeTruthy();
		expect(within(dialog).getByText(/Estimated in total/)).toBeTruthy();
		const tick = within(dialog).getByRole("checkbox", {
			name: /Move into own folder first/,
		}) as HTMLInputElement;
		expect(tick.checked).toBe(true);
		await user.click(
			within(dialog).getByRole("button", { name: "Make 2 TV versions" }),
		);
		await waitFor(() =>
			expect(mocks.move).toHaveBeenCalledWith({ stack: "webapp", ids: ["m2"] }),
		);
		expect(mocks.convert).not.toHaveBeenCalled();
		await waitFor(() => expect(jobs.ids()).toContain("movejob"));
		act(() => jobs.emit("movejob", { state: "succeeded" }));
		await waitFor(() =>
			expect(mocks.convert).toHaveBeenCalledWith({
				stack: "webapp",
				ids: ["m1", "m2"],
			}),
		);
	});

	it("without the tick the movies are queued where they are", async () => {
		const user = userEvent.setup();
		renderTab();
		const heat = await rowOf("Heat (1995)");
		await user.click(
			within(heat).getByRole("checkbox", { name: "Select Heat (1995)" }),
		);
		await user.click(
			screen.getByRole("button", { name: "Make TV version (1)" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Make TV version",
		});
		await user.click(
			within(dialog).getByRole("checkbox", {
				name: /Move into own folder first/,
			}),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Make 1 TV version" }),
		);
		await waitFor(() =>
			expect(mocks.convert).toHaveBeenCalledWith({
				stack: "webapp",
				ids: ["m2"],
			}),
		);
		expect(mocks.move).not.toHaveBeenCalled();
	});

	it("a refused or finished movie cannot be queued: the button counts only movies that can", async () => {
		const user = userEvent.setup();
		renderTab();
		await user.click(
			within(await rowOf("Old DV")).getByRole("checkbox", {
				name: "Select Old DV",
			}),
		);
		await user.click(
			within(await rowOf("Arrival (2016)")).getByRole("checkbox", {
				name: "Select Arrival (2016)",
			}),
		);
		expect(
			(
				screen.getByRole("button", {
					name: "Make TV version",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
		expect(
			(
				screen.getAllByRole("button", {
					name: "Move into own folder",
				})[0] as HTMLButtonElement
			).disabled,
		).toBe(false);
	});

	it("the move preview lists every file with its new path and the warning; refused movies are greyed with their reason", async () => {
		const user = userEvent.setup();
		renderTab();
		const heat = await rowOf("Heat (1995)");
		await user.click(
			within(heat).getByRole("button", { name: "Move into own folder" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Move into own folder",
		});
		expect(
			await within(dialog).findByText("Heat (1995)/Heat (1995).en.srt"),
		).toBeTruthy();
		expect(
			within(dialog).getByText(
				/watched state and metadata you edited by hand may be lost/,
			),
		).toBeTruthy();
		expect(
			within(dialog).getByText("Not moved: it is already in its own folder"),
		).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Move 1 movie" }),
		);
		await waitFor(() =>
			expect(mocks.move).toHaveBeenCalledWith({ stack: "webapp", ids: ["m2"] }),
		);
	});

	it("a converting movie shows its progress; Stop stops the stack's conversion (audited)", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue(
			LIST({
				rows: [
					row({
						id: "m1",
						title: "Dune (2021)",
						status: "converting",
						progress: 0.42,
					}),
				],
				convertJob: "convjob",
			}),
		);
		renderTab();
		const dune = await rowOf("Dune (2021)");
		expect(
			within(dune).getByRole("progressbar", { name: "Dune (2021) progress" }),
		).toBeTruthy();
		expect(within(dune).getByText("42 %")).toBeTruthy();
		await waitFor(() => expect(jobs.ids()).toContain("convjob"));
		act(() =>
			jobs.emit("convjob", {
				state: "running",
				message: "Dune (2021): 42 %, 61 fps, 38 min left",
			}),
		);
		expect(
			await screen.findByText("Dune (2021): 42 %, 61 fps, 38 min left"),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Stop" }));
		await waitFor(() =>
			expect(mocks.cancel).toHaveBeenCalledWith({ stack: "webapp" }),
		);
	});

	it("a failed movie says why", async () => {
		mocks.list.mockResolvedValue(
			LIST({
				rows: [
					row({
						id: "m1",
						title: "Dune (2021)",
						status: "failed",
						detail: "not enough free space: 16 GB needed, 3 GB free",
					}),
				],
			}),
		);
		renderTab();
		expect(
			await screen.findByText("not enough free space: 16 GB needed, 3 GB free"),
		).toBeTruthy();
	});

	it("a scan shows the job's progress", async () => {
		mocks.list.mockResolvedValue(LIST({ scanJob: "scanjob" }));
		renderTab();
		await waitFor(() => expect(jobs.ids()).toContain("scanjob"));
		act(() =>
			jobs.emit("scanjob", {
				state: "running",
				progress: 50,
				message: "Probed 2 of 4 files",
			}),
		);
		expect(await screen.findByText("Probed 2 of 4 files")).toBeTruthy();
		expect(
			screen.getByRole("progressbar", { name: "Scan progress" }),
		).toBeTruthy();
	});

	it("Delete TV version asks first and then calls the mutation", async () => {
		const user = userEvent.setup();
		renderTab();
		const done = await rowOf("Arrival (2016)");
		await user.click(
			within(done).getByRole("button", { name: "Delete TV version" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Delete the TV version?",
		});
		expect(mocks.deleteVersion).not.toHaveBeenCalled();
		await user.click(
			within(dialog).getByRole("button", { name: "Delete TV version" }),
		);
		await waitFor(() =>
			expect(mocks.deleteVersion).toHaveBeenCalledWith({
				stack: "webapp",
				id: "m4",
			}),
		);
	});
});
