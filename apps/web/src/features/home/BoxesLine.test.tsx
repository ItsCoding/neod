import type { ActivityGlanceView, BoxView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { BoxesLine, Computers } from "./BoxesLine";

const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() } },
	activity: { glance: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// What this session's network allows (the provider is not mounted in this test): no levels = nothing is restricted.
const access = vi.hoisted(() => ({
	levels: undefined as Record<string, string> | undefined,
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => ({
		network: access.levels ? "lan" : undefined,
		ip: undefined,
		levels: access.levels,
	}),
}));

const local: BoxView = {
	id: "local",
	name: "neo-host",
	color: "blue",
	address: "192.168.1.10",
	link: "online",
	since: 0,
	reason: null,
	release: "0.9.4",
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: null,
	terminalEnabled: true,
	canWake: false,
};
const second: BoxView = {
	...local,
	id: "box-00000b02",
	name: "box-2",
	color: "green",
	address: "192.168.1.11",
};

const GB = 1e9;
const HERE: ActivityGlanceView = {
	box: "local",
	name: "neo-host",
	color: "blue",
	state: "live",
	since: null,
	lastAt: 1,
	values: {
		at: 1,
		cpuPct: 12,
		memUsedBytes: 9.4 * GB,
		memTotalBytes: 32 * GB,
		tempC: 52.4,
		disk: { mount: "/", usedBytes: 610 * GB, totalBytes: 1000 * GB },
	},
};
const THERE: ActivityGlanceView = {
	...HERE,
	box: "box-00000b02",
	name: "box-2",
	color: "green",
	values: {
		at: 1,
		cpuPct: 34,
		memUsedBytes: 18 * GB,
		memTotalBytes: 64 * GB,
		tempC: null,
		disk: { mount: "/", usedBytes: 860 * GB, totalBytes: 1000 * GB },
	},
};

function renderLine() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<BoxesLine />
			<Computers />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	access.levels = undefined;
	api.features.list.query.mockReset().mockResolvedValue(["home", "settings"]);
	api.boxes.list.query.mockReset().mockResolvedValue([local]);
	api.activity.glance.query.mockReset().mockResolvedValue([HERE]);
});

describe("the line of boxes on Home", () => {
	it("shows nothing while no box is added", async () => {
		const { container } = renderLine();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});

	it("shows an added box by its own name and colour, with its state", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		renderLine();
		const link = await screen.findByRole("link", { name: /box-2/ });
		expect(link.getAttribute("href")).toBe("/settings/boxes");
		expect(link.textContent).toBe("box-2online");
		expect(
			link
				.querySelector<HTMLElement>(".bx-chip[data-colour]")
				?.style.getPropertyValue("--c-dark"),
		).toBe("#4ade80");
		// "box" is Settings' own word: the line names the computer, and says nothing else of that kind
		expect(link.textContent).not.toMatch(/boxes/i);
	});

	it("says when a box is offline, and since when", async () => {
		api.boxes.list.query.mockResolvedValue([
			local,
			{
				...second,
				link: "offline",
				since: new Date(2026, 11, 21, 8, 14).getTime(),
			},
		]);
		renderLine();
		expect(await screen.findByText(/^offline since /)).toBeTruthy();
	});

	it("does not ask again every half minute while no box is added", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderLine();
			await waitFor(() =>
				expect(api.boxes.list.query).toHaveBeenCalledTimes(1),
			);
			await vi.advanceTimersByTimeAsync(95_000);
			expect(api.boxes.list.query).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps reading the state of an added box", async () => {
		api.boxes.list.query.mockResolvedValue([local, second]);
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderLine();
			await waitFor(() =>
				expect(api.boxes.list.query).toHaveBeenCalledTimes(1),
			);
			await vi.advanceTimersByTimeAsync(65_000);
			expect(api.boxes.list.query.mock.calls.length).toBeGreaterThanOrEqual(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not ask for the boxes where this network hides Settings (no refused call, no audit row)", async () => {
		access.levels = { settings: "hidden" };
		const { container } = renderLine();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(api.boxes.list.query).not.toHaveBeenCalled();
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});

	it("asks where Settings is only view-only", async () => {
		access.levels = { settings: "view" };
		renderLine();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
	});

	it("does not ask for the boxes where Settings is off", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		const { container } = renderLine();
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(api.boxes.list.query).not.toHaveBeenCalled();
		expect(container.querySelector(".hm-boxes")).toBeNull();
	});
});

