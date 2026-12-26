import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { proc, sample } from "../processes/fixtures";
import { ActivityPage } from "./ActivityPage";
import { activityNav } from "./app-nav";
import { BreakdownScreen } from "./BreakdownScreen";
import { resetBoxChoice } from "./box-choice";
import {
	BOX,
	boxSnapshot,
	emitTo,
	HERE,
	holedPoints,
	localSnapshot,
	mountWith,
	SECOND,
} from "./box-test-support";
import { hwFacts, reading } from "./hardware/fixtures";
import { resetHardwareBuffer } from "./hardware/useHardware";
import { points, T0 } from "./test-fixtures";

const server = await vi.hoisted(async () => {
	const { boxMocks } = await import("./box-test-support");
	return boxMocks();
});
const { mocks, live } = server;

vi.mock("@/lib/trpc", () => ({ trpcClient: server.client }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({
		href,
		children,
		...props
	}: {
		href: string;
		children?: ReactNode;
	}) => (
		<a href={href} {...props}>
			{children}
		</a>
	),
	useGo: () => vi.fn(),
	isPlainClick: () => true,
}));

const page = (tab?: string, box?: string) =>
	mountWith(<ActivityPage tab={tab} box={box} />);
const panel = () => screen.getByRole("tabpanel");
const switcher = () => screen.findByRole("group", { name: "Box" });
const chip = async (name: RegExp | string) =>
	within(await switcher()).getByRole("button", { name });
const tile = (label: string) =>
	within(screen.getByRole("region", { name: /now/ }))
		.getByText(label)
		.closest(".act-tile")?.textContent;

beforeEach(() => {
	server.reset();
	resetBoxChoice();
	resetHardwareBuffer();
	mockViewport(true);
});

/** One Activity page at a time, or none, as the router would mount them. */
function Visit() {
	const [at, setAt] = useState<string | null>("overview");
	return (
		<>
			{["system", "overview", "away"].map((to) => (
				<button
					type="button"
					key={to}
					onClick={() => setAt(to === "away" ? null : to)}
				>
					go {to}
				</button>
			))}
			{at === null ? null : <ActivityPage key={at} tab={at} />}
		</>
	);
}

describe("with one box", () => {
	beforeEach(() => mocks.boxes.mockResolvedValue([HERE]));

	it("draws no switch and asks as before, without naming a box", async () => {
		page();
		await waitFor(() => expect(mocks.boxes).toHaveBeenCalled());
		await waitFor(() => expect(mocks.history).toHaveBeenCalled());
		expect(screen.queryByRole("group", { name: "Box" })).toBeNull();
		expect(mocks.live.mock.calls[0]?.[0]).toBeUndefined();
		expect(mocks.history.mock.calls[0]?.[0]).toEqual({
			kind: "host",
			key: "host",
			range: "1h",
		});
		await emitTo(live, "local", {
			kind: "snapshot",
			latest: localSnapshot(),
		});
		expect(screen.getByText("Events")).toBeTruthy();
		expect(screen.getByText("The host over time")).toBeTruthy();
		expect(panel().textContent).not.toContain("Empty stretches");
	});

	it("takes the address of a box that is not there for this server", async () => {
		page("system", BOX);
		await waitFor(() => expect(mocks.system).toHaveBeenCalled());
		await waitFor(() =>
			expect(mocks.system.mock.calls.at(-1)?.[0]).toBeUndefined(),
		);
		expect(screen.queryByRole("group", { name: "Box" })).toBeNull();
	});
});

