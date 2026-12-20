import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { Details } from "./Details";
import { history, run, state, summary } from "./fixtures";
import { HistorySection } from "./HistorySection";
import { RunsTable } from "./RunsTable";
import { SpeedTab } from "./SpeedTab";
import { makeApi, renderSpeed } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const DAY = 86_400_000;
const T0 = 1_800_000_000_000;

const three = () =>
	history([
		summary({ id: "a", startedAt: T0 - 2 * DAY, downBps: 130e6 }),
		summary({
			id: "b",
			startedAt: T0 - DAY,
			status: "failed",
			error: "No internet connection",
			downBps: null,
			upBps: null,
			latencyMs: null,
			loss: null,
			colo: null,
		}),
		summary({ id: "c", startedAt: T0, trigger: "manual", downBps: 150e6 }),
	]);

beforeEach(() => {
	Object.assign(api, makeApi());
	api.speedtest.state.query.mockResolvedValue(state());
	api.speedtest.latest.query.mockResolvedValue(run());
	api.speedtest.history.query.mockResolvedValue(three());
	api.speedtest.get.query.mockImplementation(({ id }: { id: string }) =>
		Promise.resolve(
			run({ id, status: "ok", downBps: 77e6, upBps: 9e6, trigger: "manual" }),
		),
	);
	api.speedtest.run.mutate.mockResolvedValue({ runId: "r9" });
});

describe("HistorySection", () => {
	it("asks for 7 days first, and for the new range when a button is pressed", async () => {
		renderSpeed(<HistorySection selectedId={null} onSelect={() => {}} />);
		await waitFor(() =>
			expect(api.speedtest.history.query).toHaveBeenCalledWith({ range: "7d" }),
		);
		await userEvent.click(screen.getByRole("button", { name: "30d" }));
		await waitFor(() =>
			expect(api.speedtest.history.query).toHaveBeenCalledWith({
				range: "30d",
			}),
		);
		await userEvent.click(screen.getByRole("button", { name: "24h" }));
		await waitFor(() =>
			expect(api.speedtest.history.query).toHaveBeenCalledWith({
				range: "24h",
			}),
		);
	});

	it("draws both charts and says what is typical from the medians", async () => {
		renderSpeed(<HistorySection selectedId={null} onSelect={() => {}} />);
		expect(
			await screen.findByText("Typical: 140 Mbps down, 24 Mbps up, 35 ms"),
		).toBeTruthy();
		expect(
			screen.getByRole("group", { name: /^Download and upload speed in Mbps/ }),
		).toBeTruthy();
		expect(
			screen.getByRole("group", { name: /^Idle latency, loaded latency/ }),
		).toBeTruthy();
	});

	it("an empty range says so and has no table", async () => {
		api.speedtest.history.query.mockResolvedValue(history([]));
		renderSpeed(<HistorySection selectedId={null} onSelect={() => {}} />);
		expect(await screen.findByText("No tests in this range")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
	});

	it("a history that cannot be read says so", async () => {
		api.speedtest.history.query.mockRejectedValue(new Error("down"));
		renderSpeed(<HistorySection selectedId={null} onSelect={() => {}} />);
		expect(
			await screen.findByText("The history could not be read"),
		).toBeTruthy();
	});
});

describe("RunsTable", () => {
	const runs = three().runs;

	it("lists the newest run first with its numbers, trigger, server and status", () => {
		renderSpeed(
			<RunsTable runs={runs} selectedId={null} onSelect={() => {}} />,
		);
		const rows = screen.getAllByRole("row").slice(1);
		expect(rows).toHaveLength(3);
		expect(within(rows[0] as HTMLElement).getByText("150 Mbps")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("Manual")).toBeTruthy();
		expect(within(rows[0] as HTMLElement).getByText("FRA")).toBeTruthy();
		expect(within(rows[2] as HTMLElement).getByText("130 Mbps")).toBeTruthy();
	});

	it("clicking a row's time calls onSelect with its id", async () => {
		const onSelect = vi.fn();
		renderSpeed(
			<RunsTable runs={runs} selectedId={null} onSelect={onSelect} />,
		);
		const rows = screen.getAllByRole("row").slice(1);
		await userEvent.click(within(rows[1] as HTMLElement).getByRole("button"));
		expect(onSelect).toHaveBeenCalledWith("b");
	});

	it("the status carries the error as its title, and the selected row is marked", () => {
		renderSpeed(<RunsTable runs={runs} selectedId="b" onSelect={() => {}} />);
		const failed = screen.getByText("Failed");
		expect(failed.closest("[title]")?.getAttribute("title")).toBe(
			"No internet connection",
		);
		const pressed = screen
			.getAllByRole("button")
			.filter((b) => b.getAttribute("aria-pressed") === "true");
		expect(pressed).toHaveLength(1);
	});
});

describe("Details", () => {
	it("a box plot per size with measured of planned, latency sets and the two bursts", () => {
		renderSpeed(<Details run={run()} />);
		expect(screen.getByText("100 kB download test (1/10)")).toBeTruthy();
		expect(screen.getByText("10 MB download test (2/6)")).toBeTruthy();
		expect(screen.getByText("10 MB upload test (1/4)")).toBeTruthy();
		expect(screen.getByText("Unloaded")).toBeTruthy();
		expect(screen.getByText("During download")).toBeTruthy();
		expect(screen.getByText("During upload")).toBeTruthy();
		expect(screen.getByText("Received 100 of 100")).toBeTruthy();
		expect(screen.getByText("Received 98 of 100")).toBeTruthy();
		expect(
			screen.getByRole("img", {
				name: /^10 MB download test \(2\/6\): median 147 Mbps/,
			}),
		).toBeTruthy();
	});

	it("a run whose points were removed says so", () => {
		renderSpeed(<Details run={run({ points: null })} />);
		expect(
			screen.getByText(
				/The detailed measurements of this run are no longer kept/,
			),
		).toBeTruthy();
	});
});

describe("the Speed tab with a picked run", () => {
	it("a row shows that run above with Back to latest, which shows the latest again", async () => {
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("143 Mbps")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Back to latest" })).toBeNull();
		const rows = (await screen.findAllByRole("row")).slice(1);
		await userEvent.click(within(rows[2] as HTMLElement).getByRole("button"));
		expect(await screen.findByText("77 Mbps")).toBeTruthy();
		expect(api.speedtest.get.query).toHaveBeenCalledWith({ id: "a" });
		expect(screen.getByText("Selected run")).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Back to latest" }),
		);
		expect(await screen.findByText("Latest run")).toBeTruthy();
		expect(screen.queryByText("77 Mbps")).toBeNull();
	});

	it("has no accessibility violations with history and details", async () => {
		const { container } = renderSpeed(<SpeedTab />);
		await screen.findAllByRole("row");
		expect((await axe(container)).violations).toEqual([]);
	});
});
