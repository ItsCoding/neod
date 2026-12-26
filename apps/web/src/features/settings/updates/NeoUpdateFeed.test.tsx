import type {
	NeoSkippedRelease,
	NeoSkippedReleases,
	NeoUpdateCheck,
	NeoUpdateRun,
	NeoUpdateState,
	NeoUpdateSummary,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { formatDate } from "@/lib/format";
import { mockViewport } from "@/test/media";
import { NeoUpdateCard } from "./NeoUpdateCard";

// The signed feed on the card: the channel, Check now, the build on offer and every way the look can end, the steps of a run.

const api = vi.hoisted(() => ({
	neoUpdate: {
		get: { query: vi.fn() },
		check: { mutate: vi.fn() },
		setChannel: { mutate: vi.fn() },
		setAutoCheck: { mutate: vi.fn() },
		update: { mutate: vi.fn() },
		history: { query: vi.fn() },
		log: { query: vi.fn() },
		discard: { mutate: vi.fn() },
		install: { mutate: vi.fn() },
		rollback: { mutate: vi.fn() },
		upload: {
			begin: { mutate: vi.fn() },
			status: { query: vi.fn() },
			finish: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const RUNNING = "1.0.0";
const RELEASE_KEY = "1EA499032C73CC22";
const NIGHTLY_KEY = "E683D8227164ED83";

const run = (over: Partial<NeoUpdateRun> = {}): NeoUpdateRun => ({
	id: "0123456789abcdef",
	kind: "update",
	fromVersion: RUNNING,
	toVersion: "1.2.0",
	state: "preparing",
	dbCopy: null,
	fromMigrations: 28,
	toMigrations: 29,
	message: null,
	startedAt: 1_800_000_000_000,
	finishedAt: null,
	source: "feed",
	channel: "release",
	signedBy: RELEASE_KEY,
	reason: null,
	...over,
});

const candidate = (
	over: Partial<NonNullable<NeoUpdateCheck["candidate"]>> = {},
): NonNullable<NeoUpdateCheck["candidate"]> => ({
	version: "1.2.0",
	channel: "release",
	published: "2027-01-12T10:04:11Z",
	security: false,
	notes: "## Fixes\n- one thing\n- another thing",
	size: 250_000_000,
	keyId: RELEASE_KEY,
	manifest: "{}",
	signature: "sig",
	...over,
});

const checkOf = (over: Partial<NeoUpdateCheck> = {}): NeoUpdateCheck => ({
	checkedAt: Date.now() - 14 * 60_000,
	ok: true,
	channel: "release",
	...over,
});

const pendingFeed = (
	over: Partial<NeoUpdateSummary> = {},
): NeoUpdateSummary => ({
	version: "1.2.0",
	arch: "amd64",
	migrations: 29,
	entries: 11000,
	unpackedBytes: 600_000_000,
	fileName: "neo-1.2.0-linux-amd64.tar.gz",
	sizeBytes: 250_000_000,
	sha256: "b".repeat(64),
	runningVersion: RUNNING,
	runningMigrations: 28,
	channel: "release",
	keyId: RELEASE_KEY,
	security: false,
	published: "2027-01-12T10:04:11Z",
	notes: "",
	source: "feed",
	...over,
});

const state = (
	check: NeoUpdateCheck | null,
	feed: Partial<NeoUpdateState["feed"]> = {},
	rest: Partial<NeoUpdateState> = {},
): NeoUpdateState => ({
	runningVersion: RUNNING,
	runningMigrations: 28,
	releases: [
		{ version: RUNNING, active: true, migrations: 28, activatedAt: 1 },
	],
	rollback: null,
	pending: null,
	upload: null,
	active: null,
	last: null,
	available: true,
	feed: { channel: "release", autoCheck: true, check, keys: [], ...feed },
	...rest,
});

function mount() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const router = createRouter({
		routeTree: createRootRoute({
			component: () => (
				<ToastProvider>
					<ConfirmProvider>
						<NeoUpdateCard />
					</ConfirmProvider>
				</ToastProvider>
			),
		}),
		history: createMemoryHistory({ initialEntries: ["/"] }),
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const serve = (value: NeoUpdateState) =>
	api.neoUpdate.get.query.mockResolvedValue(value);

beforeEach(() => {
	mockViewport(true);
	serve(state(checkOf()));
	api.neoUpdate.history.query.mockResolvedValue([]);
	api.neoUpdate.log.query.mockResolvedValue({ lines: [], truncated: false });
	api.neoUpdate.check.mutate.mockResolvedValue(checkOf());
	api.neoUpdate.setChannel.mutate.mockResolvedValue({ ok: true });
	api.neoUpdate.setAutoCheck.mutate.mockResolvedValue({ ok: true });
});
afterEach(() => {
	cleanup();
	vi.restoreAllMocks();
	for (const group of [api.neoUpdate, api.neoUpdate.upload])
		for (const entry of Object.values(group)) {
			if (typeof entry !== "object" || entry === null) continue;
			for (const fn of Object.values(entry))
				if (vi.isMockFunction(fn)) fn.mockReset();
		}
});

describe("the header", () => {
	it("shows the running version with its channel, the last look, where builds come from and the privacy line", async () => {
		const { container } = mount();
		expect(await screen.findByText("Up to date")).toBeTruthy();
		expect(container.textContent).toContain(RUNNING);
		expect(container.textContent).toContain("Release");
		expect(container.textContent).toContain(
			"Checked 14 minutes ago · Signed builds from GitHub (ItsCoding/neod)",
		);
		expect(
			screen.getByText(
				"neod asks GitHub for new builds twice a day. GitHub sees your internet address and which build files are asked for.",
			),
		).toBeTruthy();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("Check now looks at the feed and reads the state again", async () => {
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Check now" }));
		await waitFor(() => expect(api.neoUpdate.check.mutate).toHaveBeenCalled());
		await waitFor(() =>
			expect(api.neoUpdate.get.query.mock.calls.length).toBeGreaterThan(1),
		);
	});

	it("says so when the last look has not happened yet", async () => {
		serve(state(null));
		const { container } = mount();
		expect(await screen.findByText("Not checked")).toBeTruthy();
		expect(container.textContent).toContain("Not checked yet · Signed builds");
	});

	it("a look that failed says why and offers nothing to install", async () => {
		serve(state(checkOf({ ok: false, error: "GitHub did not answer" })));
		mount();
		expect(
			await screen.findByText("Could not look for new builds"),
		).toBeTruthy();
		expect(screen.getByText("GitHub did not answer")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
	});

	it("the automatic check switch is set from the state and changes the setting", async () => {
		mount();
		const user = userEvent.setup();
		const box = (await screen.findByRole("switch", {
			name: "Check for new builds automatically",
		})) as HTMLInputElement;
		expect(box.checked).toBe(true);
		await user.click(box);
		await waitFor(() =>
			expect(api.neoUpdate.setAutoCheck.mutate).toHaveBeenCalledWith({
				autoCheck: false,
			}),
		);
	});
});

describe("the channel", () => {
	const radio = (name: RegExp) => screen.findByRole("radio", { name });

	it("offers Release, Beta and Nightly with one line each", async () => {
		mount();
		expect(await radio(/^Release\s*Tested releases$/)).toBeTruthy();
		expect(
			await radio(/^Beta\s*Release candidates and betas, and releases$/),
		).toBeTruthy();
		expect(
			await radio(
				/^Nightly\s*A build of the newest changes, and everything above$/,
			),
		).toBeTruthy();
		expect(((await radio(/^Release/)) as HTMLInputElement).checked).toBe(true);
	});

	it("a move to a less stable channel asks first, and cancelling changes nothing", async () => {
		mount();
		const user = userEvent.setup();
		await user.click(await radio(/^Beta/));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("Switch to the Beta channel?");
		expect(dialog.textContent).toContain("less tested");
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(api.neoUpdate.setChannel.mutate).not.toHaveBeenCalled();
	});

	it("confirming a move to Nightly calls setChannel", async () => {
		mount();
		const user = userEvent.setup();
		await user.click(await radio(/^Nightly/));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Switch to Nightly" }),
		);
		await waitFor(() =>
			expect(api.neoUpdate.setChannel.mutate).toHaveBeenCalledWith({
				channel: "nightly",
			}),
		);
	});

	it("a move to a more stable channel needs no question", async () => {
		serve(state(checkOf({ channel: "nightly" }), { channel: "nightly" }));
		mount();
		const user = userEvent.setup();
		await user.click(await radio(/^Release/));
		await waitFor(() =>
			expect(api.neoUpdate.setChannel.mutate).toHaveBeenCalledWith({
				channel: "release",
			}),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("an update is available", () => {
	it.each([
		[
			"release",
			"1.2.0",
			RELEASE_KEY,
			"Signed with neod's release key",
			"Release",
		],
		[
			"beta",
			"1.3.0-beta.1",
			RELEASE_KEY,
			"Signed with neod's release key",
			"Beta",
		],
		[
			"nightly",
			"1.3.0-nightly.202701011000.g1234567",
			NIGHTLY_KEY,
			"Signed with the nightly key",
			"Nightly",
		],
	] as const)(
		"the %s build: version, channel, date, size and who signed it",
		async (channel, version, keyId, signed, name) => {
			serve(
				state(
					checkOf({
						channel: channel === "nightly" ? "nightly" : channel,
						candidate: candidate({ channel, version, keyId }),
					}),
					{ channel: channel === "nightly" ? "nightly" : channel },
				),
			);
			const { container } = mount();
			expect(
				await screen.findByText(`neod ${version} is available`),
			).toBeTruthy();
			expect(screen.getByText("Update available")).toBeTruthy();
			expect(container.textContent).toContain(`${signed} (${keyId})`);
			expect(container.textContent).toContain("250 MB");
			expect(container.textContent).toMatch(/Published.*2027/);
			const kv = screen
				.getByText(`neod ${version} is available`)
				.closest(".card");
			expect(kv?.textContent).toContain(name);
			expect((await axe(container)).violations).toEqual([]);
		},
	);

	it("shows the notes of the verified manifest without raw HTML and without a clickable link", async () => {
		serve(
			state(
				checkOf({
					candidate: candidate({
						notes:
							"## What changed\n- **Faster** start\n<script>window.hacked = 1</script>\nSee [the log](https://example.com/log)",
					}),
				}),
			),
		);
		const { container } = mount();
		expect(await screen.findByText("What changed")).toBeTruthy();
		expect(screen.getByText("Faster").tagName).toBe("B");
		expect(container.querySelector("script")).toBeNull();
		expect(container.textContent).not.toContain("hacked");
		expect(container.textContent).toContain(
			"the log (https://example.com/log)",
		);
		expect(screen.queryByRole("link", { name: /the log/ })).toBeNull();
	});

	it("Update now opens a confirm without a typed version, and calls update with the version on offer", async () => {
		serve(state(checkOf({ candidate: candidate() })));
		api.neoUpdate.update.mutate.mockResolvedValue(run());
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Update now" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		expect(dialog.textContent).toContain("comes back by itself");
		await user.click(
			within(dialog).getByRole("button", { name: "Update now" }),
		);
		await waitFor(() =>
			expect(api.neoUpdate.update.mutate).toHaveBeenCalledWith({
				version: "1.2.0",
			}),
		);
	});

	it("a refusal of the server stays in the dialog", async () => {
		serve(state(checkOf({ candidate: candidate() })));
		api.neoUpdate.update.mutate.mockRejectedValue(
			new Error("An update is already running"),
		);
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Update now" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Update now" }),
		);
		expect(
			await screen.findByText("An update is already running"),
		).toBeTruthy();
	});

	it("Later puts the offer away for this version and Show brings it back", async () => {
		serve(state(checkOf({ candidate: candidate() })));
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Later" }));
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show" }));
		expect(screen.getByRole("button", { name: "Update now" })).toBeTruthy();
	});

	it("a security build says so", async () => {
		serve(state(checkOf({ candidate: candidate({ security: true }) })));
		mount();
		expect(await screen.findByText("It contains security fixes.")).toBeTruthy();
	});

	it("two steps: the build on offer is shown with why the newest one has to wait", async () => {
		serve(
			state(
				checkOf({
					candidate: candidate(),
					blocked: "two-steps",
					latestSeen: {
						version: "2.0.0",
						channel: "release",
						published: "2027-02-01T10:00:00Z",
					},
				}),
			),
		);
		mount();
		expect(await screen.findByText("2.0.0 needs two steps")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Update now" })).toBeTruthy();
	});
});

describe("the releases an update skips", () => {
	const RUN = "1.0.0";
	const day = "2027-01-05T12:00:00Z";
	const release = (
		version: string,
		over: Partial<NeoSkippedRelease> = {},
	): NeoSkippedRelease => ({
		version,
		channel: "release",
		published: day,
		security: false,
		state: "checked",
		notes: `## What changed\n- First thing of ${version}. A second one. A third one.`,
		...over,
	});
	const listOf = (releases: NeoSkippedRelease[]) =>
		state(
			checkOf({
				candidate: candidate({
					skipped: { releases, more: 0, moreNightly: 0, older: false },
				}),
			}),
		);

	it("marks a release that fixes security problems", async () => {
		offer([
			release("1.1.1"),
			release("1.1.0", { security: true }),
			release("1.0.1", { security: true, state: "left-out", notes: "" }),
		]);
		mount();
		await screen.findByText("Also new since your version");
		const marked = screen
			.getAllByText("Security fixes")
			.map((badge) => badge.parentElement?.querySelector(".mono")?.textContent);
		expect(marked).toEqual(["1.1.0", "1.0.1"]);
	});

	it("says that notes are being loaded and reads the state again until they are there", async () => {
		offer([release("1.1.0")]);
		api.neoUpdate.get.query.mockResolvedValueOnce(
			listOf([release("1.1.0", { state: "loading", notes: "" })]),
		);
		mount();
		expect(await screen.findByText("Its notes are being loaded")).toBeTruthy();
		// in the folded row and in what it opens to
		expect(
			await screen.findAllByText(
				/First thing of 1\.1\.0/,
				{},
				{ timeout: 8_000 },
			),
		).toHaveLength(2);
		expect(screen.queryByText("Its notes are being loaded")).toBeNull();
		// the page asks again after 2 s
	}, 15_000);

	it("says so when the part of a cut note that is kept has no text to show", async () => {
		offer([release("1.1.0", { state: "cut", notes: "<!-- long" })]);
		const { container } = mount();
		await screen.findByText("Also new since your version");
		expect(container.textContent).toContain(
			"Its notes are too long to show here",
		);
		expect(container.textContent).not.toContain("It has no notes");
	});
	const offer = (
		releases: NeoSkippedRelease[],
		over: Partial<NeoSkippedReleases> = {},
	) =>
		serve(
			state(
				checkOf({
					candidate: candidate({
						skipped: {
							releases,
							more: 0,
							moreNightly: 0,
							older: false,
							...over,
						},
					}),
				}),
			),
		);
	const fold = (version: string) =>
		screen.getByText(version).closest("details") as HTMLDetailsElement;

	it("lists each one folded with its version, day and first two sentences, and opens on a click", async () => {
		offer([release("1.1.1"), release("1.1.0")]);
		const { container } = mount();
		expect(
			await screen.findByRole("heading", {
				name: "Also new since your version",
			}),
		).toBeTruthy();
		const newest = fold("1.1.1");
		expect(newest.open).toBe(false);
		const summary = newest.querySelector("summary") as HTMLElement;
		expect(summary.textContent).toContain(formatDate(Date.parse(day)));
		expect(summary.textContent).toContain(
			"First thing of 1.1.1. A second one.",
		);
		expect(summary.textContent).not.toContain("A third one.");
		expect(
			[...container.querySelectorAll("details .mono")].map(
				(e) => e.textContent,
			),
		).toEqual(["1.1.1", "1.1.0"]);
		await userEvent.setup().click(summary);
		expect(newest.open).toBe(true);
		expect(
			within(newest).getByRole("region", { name: "Release notes of 1.1.1" })
				.textContent,
		).toContain("A third one.");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("renders their notes with the same safe renderer", async () => {
		offer([
			release("1.1.0", {
				notes:
					"See [the log](https://example.com/log). <script>window.hacked = 1</script>",
			}),
		]);
		const { container } = mount();
		await screen.findByText("Also new since your version");
		expect(container.querySelector("script")).toBeNull();
		expect(container.textContent).not.toContain("hacked");
		expect(container.textContent).toContain("(https://example.com/log)");
		expect(screen.queryByRole("link", { name: /the log/ })).toBeNull();
	});

	it("says why notes are missing or short, and what is not listed", async () => {
		offer(
			[
				release("1.1.3", { state: "unchecked", notes: "" }),
				release("1.1.2", { state: "left-out", notes: "" }),
				release("1.1.1", { state: "cut" }),
				release("1.1.0", { notes: "" }),
			],
			{ more: 4, moreNightly: 2, older: true },
		);
		const { container } = mount();
		await screen.findByText("Also new since your version");
		const text = container.textContent ?? "";
		expect(text).toContain("Its notes could not be checked");
		expect(text).toContain("Its notes are not shown here");
		expect(text).toContain("The rest of these notes is not shown.");
		expect(text).toContain("It has no notes");
		expect(text).toContain("4 more versions are not listed.");
		expect(text).toContain("2 more nightly builds are not listed.");
		expect(text).toContain("There may be older versions that are not listed.");
		// nothing to open where there is nothing to read
		expect(screen.getByText("1.1.3").closest("details")).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows nothing of it when no version was skipped", async () => {
		serve(state(checkOf({ candidate: candidate() })));
		mount();
		await screen.findByText("neod 1.2.0 is available");
		expect(screen.queryByText("Also new since your version")).toBeNull();
	});

	it("leaves out what runs by now, when the stored look is older than the running version", async () => {
		offer([release(RUN), release("0.9.0")]);
		mount();
		await screen.findByText("neod 1.2.0 is available");
		expect(screen.queryByText("Also new since your version")).toBeNull();
	});
});

describe("behind, and the builds that are refused", () => {
	it("a more stable channel whose newest is older: neod stays on this version", async () => {
		serve(
			state(
				checkOf({
					behind: { channel: "release", newest: "1.0.0" },
				}),
				{},
				{ runningVersion: "1.1.0-beta.1" },
			),
		);
		const { container } = mount();
		expect(await screen.findByText("neod stays on this version")).toBeTruthy();
		expect(container.textContent).toContain(
			"You run 1.1.0-beta.1. The Release channel's newest is 1.0.0; neod stays on this version until Release has a newer one, because database migrations only go forward.",
		);
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
	});

	it("an unknown key: nothing was downloaded, nothing to install, a link to the docs, no notes", async () => {
		serve(
			state(
				checkOf({
					blocked: "unknown-key",
					latestSeen: {
						version: "1.2.0",
						channel: "release",
						published: "2027-01-12T10:04:11Z",
					},
				}),
			),
		);
		const { container } = mount();
		expect(
			await screen.findByText(
				"1.2.0 is signed with a key this host does not know",
			),
		).toBeTruthy();
		expect(container.textContent).toContain("Nothing was downloaded");
		const link = screen.getByRole("link", { name: "How keys work" });
		expect(link.getAttribute("href")).toMatch(/^https:\/\//);
		expect(
			screen.queryByRole("button", { name: /update|install/i }),
		).toBeNull();
		expect(screen.queryByRole("region", { name: "Release notes" })).toBeNull();
	});

	it("a signature that does not match is an error, shows no notes and never offers to go on", async () => {
		serve(
			state(
				checkOf({
					blocked: "signature-invalid",
					latestSeen: {
						version: "1.2.0",
						channel: "release",
						published: "2027-01-12T10:04:11Z",
					},
				}),
			),
		);
		const { container } = mount();
		expect(
			await screen.findByText(
				"1.2.0 was refused: its signature does not match",
			),
		).toBeTruthy();
		expect(screen.getByRole("alert")).toBeTruthy();
		expect(container.textContent).toContain("cannot be installed");
		expect(screen.queryByRole("region", { name: "Release notes" })).toBeNull();
		expect(
			screen.queryByRole("button", {
				name: /update now|anyway|install|ignore/i,
			}),
		).toBeNull();
		expect(screen.getByText("Refused")).toBeTruthy();
	});

	it("a host without a release key says so", async () => {
		serve(state(checkOf({ blocked: "no-key" })));
		mount();
		expect(
			await screen.findByText("This host has no release key"),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Update now" })).toBeNull();
	});
});

describe("a run in progress", () => {
	const steps = () => screen.getByRole("list", { name: "Steps of the update" });
	const stateOf = (label: string) =>
		within(steps())
			.getByText(label, { exact: false })
			.closest("li")
			?.getAttribute("data-status");

	it("a download shows the bytes that arrived and the steps before it are not done", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					active: run(),
					upload: {
						uploadId: "a".repeat(32),
						fileName: "neo.tar.gz",
						receivedBytes: 100_000_000,
						sizeBytes: 250_000_000,
					},
				},
			),
		);
		const { container } = mount();
		expect(await screen.findByText("Installing 1.2.0")).toBeTruthy();
		expect(stateOf("Download")).toBe("active");
		expect(stateOf("Safety copy")).toBe("todo");
		expect(container.textContent).toContain("100 MB of 250 MB");
		expect((await axe(container)).violations).toEqual([]);
	});

	it("the safety copy, the root check and the install follow what the server shows", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					active: run({ dbCopy: null }),
					pending: pendingFeed(),
				},
			),
		);
		const view = mount();
		await screen.findByText("Installing 1.2.0");
		expect(stateOf("Safety copy")).toBe("active");
		expect(stateOf("Download")).toBe("done");
		expect(stateOf("Check the signature")).toBe("done");
		view.unmount();

		serve(
			state(checkOf(), {}, { active: run({ dbCopy: "pre-update-1.0.0.db" }) }),
		);
		mount();
		await screen.findByText("Installing 1.2.0");
		await waitFor(() => expect(stateOf("Check as root")).toBe("active"));
		cleanup();

		serve(
			state(
				checkOf(),
				{},
				{
					active: run({ state: "running", dbCopy: "pre-update-1.0.0.db" }),
				},
			),
		);
		mount();
		await screen.findByText("Installing 1.2.0");
		await waitFor(() => expect(stateOf("Install")).toBe("active"));
		expect(stateOf("Check as root")).toBe("done");
		expect(stateOf("Restart neod")).toBe("todo");
	});

	it("while neod does not answer the restart is the step, and after it the health check", async () => {
		const active = state(
			checkOf(),
			{},
			{
				active: run({ state: "running", dbCopy: "pre-update-1.0.0.db" }),
			},
		);
		api.neoUpdate.get.query.mockResolvedValueOnce(active);
		api.neoUpdate.get.query.mockRejectedValueOnce(new Error("fetch failed"));
		api.neoUpdate.get.query.mockResolvedValue(active);
		const { container } = mount();
		await screen.findByText("Installing 1.2.0");
		// the state is read again every 2 s while a run is going: the second answer fails, the third is good
		await waitFor(
			() => expect(container.textContent).toContain("neod is restarting"),
			{ timeout: 5000 },
		);
		expect(stateOf("Restart neod")).toBe("active");
		await waitFor(
			() => expect(stateOf("Wait until neod is healthy")).toBe("active"),
			{
				timeout: 5000,
			},
		);
		expect(stateOf("Restart neod")).toBe("done");
	}, 12_000);
});

describe("how a run ended", () => {
	it("an undone update says why and what happened to the data", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					last: run({
						state: "rolled-back",
						finishedAt: 1_800_000_100_000,
						reason: "neod did not answer its health check",
					}),
				},
			),
		);
		const { container } = mount();
		expect(await screen.findByText("Update to 1.2.0 was undone")).toBeTruthy();
		expect(container.textContent).toContain("neod is back on 1.0.0");
		expect(container.textContent).toContain("did not answer its health check");
		expect(container.textContent).toContain(
			"database from before the update was put back",
		);
		expect(container.textContent).not.toContain("was not changed");
	});

	it("an undone update with the same migrations says the database was not changed", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					last: run({
						state: "rolled-back",
						finishedAt: 1_800_000_100_000,
						fromMigrations: 28,
						toMigrations: 28,
						reason: "neod did not answer its health check",
					}),
				},
			),
		);
		const { container } = mount();
		expect(await screen.findByText("Update to 1.2.0 was undone")).toBeTruthy();
		expect(container.textContent).toContain("The database was not changed");
		expect(container.textContent).toContain("is still there");
		expect(container.textContent).not.toContain("was put back");
	});

	it("a failed update that was not undone shows the command for going back by hand", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					last: run({
						state: "failed",
						finishedAt: 1_800_000_100_000,
						dbCopy: "pre-update-1.0.0.db",
						message: "The installer failed (exit code 7)",
					}),
				},
			),
		);
		const { container } = mount();
		expect(
			await screen.findByText("Update to 1.2.0 did not finish"),
		).toBeTruthy();
		expect(container.textContent).toContain(
			"sudo neo update rollback 1.0.0 --with-db",
		);
	});

	it("a failed update that left the migrations alone shows the command without the database copy", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					last: run({
						state: "failed",
						finishedAt: 1_800_000_100_000,
						dbCopy: "pre-update-1.0.0.db",
						fromMigrations: 28,
						toMigrations: 28,
						message: "The installer failed (exit code 7)",
					}),
				},
			),
		);
		const { container } = mount();
		expect(
			await screen.findByText("Update to 1.2.0 did not finish"),
		).toBeTruthy();
		expect(container.textContent).toContain("sudo neo update rollback 1.0.0");
		expect(container.textContent).not.toContain("--with-db");
	});

	it("the history shows the undone badge, the reason, the channel and who signed", async () => {
		api.neoUpdate.history.query.mockResolvedValue([
			run({
				state: "rolled-back",
				finishedAt: 1_800_000_100_000,
				reason: "neod did not answer its health check",
				channel: "nightly",
				signedBy: NIGHTLY_KEY,
			}),
		]);
		const { container } = mount();
		await waitFor(() => expect(container.textContent).toContain("Undone"));
		expect(container.textContent).toContain("did not answer its health check");
		expect(container.textContent).toContain(
			`Nightly · Signed with the nightly key (${NIGHTLY_KEY})`,
		);
	});
});