describe("with a second box", () => {
	it("shows both as chips, with this server chosen", async () => {
		page();
		expect((await chip("neo-host")).getAttribute("aria-pressed")).toBe("true");
		expect((await chip("second-box")).getAttribute("aria-pressed")).toBe(
			"false",
		);
	});

	it("names the box in every call once it is chosen, and shows its numbers", async () => {
		const user = userEvent.setup();
		page();
		await user.click(await chip("second-box"));
		await waitFor(() =>
			expect(mocks.live).toHaveBeenLastCalledWith(
				{ box: BOX },
				expect.anything(),
			),
		);
		await waitFor(() =>
			expect(mocks.history).toHaveBeenLastCalledWith({
				kind: "host",
				key: "host",
				range: "24h",
				box: BOX,
			}),
		);
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect(tile("CPU")).toContain("77 %");
		expect(screen.getByText("Share of second-box, right now")).toBeTruthy();
		expect(screen.getByText("second-box over time")).toBeTruthy();
		expect(screen.getByText(/nothing was measured then/)).toBeTruthy();
		// events and desktop widgets are of the panel, not of a box
		expect(screen.queryByText("Events")).toBeNull();
		expect(screen.queryByText("On the desktop")).toBeNull();
		expect(mocks.events.mock.calls.every(([i]) => !("box" in i))).toBe(true);
	});

	it("goes to a box its address names", async () => {
		page("system", BOX);
		await waitFor(() =>
			expect(mocks.system).toHaveBeenLastCalledWith({ box: BOX }),
		);
		expect((await chip("second-box")).getAttribute("aria-pressed")).toBe(
			"true",
		);
		// nothing was asked of this server's facts on the way
		expect(mocks.system.mock.calls.every(([i]) => i?.box === BOX)).toBe(true);
	});

	it("keeps the choice from tab to tab, and forgets it once Activity is left", async () => {
		const user = userEvent.setup();
		mountWith(<Visit />);
		await user.click(await chip("second-box"));
		await user.click(screen.getByRole("button", { name: "go system" }));
		await waitFor(() =>
			expect(mocks.system).toHaveBeenLastCalledWith({ box: BOX }),
		);
		await user.click(screen.getByRole("button", { name: "go away" }));
		await user.click(screen.getByRole("button", { name: "go overview" }));
		expect((await chip("neo-host")).getAttribute("aria-pressed")).toBe("true");
	});

	it.each([
		["overview", "77 %", /40 %/],
		["containers", "photos-server-1", /media-jellyfin-1/],
		["vms", "build-01", /win11/],
		["system", "box-only.service", /neo\.service/],
	])(
		"%s: never shows this server's numbers under the box's name",
		async (tab, own, others) => {
			const user = userEvent.setup();
			page(tab === "overview" ? undefined : tab);
			await switcher();
			await emitTo(live, "local", {
				kind: "snapshot",
				latest: localSnapshot(),
			});
			expect(panel().textContent).toMatch(others);
			// the box answers nothing yet
			mocks.history.mockReturnValue(new Promise(() => {}));
			mocks.system.mockReturnValue(new Promise(() => {}));
			mocks.series.mockReturnValue(new Promise(() => {}));
			await user.click(await chip("second-box"));
			expect(panel().textContent).not.toMatch(others);
			await waitFor(() => expect(live.has(BOX)).toBe(true));
			await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
			expect(panel().textContent).toContain(own);
			// and back: the box's are gone at once
			await user.click(await chip("neo-host"));
			expect(panel().textContent).not.toContain(own);
		},
	);

	it("does not keep this server's chart on screen while the box's history loads", async () => {
		const user = userEvent.setup();
		mocks.history.mockImplementation((input: { box?: string }) =>
			input.box ? new Promise(() => {}) : Promise.resolve(points(30)),
		);
		page();
		await screen.findByRole("group", { name: /the host CPU/ });
		await user.click(await chip("second-box"));
		expect(screen.queryByRole("group", { name: /: CPU/ })).toBeNull();
	});

	it("disk use: asks for the chosen box and shows none of this server's while it loads", async () => {
		const user = userEvent.setup();
		page("use");
		await user.click(await chip("second-box"));
		await waitFor(() =>
			expect(mocks.diskUse).toHaveBeenLastCalledWith({
				box: BOX,
				range: "today",
			}),
		);
		// one switch, not the tab's own beside it
		expect(screen.getAllByRole("group", { name: "Box" })).toHaveLength(1);
	});

	it("breaks a chart line where the box was not measured", async () => {
		const user = userEvent.setup();
		mocks.history.mockImplementation(async () => holedPoints(Date.now()));
		mocks.boxes.mockResolvedValue([HERE, { ...SECOND, lastAt: Date.now() }]);
		page();
		const lines = async (name: RegExp) =>
			(await screen.findByRole("group", { name })).querySelectorAll(
				"path.ch-ln",
			);
		// this server's line is drawn as before: one
		expect(await lines(/the host CPU/)).toHaveLength(1);
		await user.click(await chip("second-box"));
		expect(await lines(/second-box CPU/)).toHaveLength(2);
	});

	it("the switch is reached and used with the keyboard, and passes the accessibility check", async () => {
		const user = userEvent.setup();
		const { container } = page();
		(await chip("second-box")).focus();
		await user.keyboard("{Enter}");
		expect((await chip("second-box")).getAttribute("aria-pressed")).toBe(
			"true",
		);
		expect(document.activeElement).toBe(await chip("second-box"));
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows a box's name as text", async () => {
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...SECOND, name: "<img src=x onerror=alert(1)>" },
		]);
		const { container } = page();
		expect(await chip("<img src=x onerror=alert(1)>")).toBeTruthy();
		expect(container.querySelector("img[src=x]")).toBeNull();
	});
});