describe("one row per computer on Home", () => {
	beforeEach(() => {
		api.features.list.query.mockResolvedValue(["home", "settings", "activity"]);
		api.boxes.list.query.mockResolvedValue([local, second]);
		api.activity.glance.query.mockResolvedValue([HERE, THERE]);
	});
	const rows = () => screen.findByRole("list", { name: "Computers" });
	const row = async (name: RegExp) =>
		within(await rows()).getByRole("link", { name });

	it("is not asked for while no box is added: Home is as it was", async () => {
		api.boxes.list.query.mockResolvedValue([local]);
		const { container } = renderLine();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(api.activity.glance.query).not.toHaveBeenCalled();
		expect(container.textContent).toBe("");
	});

	it("shows both computers with their numbers, in place of the line", async () => {
		const { container } = renderLine();
		expect((await row(/neo-host/)).textContent).toBe(
			"neo-hostonline · 192.168.1.10CPU12 %Memory9.4 GB of 32 GBTemperature52 °CFullest disk61 % /",
		);
		expect((await row(/box-2/)).textContent).toBe(
			"box-2online · 192.168.1.11CPU34 %Memory18 GB of 64 GBTemperature–Fullest disk86 % /",
		);
		expect(container.querySelector(".hm-boxes")).toBeNull();
		// only a nearly full disk is marked
		expect(container.querySelectorAll(".hm-pc-v.is-warn")).toHaveLength(1);
		expect((await axe(container)).violations).toEqual([]);
	});

	it("opens Activity on that computer", async () => {
		renderLine();
		expect((await row(/neo-host/)).getAttribute("href")).toBe(
			"/activity?box=local",
		);
		expect((await row(/box-2/)).getAttribute("href")).toBe(
			"/activity?box=box-00000b02",
		);
	});

	it("says since when a box is away, and shows no numbers of it", async () => {
		api.activity.glance.query.mockResolvedValue([
			HERE,
			{
				...THERE,
				state: "away",
				since: new Date(2026, 11, 21, 8, 14).getTime(),
				values: null,
			},
		]);
		renderLine();
		const away = await row(/box-2/);
		expect(away.textContent).toMatch(/^box-2offline since /);
		expect(away.textContent).toContain(
			"No numbers while it is away. Its history is in Activity.",
		);
		expect(away.textContent).not.toContain("CPU");
	});

	it("says to update a box whose neod is older", async () => {
		api.activity.glance.query.mockResolvedValue([
			HERE,
			{ ...THERE, state: "old", since: 1, values: null },
		]);
		renderLine();
		expect((await row(/box-2/)).textContent).toBe(
			"box-2needs an updateUpdate box-2 first: no numbers until then. Its history is in Activity.",
		);
	});

	it("keeps the old line where Activity is hidden on this network, and asks nothing of it", async () => {
		access.levels = { activity: "hidden", settings: "full" };
		const { container } = renderLine();
		expect(await screen.findByRole("link", { name: /box-2/ })).toBeTruthy();
		expect(container.querySelector(".hm-boxes")).not.toBeNull();
		expect(api.activity.glance.query).not.toHaveBeenCalled();
	});

	it("keeps the old line where the numbers cannot be read", async () => {
		api.activity.glance.query.mockRejectedValue(new Error("no"));
		const { container } = renderLine();
		await waitFor(() =>
			expect(container.querySelector(".hm-boxes")).not.toBeNull(),
		);
	});

	it("shows the rows where Activity is allowed and Settings is not", async () => {
		access.levels = { settings: "hidden", activity: "view" };
		renderLine();
		expect((await row(/box-2/)).textContent).toContain("box-2onlineCPU34 %");
		expect(api.boxes.list.query).not.toHaveBeenCalled();
	});

	it("reads the numbers again now and then", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			renderLine();
			await rows();
			const before = api.activity.glance.query.mock.calls.length;
			await vi.advanceTimersByTimeAsync(35_000);
			expect(api.activity.glance.query.mock.calls.length).toBeGreaterThan(
				before,
			);
		} finally {
			vi.useRealTimers();
		}
	});
});
