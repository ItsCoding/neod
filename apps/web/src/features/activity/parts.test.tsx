import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { appsFor } from "@/features/desktop/builtin-apps";
import { windowKeyOf } from "@/pages";
import { ActivityBreakdown } from "./ActivityBreakdown";
import { ActivityStrip, topConsumers } from "./ActivityStrip";
import { DesktopWidgets } from "./DesktopWidgets";
import { bytes, inTime, percent, rate, uptime } from "./format";
import { activityTabsFor, resolveActivityTab } from "./tabs";
import { events, points, row, snapshot, T0 } from "./test-fixtures";
import { loadWidgets, saveWidgets, WIDGETS_KEY } from "./widgets";

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	history: vi.fn(),
	events: vi.fn(),
	features: vi.fn(),
	hostInfo: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		host: { info: { query: mocks.hostInfo } },
		activity: {
			live: { subscribe: mocks.subscribe },
			history: { query: mocks.history },
			events: { query: mocks.events },
		},
	},
}));

vi.mock("@/components/shell/nav", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@/components/shell/nav")>();
	return {
		...actual,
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
	};
});

type Handlers = { onData: (event: unknown) => void };
let live: Handlers;
const emit = (event: unknown) => act(() => live.onData(event));

function wrap(node: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>{node}</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.features.mockResolvedValue(["home", "activity", "desktop"]);
	mocks.hostInfo.mockResolvedValue({ timeZone: "UTC" });
	mocks.history.mockResolvedValue(points(20));
	mocks.events.mockResolvedValue(events);
	mocks.subscribe.mockImplementation((_input: unknown, handlers: Handlers) => {
		live = handlers;
		return { unsubscribe: vi.fn() };
	});
});

describe("format", () => {
	it("bytes, rates and percents read like the rest of neod", () => {
		expect(bytes(0)).toBe("0 B");
		expect(bytes(1500)).toBe("1.5 kB");
		expect(bytes(5 * 1e6)).toBe("5 MB");
		expect(bytes(1.5 * 1e9)).toBe("1.5 GB");
		expect(bytes(12 * 1e9)).toBe("12 GB");
		expect(bytes(null)).toBe("—");
		expect(bytes(Number.NaN)).toBe("—");
		expect(rate(0)).toBe("0 B/s");
		expect(rate(0.4)).toBe("0 B/s");
		expect(rate(2 * 1e6)).toBe("2 MB/s");
		expect(percent(0)).toBe("0 %");
		expect(percent(0.04)).toBe("<0.1 %");
		expect(percent(3.14)).toBe("3.1 %");
		expect(percent(42.4)).toBe("42 %");
	});
	it("forecast and uptime words", () => {
		expect(inTime(T0 + 30 * 60_000, T0)).toBe("in 30 min");
		expect(inTime(T0 + 5 * 3_600_000, T0)).toBe("in 5 h");
		expect(inTime(T0 + 20 * 86_400_000, T0)).toBe("in 20 days");
		expect(inTime(T0 + 200 * 86_400_000, T0)).toBe("in 7 months");
		expect(uptime(90)).toBe("1 min");
		expect(uptime(3 * 3600 + 5 * 60)).toBe("3 h 5 min");
		expect(uptime(2 * 86_400 + 4 * 3600)).toBe("2 d 4 h");
	});
});

describe("tabs and wiring", () => {
	it("an unknown tab and a tab of a missing feature resolve to the Overview", () => {
		expect(resolveActivityTab("system", ["activity"]).id).toBe("system");
		expect(resolveActivityTab("containers", ["activity"]).id).toBe("overview");
		expect(resolveActivityTab("containers", ["activity", "docker"]).id).toBe(
			"containers",
		);
		expect(resolveActivityTab("nope", undefined).id).toBe("overview");
		expect(activityTabsFor(undefined).map((t) => t.id)).toEqual([
			"overview",
			"processes",
			"system",
		]);
	});
	it("Network, Connectivity and Speed are not Activity tabs any more (they are pages of the Network app)", () => {
		const ids = (features: Parameters<typeof activityTabsFor>[0]) =>
			activityTabsFor(features).map((t) => t.id);
		for (const id of ["network", "connectivity", "speed"]) {
			expect(ids(["activity", "docker", "machines"])).not.toContain(id);
			expect(resolveActivityTab(id, ["activity"]).id).toBe("overview");
		}
	});
	it("the Activity app is a desktop app and a page of the shell with the feature, and every tab is its one window", () => {
		expect(appsFor(["activity"]).map((a) => a.id)).toEqual([
			"activity",
			"network",
			"disk",
			"drop",
		]);
		expect(appsFor(["home"]).some((a) => a.id === "activity")).toBe(false);
		expect(windowKeyOf("/activity")).toBe("activity");
		expect(windowKeyOf("/activity/system")).toBe("activity");
		expect(appsFor(["home", "activity"]).map((a) => a.launchHref)).toEqual([
			"/home",
			"/activity",
			"/network",
			"/disk",
			"/drop",
		]);
		expect(appsFor(["home"]).some((a) => a.launchHref === "/activity")).toBe(
			false,
		);
	});
});

describe("widgets storage", () => {
	it("reads only a valid choice; anything else is all off", () => {
		const read = (value: string | null) =>
			loadWidgets({ getItem: () => value });
		const off = { cpu: false, memory: false, network: false };
		expect(read(null)).toEqual(off);
		expect(read("not json")).toEqual(off);
		expect(read("[1]")).toEqual(off);
		expect(read('{"cpu":"yes","memory":true}')).toEqual({
			cpu: false,
			memory: true,
			network: false,
		});
	});
	it("a blocked storage does not throw", () => {
		expect(() =>
			saveWidgets(
				{
					setItem: () => {
						throw new Error("quota");
					},
				},
				{ cpu: true, memory: false, network: false },
			),
		).not.toThrow();
	});
});