describe("a box that is away", () => {
	const since = T0 - 7_200_000;
	const away = { ...SECOND, state: "away" as const, since, lastAt: since };
	beforeEach(() => mocks.boxes.mockResolvedValue([HERE, away]));

	it.each([["overview"], ["containers"], ["vms"], ["system"]])(
		"%s: says since when, shows no live numbers and keeps the history",
		async (tab) => {
			page(tab === "overview" ? undefined : tab, BOX);
			expect(
				await screen.findByText(/second-box has been offline since/),
			).toBeTruthy();
			expect(await screen.findByText("second-box over time")).toBeTruthy();
			await screen.findByRole("group", { name: /second-box CPU/ });
			expect(screen.queryByRole("region", { name: /now/ })).toBeNull();
			expect(screen.queryByText("Who uses what")).toBeNull();
			expect(mocks.live.mock.calls.some(([i]) => i?.box === BOX)).toBe(false);
			expect(mocks.hwLive.mock.calls.some(([i]) => i?.box === BOX)).toBe(false);
			expect(mocks.system).not.toHaveBeenCalled();
			expect((await chip(/second-box/)).textContent).toBe("second-boxoffline");
			expect(mocks.history).toHaveBeenCalledWith({
				kind: "host",
				key: "host",
				range: "24h",
				box: BOX,
			});
		},
	);

	it("says that nothing was saved where nothing was", async () => {
		mocks.history.mockResolvedValue([]);
		page(undefined, BOX);
		expect(
			await screen.findByText(/Nothing was saved of second-box in this time/),
		).toBeTruthy();
		expect(screen.queryByText(/still being collected/)).toBeNull();
	});

	it("offers to wake it where it can be woken", async () => {
		const user = userEvent.setup();
		mocks.boxList.mockResolvedValue([
			{ id: BOX, name: "second-box", link: "offline", canWake: true },
		]);
		page(undefined, BOX);
		await user.click(
			await screen.findByRole("button", { name: "Wake second-box" }),
		);
		expect(mocks.wake).toHaveBeenCalledWith({ id: BOX });
	});

	it("disk use: one notice, the page's own", async () => {
		mocks.diskUse.mockResolvedValue({
			box: BOX,
			range: "today",
			at: T0,
			since: T0 - 86_400_000 * 3,
			firstDayOnly: false,
			away: { why: "offline", lastAt: since },
			boxes: [],
			rows: [],
			small: null,
			readBytes: 0,
			writtenBytes: 0,
			drives: [],
		});
		page("use", BOX);
		await screen.findByText(/second-box has been offline since/);
		await screen.findByText(/No numbers/);
		expect(screen.queryByText("second-box is offline")).toBeNull();
	});
});

