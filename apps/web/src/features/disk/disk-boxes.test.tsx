import type {
	ActivityBoxView,
	DiskNode,
	DiskScanInfo,
	Filesystem,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useRouterState,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { createJobWatch } from "@/test/job-watch";
import { OverviewPage } from "./OverviewPage";
import { SpacePage } from "./space/SpaceView";
import { diskChoice } from "./useDiskBox";

// The Disk app with a second computer: whose numbers are on the screen, and what the address says of it.

const BOX = "box-00000b02";

const api = vi.hoisted(() => {
	const q = () => ({ query: vi.fn() });
	return {
		jobs: { watch: { subscribe: vi.fn() } },
		host: { info: q(), features: q() },
		activity: { boxes: q() },
		access: { mine: q() },
		boxes: { list: q(), wake: { mutate: vi.fn() } },
		disk: {
			filesystems: q(),
			latest: q(),
			history: q(),
			node: q(),
			compare: q(),
			owners: q(),
			scan: {
				start: { mutate: vi.fn() },
				stop: { mutate: vi.fn() },
				status: q(),
			},
		},
	};
});
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const features = vi.hoisted(() => ({ on: ["activity"] as string[] }));
vi.mock("@/lib/features", async (original) => ({
	...(await original<object>()),
	useFeatures: () => features.on,
}));

const GB = 2 ** 30;
const fs = (mount: string, used: number): Filesystem => ({
	mount,
	device: "",
	fsType: "ext4",
	kind: "local",
	sizeBytes: 100 * GB,
	usedBytes: used * GB,
	freeBytes: (100 - used) * GB,
	usedPercent: used,
});
const scan = (id: number, root: string, disk: number): DiskScanInfo => ({
	id,
	root,
	kind: "local",
	startedAt: 1_800_000_000_000,
	finishedAt: 1_800_000_060_000,
	state: "done",
	totalDisk: disk * GB,
	totalSize: disk * GB,
	files: 1,
	dirs: 1,
	unreadable: 0,
	skipped: [],
	error: null,
});
const tree = (root: string, child: string, disk: number): DiskNode => ({
	name: root,
	disk: disk * GB,
	size: disk * GB,
	dir: true,
	children: [{ name: child, disk: disk * GB, size: disk * GB, dir: true }],
});

type Asked = { box?: string } | undefined;
const theirs = (input: Asked) => input?.box === BOX;
const watch = createJobWatch();
let second: ActivityBoxView;
let running: { here: unknown; there: unknown };

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	diskChoice.reset();
	localStorage.clear();
	features.on = ["activity"];
	second = {
		box: BOX,
		name: "garage",
		color: "violet",
		state: "live",
		since: null,
		lastAt: 1_800_000_000_000,
	};
	running = { here: null, there: null };
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	api.host.info.query.mockResolvedValue({ hostname: "neo-host" });
	api.boxes.list.query.mockResolvedValue([]);
	api.activity.boxes.query.mockImplementation(async () => [
		{
			box: "local",
			name: "neo-host",
			color: "blue",
			state: "live",
			since: null,
			lastAt: 1,
		},
		second,
	]);
	api.disk.filesystems.query.mockImplementation(async (input: Asked) =>
		theirs(input)
			? [fs("/", 80), fs("/srv/archive", 30)]
			: [fs("/", 40), fs("/data", 10)],
	);
	api.disk.scan.status.query.mockImplementation(async (input: Asked) => ({
		running: theirs(input) ? running.there : running.here,
		others: theirs(input)
			? running.here
				? ["local"]
				: []
			: running.there
				? [BOX]
				: [],
		box: theirs(input)
			? { state: second.state, asOf: Date.UTC(2026, 11, 28, 22, 41) }
			: null,
		roots: theirs(input)
			? [
					{ root: "/", kind: "local", last: scan(2, "/", 80) },
					{ root: "/srv/archive", kind: "local", last: null },
				]
			: [{ root: "/", kind: "local", last: scan(1, "/", 40) }],
	}));
	api.disk.latest.query.mockImplementation(
		async (input: { box?: string; root: string }) =>
			theirs(input) ? scan(2, input.root, 80) : scan(1, input.root, 40),
	);
	api.disk.history.query.mockResolvedValue([]);
	api.disk.node.query.mockImplementation(
		async ({ scanId, path }: { scanId: number; path: string }) => ({
			scan: scan(scanId, "/", 1),
			node: tree(path, scanId === 2 ? "box-only" : "here-only", 5),
		}),
	);
	api.disk.owners.query.mockResolvedValue({});
	api.disk.scan.start.mutate.mockResolvedValue({ jobId: "j1" });
});