describe("a build that came from the feed and was not installed", () => {
	it("Try again needs a click, not a typed version", async () => {
		serve(state(checkOf(), {}, { pending: pendingFeed() }));
		api.neoUpdate.install.mutate.mockResolvedValue(run());
		mount();
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Try again…" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).queryByRole("textbox")).toBeNull();
		await user.click(within(dialog).getByRole("button", { name: "Try again" }));
		await waitFor(() =>
			expect(api.neoUpdate.install.mutate).toHaveBeenCalledWith({
				confirm: "1.2.0",
			}),
		);
	});

	it("an uploaded local build shows its channel and key before the go, and needs the version typed", async () => {
		serve(
			state(
				checkOf(),
				{},
				{
					pending: pendingFeed({
						source: "upload",
						channel: "local",
						version: "1.2.0-local.1.gabc1234",
					}),
				},
			),
		);
		const { container } = mount();
		expect(
			await screen.findByText("Ready to install 1.2.0-local.1.gabc1234"),
		).toBeTruthy();
		expect(container.textContent).toContain(
			`Signed on the owner's machine (${RELEASE_KEY})`,
		);
		const user = userEvent.setup();
		await user.click(
			screen.getByRole("button", { name: "Install 1.2.0-local.1.gabc1234…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByRole("textbox")).toBeTruthy();
	});
});

describe("on a phone", () => {
	const longNotes = Array.from(
		{ length: 14 },
		(_, i) => `- note ${i + 1}`,
	).join("\n");
	const offer = () =>
		serve(state(checkOf({ candidate: candidate({ notes: longNotes }) })));

	it("folds the notes after 8 lines and unfolds them on request", async () => {
		mockViewport(false);
		offer();
		mount();
		const user = userEvent.setup();
		expect(await screen.findByText("note 8")).toBeTruthy();
		expect(screen.queryByText("note 9")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Show all 14 lines" }));
		expect(screen.getByText("note 14")).toBeTruthy();
	});

	it("folds the notes after 12 lines on a desktop", async () => {
		offer();
		mount();
		expect(await screen.findByText("note 12")).toBeTruthy();
		expect(screen.queryByText("note 13")).toBeNull();
	});

	it("renders the offer without the desktop table and is axe clean", async () => {
		mockViewport(false);
		offer();
		api.neoUpdate.history.query.mockResolvedValue([
			run({ state: "succeeded" }),
		]);
		const { container } = mount();
		await screen.findByText("neod 1.2.0 is available");
		await waitFor(() => expect(container.textContent).toContain("History"));
		expect(container.querySelector("table")).toBeNull();
		expect((await axe(container)).violations).toEqual([]);
	});
});