describe("a box whose neod does not fit", () => {
	const old = {
		...SECOND,
		state: "old" as const,
		since: T0,
		update: { step: "failed" as const, message: "It has not enough space" },
	};

	// the reason is the box's own words, sent only to who may see Settings
	it("says that the update failed also where it is not told why", async () => {
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...old, update: { step: "failed" as const, message: null } },
		]);
		page(undefined, BOX);
		expect(await screen.findByText("Update second-box first")).toBeTruthy();
		expect(panel().textContent).toContain(
			"It runs an older neod, so its live numbers cannot be read. The update did not work.",
		);
	});

	it("says to update it first, why the update failed, and where to go", async () => {
		mocks.boxes.mockResolvedValue([HERE, old]);
		page(undefined, BOX);
		expect(await screen.findByText("Update second-box first")).toBeTruthy();
		expect(panel().textContent).toContain(
			"It runs an older neod, so its live numbers cannot be read. The update did not work: It has not enough space.",
		);
		expect(
			screen
				.getByRole("link", { name: "Open Settings › Boxes" })
				.getAttribute("href"),
		).toBe("/settings/boxes");
		expect((await chip(/second-box/)).textContent).toBe("second-boxupdate");
		expect(mocks.live.mock.calls.some(([i]) => i?.box === BOX)).toBe(false);
	});

	it("says so while neod updates it by itself", async () => {
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...old, update: { step: "installing" as const, message: null } },
		]);
		page(undefined, BOX);
		expect(await screen.findByText("second-box is being updated")).toBeTruthy();
		expect((await chip(/second-box/)).textContent).toBe("second-boxupdating");
	});

	it("says to update this server when the box is the newer one", async () => {
		mocks.boxes.mockResolvedValue([HERE, { ...old, newer: true as const }]);
		page(undefined, BOX);
		expect(await screen.findByText("Update this server first")).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: "Open Settings › Updates" })
				.getAttribute("href"),
		).toBe("/settings/updates");
	});
});

/** The sidebar's lists as text: the label and where it goes. */
function Side() {
	const sections = activityNav.useSidebar?.() ?? [];
	return (
		<ul aria-label="side">
			{sections.flatMap((section) =>
				section.items.map((item) => (
					<li key={item.id}>
						{item.label} {item.href}
					</li>
				)),
			)}
		</ul>
	);
}

describe("the sidebar and the links of rows", () => {
	const side = () => screen.getByRole("list", { name: "side" }).textContent;

	it("lists the stacks and machines of the chosen box, and nothing for one that is away", async () => {
		const user = userEvent.setup();
		const { queryClient } = mountWith(
			<>
				<Side />
				<ActivityPage />
			</>,
		);
		await switcher();
		await emitTo(live, "local", { kind: "snapshot", latest: localSnapshot() });
		expect(side()).toContain("media /activity/containers/media");
		await user.click(await chip("second-box"));
		expect(side()).not.toContain("media");
		await waitFor(() => expect(live.has(BOX)).toBe(true));
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect(side()).toContain(`photos /activity/containers/photos?box=${BOX}`);
		expect(side()).toContain(`build-01 /activity/vms/build-01?box=${BOX}`);
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...SECOND, state: "away", since: T0 },
		]);
		await queryClient.refetchQueries({ queryKey: ["activity", "boxes"] });
		await waitFor(() => expect(side()).toBe(""));
	});

	it("links a row of a box to a page only where the panel has it on that box", async () => {
		mocks.stacks.mockResolvedValue([{ name: "photos", box: BOX }]);
		mocks.machines.mockResolvedValue([
			{ id: "uuid-local", name: "build-01", box: "local" },
		]);
		page(undefined, BOX);
		await waitFor(() => expect(live.has(BOX)).toBe(true));
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect(
			(await screen.findByRole("link", { name: "photos" })).getAttribute(
				"href",
			),
		).toBe("/docker/photos");
		// the machine of that name is this server's, not the box's
		expect(screen.getAllByText("build-01").length).toBeGreaterThan(0);
		expect(screen.queryByRole("link", { name: "build-01" })).toBeNull();
	});
});