describe("DesktopWidgets", () => {
	const turnOn = (state: object) =>
		localStorage.setItem(WIDGETS_KEY, JSON.stringify(state));

	it("renders nothing and subscribes to nothing with no widget on", () => {
		wrap(<DesktopWidgets enabled />);
		expect(screen.queryByTestId("desktop-widgets")).toBeNull();
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});

	it("renders nothing when the Activity app is off, whatever was chosen before", () => {
		turnOn({ cpu: true });
		wrap(<DesktopWidgets enabled={false} />);
		expect(screen.queryByTestId("desktop-widgets")).toBeNull();
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});

	it("shows the chosen widgets with live numbers, and hiding one remembers it", async () => {
		const user = userEvent.setup();
		turnOn({ cpu: true, memory: true, network: false });
		wrap(<DesktopWidgets enabled />);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		const layer = await screen.findByTestId("desktop-widgets");
		expect(within(layer).getByText("40 %")).toBeTruthy();
		expect(within(layer).getByText("16 GB")).toBeTruthy();
		expect(within(layer).getByText("of 32 GB")).toBeTruthy();
		expect(within(layer).queryByText("Network")).toBeNull();
		await user.click(
			within(layer).getByRole("button", { name: "Hide the CPU widget" }),
		);
		expect(within(layer).queryByText("40 %")).toBeNull();
		expect(JSON.parse(localStorage.getItem(WIDGETS_KEY) ?? "{}")).toEqual({
			cpu: false,
			memory: true,
			network: false,
		});
	});

	it("a widget shows a dash until the first round", async () => {
		turnOn({ network: true });
		wrap(<DesktopWidgets enabled />);
		const layer = await screen.findByTestId("desktop-widgets");
		expect(within(layer).getAllByText("-").length).toBeGreaterThan(0);
	});
});

describe("ActivityStrip", () => {
	it("is the three biggest CPU users and a link, not counting containers of a stack twice", async () => {
		wrap(<ActivityStrip />);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		const strip = await screen.findByRole("region", { name: "Activity" });
		expect(
			within(strip)
				.getByRole("link", { name: "Activity" })
				.getAttribute("href"),
		).toBe("/activity");
		const text = strip.textContent ?? "";
		expect(text).toContain("win11");
		expect(text).toContain("15 %");
		expect(text).toContain("media");
		expect(text).not.toContain("media-jellyfin-1");
	});

	it("says nothing is busy when nothing is", async () => {
		wrap(<ActivityStrip />);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({
			kind: "snapshot",
			latest: snapshot({ rows: [row("host", "host", { cpuPct: 1 })] }),
		});
		expect(
			await screen.findByText("Nothing is using much right now."),
		).toBeTruthy();
	});

	it("renders nothing with the feature off and never subscribes", async () => {
		mocks.features.mockResolvedValue(["home"]);
		const { container } = wrap(<ActivityStrip />);
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});

	it("topConsumers ranks and drops idle rows", () => {
		const rows = [
			row("stack", "a", { cpuPct: 0 }),
			row("stack", "b", { cpuPct: 2 }),
			row("unit", "c", { cpuPct: 9 }),
			row("container", "d", { cpuPct: 50, stack: "b" }),
			row("container", "solo", { cpuPct: 4 }),
		];
		expect(topConsumers(rows, 2).map((r) => r.key)).toEqual(["c", "solo"]);
	});
});

describe("ActivityBreakdown", () => {
	it("a stack gets its saved share over time, its containers now and its own events", async () => {
		wrap(
			<ActivityBreakdown
				subject={{ kind: "stack", key: "media" }}
				label="media"
			/>,
		);
		await waitFor(() => expect(mocks.subscribe).toHaveBeenCalled());
		emit({ kind: "snapshot", latest: snapshot() });
		expect(await screen.findByText("Share of the host")).toBeTruthy();
		const list = await screen.findByRole("list", {
			name: "Containers of this stack, right now",
		});
		expect(
			within(list)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			expect.stringContaining("media-jellyfin-1"),
			expect.stringContaining("media-db-1"),
		]);
		expect(mocks.history).toHaveBeenCalledWith({
			kind: "stack",
			key: "media",
			range: "24h",
		});
		await waitFor(() =>
			expect(mocks.events).toHaveBeenCalledWith({
				subjectKind: "stack",
				subjectKey: "media",
				limit: 8,
			}),
		);
	});

	it("a machine is asked for by its uuid and has no container list", async () => {
		const user = userEvent.setup();
		wrap(
			<ActivityBreakdown
				subject={{ kind: "vm", key: "uuid-1" }}
				label="win11"
			/>,
		);
		await waitFor(() => expect(mocks.history).toHaveBeenCalled());
		expect(mocks.history).toHaveBeenCalledWith({
			kind: "vm",
			key: "uuid-1",
			range: "24h",
		});
		expect(
			screen.queryByRole("list", { name: /Containers of this stack/ }),
		).toBeNull();
		await user.click(await screen.findByRole("button", { name: "30 d" }));
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({
				kind: "vm",
				key: "uuid-1",
				range: "30d",
			}),
		);
	});

	it("renders nothing and asks for nothing when the Activity app is off", async () => {
		mocks.features.mockResolvedValue(["home", "machines"]);
		const { container } = wrap(
			<ActivityBreakdown
				subject={{ kind: "vm", key: "uuid-1" }}
				label="win11"
			/>,
		);
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(container.textContent).toBe("");
		expect(mocks.history).not.toHaveBeenCalled();
		expect(mocks.subscribe).not.toHaveBeenCalled();
	});
});