/** The rows of the page table that know a computer, in short. */
function Screen() {
	const { pathname, search } = useRouterState({ select: (s) => s.location });
	const [, , section, root, path] = pathname.split("/").map(decodeURIComponent);
	const { box } = search as { box?: string };
	return (
		<main>
			{section === "space" ? (
				<SpacePage root={root} path={path} box={box} />
			) : (
				<OverviewPage box={box} />
			)}
		</main>
	);
}

function open(href: string) {
	const root = createRootRoute({ component: Screen });
	const history = createMemoryHistory({ initialEntries: [href] });
	const router = createRouter({
		routeTree: root.addChildren([
			createRoute({ getParentRoute: () => root, path: "$" }),
		]),
		history,
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const rendered = render(
		<QueryClientProvider client={queryClient}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...rendered, history };
}
const address = (history: { location: { href: string } }) =>
	history.location.href;
const chip = async (name: RegExp) =>
	within(await screen.findByRole("group", { name: "Box" })).getByRole(
		"button",
		{ name },
	);
const bars = async () =>
	(
		await within(
			await screen.findByRole("list", { name: "File systems" }),
		).findAllByRole("progressbar")
	).map(
		(b) =>
			`${b.getAttribute("aria-label")} is ${b.getAttribute("aria-valuenow")} percent full`,
	);

describe("the Overview of a second box", () => {
	it("shows this server first, and the box when its chip is pressed", async () => {
		const { history } = open("/disk");
		expect(await bars()).toEqual([
			"/ is 40 percent full",
			"/data is 10 percent full",
		]);
		await userEvent.click(await chip(/garage/));
		await waitFor(async () =>
			expect(await bars()).toEqual([
				"/ is 80 percent full",
				"/srv/archive is 30 percent full",
			]),
		);
		expect(address(history)).toBe(`/disk?box=${BOX}`);
		await userEvent.click(await chip(/neo-host/));
		await waitFor(async () =>
			expect((await bars())[0]).toBe("/ is 40 percent full"),
		);
		expect(address(history)).toBe("/disk");
	});

	it("keeps the keyboard on the switch when it is used with the keyboard", async () => {
		open("/disk");
		const there = await chip(/garage/);
		there.focus();
		await userEvent.keyboard("{Enter}");
		await waitFor(async () =>
			expect((await chip(/garage/)).getAttribute("aria-pressed")).toBe("true"),
		);
		await waitFor(async () =>
			expect(document.activeElement).toBe(await chip(/garage/)),
		);
	});

	it("links to the Space view of the box, and starts scans there: all, or one", async () => {
		open(`/disk?box=${BOX}`);
		const link = await screen.findByRole("link", {
			name: "See what uses the space",
		});
		expect(link.getAttribute("href")).toBe(`/disk/space/%2F?box=${BOX}`);
		await userEvent.click(screen.getByRole("button", { name: "Scan now" }));
		expect(api.disk.scan.start.mutate).toHaveBeenLastCalledWith({ box: BOX });
	});

	it("starts one file system of the box", async () => {
		open(`/disk?box=${BOX}`);
		await userEvent.click(
			await screen.findByRole("button", { name: "Scan /srv/archive" }),
		);
		expect(api.disk.scan.start.mutate).toHaveBeenLastCalledWith({
			box: BOX,
			root: "/srv/archive",
		});
	});

	it("says that the other computer is being scanned, in a line with a link and without its bar", async () => {
		running.there = { id: "j9", progress: 5, message: "x", target: "/" };
		open("/disk");
		await screen.findByText(/garage is being scanned/);
		expect(
			screen.getByRole("link", { name: "Show its scan" }).getAttribute("href"),
		).toBe(`/disk?box=${BOX}`);
		expect(
			screen.queryByRole("progressbar", { name: "Scan progress" }),
		).toBeNull();
		expect(screen.getByRole("button", { name: "Scan now" })).toBeTruthy();
	});

	it("shows an offline box as it was last known, with the date, and cannot scan it", async () => {
		second = { ...second, state: "away", since: 1_800_000_000_000 };
		const { container } = open(`/disk?box=${BOX}`);
		await screen.findByText(/garage has been offline since/);
		expect(await bars()).toHaveLength(2);
		expect(await screen.findByText(/^As of /)).toBeTruthy();
		const button = screen.getByRole("button", { name: "Scan now" });
		await userEvent.click(button);
		expect(api.disk.scan.start.mutate).not.toHaveBeenCalled();
		expect(screen.getAllByText("garage is offline.").length).toBeGreaterThan(0);
		// never scanned: when it will be
		expect(
			screen.getByText("No scan yet. It starts at night when garage is on."),
		).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("a box with an older neod is told in a sentence", async () => {
		second = { ...second, state: "old" };
		open(`/disk?box=${BOX}`);
		await screen.findByText("Update garage first");
		expect(
			screen.getByText(/It runs an older neod, so its disks cannot be scanned/),
		).toBeTruthy();
		// it is on, so that is not what a first scan waits for
		expect(
			await screen.findByText(
				"No scan yet. It starts at night once garage runs the same release of neod as this server.",
			),
		).toBeTruthy();
	});

	it("takes a box that is not there out of the address", async () => {
		const { history } = open("/disk?box=box-0000dead");
		await waitFor(() => expect(address(history)).toBe("/disk"));
		expect((await bars())[0]).toBe("/ is 40 percent full");
	});

	it("without the Activity feature there is no switch and only this server", async () => {
		features.on = [];
		open("/disk");
		expect(await bars()).toHaveLength(2);
		expect(screen.queryByRole("group", { name: "Box" })).toBeNull();
		expect(api.activity.boxes.query).not.toHaveBeenCalled();
	});
});

describe("the Space view of a second box", () => {
	it("shows the folders of the computer in the address, with the same root on both", async () => {
		const { history } = open(`/disk/space/%2F?box=${BOX}`);
		expect((await screen.findAllByText("box-only")).length).toBeGreaterThan(0);
		expect(api.disk.latest.query).toHaveBeenCalledWith({ box: BOX, root: "/" });
		expect(api.disk.latest.query).not.toHaveBeenCalledWith({ root: "/" });
		// Files is about this server
		expect(screen.queryByRole("link", { name: /in Files/ })).toBeNull();
		await userEvent.click(await chip(/neo-host/));
		expect((await screen.findAllByText("here-only")).length).toBeGreaterThan(0);
		expect(screen.queryByText("box-only")).toBeNull();
		expect(address(history)).toBe("/disk/space");
	});

	it("an address with a root and no computer is this server's, also after a box was chosen", async () => {
		const { history } = open(`/disk?box=${BOX}`);
		await waitFor(async () =>
			expect((await bars())[0]).toBe("/ is 80 percent full"),
		);
		history.push("/disk/space/%2F");
		expect((await screen.findAllByText("here-only")).length).toBeGreaterThan(0);
		expect((await chip(/neo-host/)).getAttribute("aria-pressed")).toBe("true");
	});

	it("goes on with the box from the Overview by a plain link", async () => {
		const { history } = open(`/disk?box=${BOX}`);
		await chip(/garage/);
		history.push("/disk/space");
		expect((await screen.findAllByText("box-only")).length).toBeGreaterThan(0);
		await waitFor(() =>
			expect(address(history)).toBe(`/disk/space?box=${BOX}`),
		);
	});

	it("keeps the last scan of an offline box, says that its owners are not known, and cannot scan", async () => {
		second = { ...second, state: "away", since: 1_800_000_000_000 };
		open(`/disk/space/%2F?box=${BOX}`);
		expect((await screen.findAllByText("box-only")).length).toBeGreaterThan(0);
		expect(
			screen.getByText("Who uses it is not known while garage is offline."),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Scan now" }));
		expect(api.disk.scan.start.mutate).not.toHaveBeenCalled();
	});

	it("leaves a folder of a box that was removed for the Overview", async () => {
		const { history } = open("/disk/space/%2Fsrv%2Farchive?box=box-0000dead");
		await waitFor(() => expect(address(history)).toBe("/disk"));
	});
});