describe("Processes of a box", () => {
	const listed = (name: string) =>
		sample([proc({ pid: 7, name })], { shares: [] });

	it("never shows this server's list under the box's name", async () => {
		const user = userEvent.setup();
		page("processes");
		await switcher();
		await waitFor(() => expect(server.procs.has("local")).toBe(true));
		await emitTo(server.procs, "local", listed("local-only-daemon"));
		expect(screen.getByText("local-only-daemon")).toBeTruthy();
		await user.click(await chip("second-box"));
		expect(screen.queryByText("local-only-daemon")).toBeNull();
		await waitFor(() => expect(server.procs.has(BOX)).toBe(true));
		await emitTo(server.procs, BOX, listed("box-worker"));
		expect(screen.getByText("box-worker")).toBeTruthy();
		await user.click(await chip("neo-host"));
		expect(screen.queryByText("box-worker")).toBeNull();
	});

	it("away: the notice and the saved history, no live list", async () => {
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...SECOND, state: "away", since: T0 },
		]);
		page("processes", BOX);
		await screen.findByText(/second-box has been offline since/);
		await waitFor(() =>
			expect(mocks.procTimeline).toHaveBeenLastCalledWith(
				expect.objectContaining({ box: BOX }),
				expect.anything(),
			),
		);
		expect(mocks.procs).not.toHaveBeenCalled();
		expect(screen.queryByRole("group", { name: "Part" })).toBeNull();
	});
});

describe("Hardware of a box", () => {
	const temps = (celsius: number) => ({
		temps: [{ name: "Tctl", celsius, highCelsius: null }],
	});

	it("never shows this server's readings under the box's name", async () => {
		const user = userEvent.setup();
		page("hardware");
		await switcher();
		await waitFor(() => expect(server.hw.has("local")).toBe(true));
		for (const i of [0, 1, 2])
			await emitTo(server.hw, "local", reading(i, temps(62)));
		await screen.findByRole("heading", { name: "Core 1" });
		mocks.hwSeries.mockReturnValue(new Promise(() => {}));
		mocks.hwFacts.mockReturnValue(new Promise(() => {}));
		await user.click(await chip("second-box"));
		expect(panel().textContent).not.toContain("62 °C");
		expect(screen.queryByRole("heading", { name: "Core 1" })).toBeNull();
		await waitFor(() => expect(server.hw.has(BOX)).toBe(true));
		for (const i of [0, 1]) await emitTo(server.hw, BOX, reading(i, temps(41)));
		expect(panel().textContent).toContain("41 °C");
		expect(panel().textContent).not.toContain("62 °C");
	});

	it("asks for the box's history, draws its holes and takes the energy from its watts", async () => {
		const user = userEvent.setup();
		const now = Date.now();
		mocks.boxes.mockResolvedValue([HERE, { ...SECOND, lastAt: now }]);
		mocks.hwSeries.mockImplementation(
			async (input: { names: string[]; box?: string }) =>
				input.names.map((name) => ({
					name,
					// the box draws 30 W, this server 10 W
					points: holedPoints(now).map((p) => ({
						at: p.at,
						value: input.box ? 30 : 10,
					})),
				})),
		);
		page("hardware", BOX);
		await waitFor(() => expect(server.hw.has(BOX)).toBe(true));
		for (const i of [0, 1]) await emitTo(server.hw, BOX, reading(i, temps(41)));
		expect(panel().textContent).not.toContain("Empty stretches");
		await user.click(screen.getByRole("button", { name: "24 h" }));
		const chart = await screen.findByRole("group", {
			name: /Package temperature/,
		});
		expect(chart.querySelectorAll("path.ch-ln")).toHaveLength(2);
		expect(screen.getByText(/nothing was measured then/)).toBeTruthy();
		expect(mocks.hwSeries.mock.calls.every(([i]) => i.box === BOX)).toBe(true);
		expect(mocks.hwFacts).toHaveBeenLastCalledWith({ box: BOX });
		// nine minutes at 30 W twice: the hole is not billed
		expect(panel().textContent).toContain("0.0090 kWh");
	});

	it("names the box where a sentence would say this host", async () => {
		mocks.hwFacts.mockResolvedValue(
			hwFacts({}, { gpu: "No GPU is reported by the kernel on second-box." }),
		);
		page("hardware", BOX);
		await waitFor(() => expect(server.hw.has(BOX)).toBe(true));
		await emitTo(server.hw, BOX, reading(0, { temps: [] }));
		expect(
			await screen.findByText("second-box reports no CPU package temperature."),
		).toBeTruthy();
	});

	it("away: the saved charts stay, without a live range and without live numbers", async () => {
		const now = Date.now();
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...SECOND, state: "away", since: now - 3_600_000 },
		]);
		mocks.hwSeries.mockImplementation(async (input: { names: string[] }) =>
			input.names
				.filter((n) => n !== "gpu.busy")
				.map((name) => ({
					name,
					points: holedPoints(now - 3_600_000).map((p) => ({
						at: p.at,
						value: 40,
					})),
				})),
		);
		page("hardware", BOX);
		await screen.findByText(/second-box has been offline since/);
		await screen.findByRole("group", { name: /Processor temperature/ });
		expect(screen.getByRole("group", { name: /Package power/ })).toBeTruthy();
		// nothing was saved of its graphics: no empty chart for them
		expect(screen.queryByRole("group", { name: /GPU/ })).toBeNull();
		expect(screen.getByText("second-box over time")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Live" })).toBeNull();
		expect(screen.queryByRole("heading", { name: "Core 1" })).toBeNull();
		expect(mocks.hwLive.mock.calls.some(([i]) => i?.box === BOX)).toBe(false);
		expect(mocks.hwFacts).not.toHaveBeenCalled();
		expect(mocks.hwSeries.mock.calls.every(([i]) => i.box === BOX)).toBe(true);
	});
});

describe("the screen of one stack or machine of a box", () => {
	it("shows the box's numbers, says whose, and has no events", async () => {
		mountWith(<BreakdownScreen kind="stack" name="photos" box={BOX} />);
		await waitFor(() => expect(live.has(BOX)).toBe(true));
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect(screen.getByText("Stack on second-box")).toBeTruthy();
		expect(screen.getByText("Share of second-box")).toBeTruthy();
		expect(screen.queryByText("Events")).toBeNull();
		await waitFor(() =>
			expect(mocks.history).toHaveBeenLastCalledWith({
				kind: "stack",
				key: "photos",
				range: "24h",
				box: BOX,
			}),
		);
		// a stack the panel does not list on that box has no page to open
		expect(screen.queryByRole("link", { name: /Open in Docker/ })).toBeNull();
	});

	it("links to the stack's page only when the panel has it on that box", async () => {
		mocks.stacks.mockResolvedValue([{ name: "photos", box: BOX }]);
		mountWith(<BreakdownScreen kind="stack" name="photos" box={BOX} />);
		expect(
			await screen.findByRole("link", { name: /Open in Docker/ }),
		).toBeTruthy();
	});

	it("keeps the saved share of a machine while its box is away", async () => {
		mocks.boxes.mockResolvedValue([
			HERE,
			{ ...SECOND, state: "away" as const, since: T0 },
		]);
		mocks.machines.mockResolvedValue([
			{ id: "uuid-local", name: "build-01", box: "local" },
			{ id: "uuid-9", name: "build-01", box: BOX },
		]);
		mountWith(<BreakdownScreen kind="vm" name="build-01" box={BOX} />);
		await screen.findByText(/second-box has been offline since/);
		await waitFor(() =>
			expect(mocks.history).toHaveBeenLastCalledWith({
				kind: "vm",
				key: "uuid-9",
				range: "24h",
				box: BOX,
			}),
		);
		expect(mocks.live.mock.calls.some(([i]) => i?.box === BOX)).toBe(false);
	});
});

describe("what the server says of a box that went quiet or was removed", () => {
	const AWAY = [HERE, { ...SECOND, state: "away" as const, since: T0 }];
	const gone = () => trpcError("There is no such box", "NOT_FOUND");
	const temps = (celsius: number) => ({
		temps: [{ name: "Tctl", celsius, highCelsius: null }],
	});
	/** A reading of the box taken `ago` milliseconds ago. */
	const taken = (ago: number) =>
		reading(0, { at: Date.now() - ago, ...temps(41) });
	const fail = (handlers: typeof live, box: string, error: unknown) =>
		act(async () => handlers.get(box)?.onError(error));

	it("says away as soon as the live round ends, without waiting for the next look", async () => {
		page(undefined, BOX);
		await waitFor(() => expect(live.has(BOX)).toBe(true));
		await emitTo(live, BOX, { kind: "snapshot", latest: boxSnapshot() });
		expect(tile("CPU")).toContain("77 %");
		mocks.boxes.mockResolvedValue(AWAY);
		await emitTo(live, BOX, { kind: "snapshot", latest: null });
		await screen.findByText(/second-box has been offline since/);
		expect(screen.queryByRole("region", { name: "second-box now" })).toBeNull();
	});

	it("an open hardware view of a silent box gives way to the away view", async () => {
		page("hardware", BOX);
		await waitFor(() => expect(server.hw.has(BOX)).toBe(true));
		await waitFor(() => expect(live.has(BOX)).toBe(true));
		await emitTo(server.hw, BOX, taken(2_000));
		await screen.findByRole("heading", { name: "Core 1" });
		mocks.boxes.mockResolvedValue(AWAY);
		await emitTo(live, BOX, { kind: "snapshot", latest: null });
		await screen.findByText(/second-box has been offline since/);
		expect(screen.queryByRole("heading", { name: "Core 1" })).toBeNull();
		expect(panel().textContent).not.toContain("41 °C");
	});

	it("does not show a box's reading of a while ago as a current one", async () => {
		const { queryClient } = page("hardware", BOX);
		await waitFor(() => expect(server.hw.has(BOX)).toBe(true));
		await emitTo(server.hw, BOX, taken(2 * 60_000));
		await screen.findByRole("heading", { name: "Core 1" });
		const look = () =>
			act(() =>
				queryClient.refetchQueries({ queryKey: ["activity", "boxes"] }),
			);
		mocks.boxes.mockResolvedValue(AWAY);
		await look();
		await screen.findByText(/second-box has been offline since/);
		mocks.boxes.mockResolvedValue([HERE, SECOND]);
		await look();
		await waitFor(() =>
			expect(
				screen.queryByText(/second-box has been offline since/),
			).toBeNull(),
		);
		expect(screen.queryByRole("heading", { name: "Core 1" })).toBeNull();
	});

	it.each([
		["overview", () => live],
		["hardware", () => server.hw],
		["processes", () => server.procs],
	])(
		"%s: a removed box gives way to this server, without a word of reconnecting",
		async (tab, of) => {
			page(tab, BOX);
			await waitFor(() => expect(of().has(BOX)).toBe(true));
			mocks.boxes.mockResolvedValue([HERE]);
			await fail(of(), BOX, gone());
			expect(screen.queryByText("Reconnecting")).toBeNull();
			await waitFor(() =>
				expect(screen.queryByRole("group", { name: "Box" })).toBeNull(),
			);
			await waitFor(() => expect(of().has("local")).toBe(true));
			expect(panel().textContent).not.toContain("second-box");
		},
	);

	it("System says it could not be read instead of keeping a box's old facts", async () => {
		const { queryClient } = page("system", BOX);
		await screen.findByText("Load");
		mocks.system.mockRejectedValue(
			trpcError(
				"The system numbers could not be read just now.",
				"UNAVAILABLE",
			),
		);
		act(() => {
			void queryClient.refetchQueries({ queryKey: ["activity", "system"] });
		});
		await screen.findByText("System numbers are not available");
		expect(screen.queryByText("Load")).toBeNull();
	});

	it("says how many processes a cut list is cut from", async () => {
		page("processes", BOX);
		await waitFor(() => expect(server.procs.has(BOX)).toBe(true));
		await emitTo(
			server.procs,
			BOX,
			sample([proc({ pid: 7, name: "box-worker" })], {
				shares: [],
				truncated: true,
				totalProcesses: 12345,
			}),
		);
		expect(panel().textContent).toContain(
			"The list does not show every one of the 12,345 processes of second-box.",
		);
	});
});
