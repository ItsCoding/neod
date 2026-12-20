import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { history, live, run, state, summary } from "./fixtures";
import { LatestRun } from "./LatestRun";
import { LocationCard } from "./LocationCard";
import { SpeedTab } from "./SpeedTab";
import { makeApi, renderSpeed } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	Object.assign(api, makeApi());
	api.speedtest.state.query.mockResolvedValue(state());
	api.speedtest.latest.query.mockResolvedValue(run());
	// numbers of its own, so that a value of the latest run is not also in the table
	api.speedtest.history.query.mockResolvedValue(
		history([summary({ downBps: 120e6, upBps: 18e6, latencyMs: 30, loss: 0 })]),
	);
	api.speedtest.run.mutate.mockResolvedValue({ runId: "r9" });
});

describe("the Speed tab, latest run", () => {
	it("shows the numbers of the latest run with the schedule line", async () => {
		renderSpeed(<SpeedTab />);
		const download = await screen.findByRole("region", { name: "Download" });
		expect(within(download).getByText("143 Mbps")).toBeTruthy();
		const upload = screen.getByRole("region", { name: "Upload" });
		expect(within(upload).getByText("24.5 Mbps")).toBeTruthy();
		const latency = screen.getByRole("region", { name: "Latency" });
		expect(within(latency).getByText("37.7 ms")).toBeTruthy();
		expect(screen.getByText("↓ 61.2 ms")).toBeTruthy();
		expect(screen.getByText("↑ 88.4 ms")).toBeTruthy();
		expect(screen.getByText("1.5 %")).toBeTruthy();
		expect(screen.getByText(/^last run /)).toBeTruthy();
		expect(screen.getByText(/^next /)).toBeTruthy();
		expect(screen.getAllByText("90th percentile").length).toBe(2);
	});

	it("says the schedule is off", async () => {
		api.speedtest.state.query.mockResolvedValue(state({ nextRunAt: null }));
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("Schedule off")).toBeTruthy();
	});

	it("the empty state says no test yet and offers Run now, which starts one", async () => {
		api.speedtest.state.query.mockResolvedValue(
			state({ lastRunAt: null, nextRunAt: 1_800_021_600_000 }),
		);
		api.speedtest.latest.query.mockResolvedValue(null);
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("No test yet")).toBeTruthy();
		expect(screen.queryByText("Server location")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Run now" }));
		await waitFor(() => expect(api.speedtest.run.mutate).toHaveBeenCalled());
	});

	it("while a run goes: its label, no Run now, and the points so far in the numbers", async () => {
		api.speedtest.state.query.mockResolvedValue(state({ running: live() }));
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("Measuring upload · 10 MB")).toBeTruthy();
		const button = screen.getByRole("button", { name: "Run now" });
		expect((button as HTMLButtonElement).disabled).toBe(true);
		// the 90th percentile of the live download points (100 and 140 Mbps)
		expect(screen.getByText("136 Mbps")).toBeTruthy();
		expect(screen.getByText("20 Mbps")).toBeTruthy();
		expect(screen.getByText("41 ms")).toBeTruthy();
	});

	it("a running test shows a bar that fills step by step, with the schedule line inside the card", async () => {
		api.speedtest.state.query.mockResolvedValue(
			state({ running: live({ phase: "download" }) }),
		);
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("Step 3 of 4")).toBeTruthy();
		const bar = screen.getByRole("progressbar");
		expect(bar.getAttribute("aria-valuenow")).toBe("50");
		const steps = screen.getByRole("list", { name: "Steps of the test" });
		expect(
			[...steps.querySelectorAll("li")].map((li) => li.dataset.state),
		).toEqual(["done", "done", "current", "next"]);
		const card = screen.getByText("running now").closest(".card");
		expect(card?.textContent).toMatch(/Latest run/);
	});

	it("a partial run shows its error line", async () => {
		api.speedtest.latest.query.mockResolvedValue(
			run({
				status: "partial",
				error: "A request timed out after 30 s",
				upBps: null,
			}),
		);
		renderSpeed(<SpeedTab />);
		expect(
			await screen.findByText("A request timed out after 30 s"),
		).toBeTruthy();
		expect(screen.getByText("The test stopped early")).toBeTruthy();
	});

	it("a slot that is overdue reads next soon, not a time that has passed; a run going reads running now", async () => {
		api.speedtest.state.query.mockResolvedValue(
			state({ nextRunAt: Date.now() - 60_000 }),
		);
		const first = renderSpeed(<SpeedTab />);
		expect(await screen.findByText("next soon")).toBeTruthy();
		expect(screen.queryByText(/^next \d/)).toBeNull();
		first.unmount();
		api.speedtest.state.query.mockResolvedValue(state({ running: live() }));
		renderSpeed(<SpeedTab />);
		expect(await screen.findByText("running now")).toBeTruthy();
	});

	it("when the newest run failed, a note on top says so with its error; the numbers are the older run's", async () => {
		api.speedtest.state.query.mockResolvedValue(
			state({ lastRunAt: 1_800_000_500_000 }),
		);
		api.speedtest.history.query.mockResolvedValue(
			history([
				summary({ id: "r1", startedAt: 1_800_000_000_000 }),
				summary({
					id: "r3",
					startedAt: 1_800_000_500_000,
					status: "failed",
					error: "Cloudflare refused the request (429)",
				}),
			]),
		);
		renderSpeed(<SpeedTab />);
		expect(
			await screen.findByText(/^The last test \(.*\) failed$/),
		).toBeTruthy();
		// the error is on the top note and in the table row's title
		expect(
			screen.getAllByText("Cloudflare refused the request (429)").length,
		).toBeGreaterThan(0);
		expect(
			within(screen.getByRole("region", { name: "Download" })).getByText(
				"143 Mbps",
			),
		).toBeTruthy();
	});

	it("no note when the newest run is the one on top", async () => {
		renderSpeed(<SpeedTab />);
		await screen.findByText("143 Mbps");
		expect(screen.queryByText(/^The last test/)).toBeNull();
	});

	it("Run now stays off while a run goes and another run is picked", async () => {
		api.speedtest.state.query.mockResolvedValue(state({ running: live() }));
		api.speedtest.get.query.mockResolvedValue(run({ id: "r1" }));
		api.speedtest.history.query.mockResolvedValue(
			history([summary({ id: "r1", startedAt: 1_800_000_000_000 })]),
		);
		renderSpeed(<SpeedTab />);
		const rows = (await screen.findAllByRole("row")).slice(1);
		await userEvent.click(within(rows[0] as HTMLElement).getByRole("button"));
		expect(await screen.findByText("Selected run")).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Run now" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("a run that started and ended between two polls refreshes the latest run and the history", async () => {
		const { client } = renderSpeed(<SpeedTab />);
		await screen.findByText("143 Mbps");
		const latestCalls = api.speedtest.latest.query.mock.calls.length;
		const historyCalls = api.speedtest.history.query.mock.calls.length;
		// the next poll finds a later last run, and no run going
		api.speedtest.state.query.mockResolvedValue(
			state({ lastRunAt: 1_800_000_900_000 }),
		);
		await client.invalidateQueries({ queryKey: ["speedtest", "state"] });
		await waitFor(() =>
			expect(api.speedtest.latest.query.mock.calls.length).toBeGreaterThan(
				latestCalls,
			),
		);
		expect(api.speedtest.history.query.mock.calls.length).toBeGreaterThan(
			historyCalls,
		);
	});

	it("a refused manual start shows the server's line", async () => {
		api.speedtest.run.mutate.mockRejectedValue(
			trpcError("Wait a minute before the next test", "UNAVAILABLE"),
		);
		renderSpeed(<SpeedTab />);
		await userEvent.click(
			await screen.findByRole("button", { name: "Run now" }),
		);
		expect(
			await screen.findByText("Wait a minute before the next test"),
		).toBeTruthy();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderSpeed(<SpeedTab />);
		await screen.findByText("143 Mbps");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("LatestRun on its own", () => {
	it("a failed run shows its error and dashes, and a null loss shows its reason", () => {
		renderSpeed(
			<LatestRun
				run={run({
					status: "failed",
					error: "No internet connection",
					downBps: null,
					upBps: null,
					latencyMs: null,
					loss: null,
					lossReason: "This host cannot send pings",
					points: null,
				})}
				live={null}
				onRunNow={() => {}}
			/>,
		);
		expect(screen.getByText("The test failed")).toBeTruthy();
		expect(screen.getByText("No internet connection")).toBeTruthy();
		expect(screen.getByText("This host cannot send pings")).toBeTruthy();
		const loss = screen.getByRole("region", { name: "Packet loss (ICMP)" });
		expect(within(loss).getByText("—")).toBeTruthy();
	});

	it("a skipped run is told apart from a failed one", () => {
		renderSpeed(
			<LatestRun
				run={run({
					status: "skipped",
					error: "No internet connection",
					points: null,
				})}
				live={null}
				onRunNow={() => {}}
			/>,
		);
		expect(screen.getByText("The test was skipped")).toBeTruthy();
	});
});

describe("quality scores and location", () => {
	it("three rows with stars named for assistive technology", async () => {
		renderSpeed(<SpeedTab />);
		expect(await screen.findByLabelText("Streaming: 4 of 5")).toBeTruthy();
		expect(screen.getByLabelText("Gaming: 3 of 5")).toBeTruthy();
		expect(screen.getByLabelText("Video calls: 5 of 5")).toBeTruthy();
	});

	it("a run without scores shows dashes", async () => {
		api.speedtest.latest.query.mockResolvedValue(run({ scores: null }));
		renderSpeed(<SpeedTab />);
		expect(await screen.findByLabelText("Streaming: not scored")).toBeTruthy();
		expect(screen.queryByLabelText("Streaming: 4 of 5")).toBeNull();
	});

	it("draws the two points with the distance and lists what Cloudflare reported", async () => {
		renderSpeed(<SpeedTab />);
		expect(
			await screen.findByRole("img", {
				name: "Your line and the server are 151 km apart",
			}),
		).toBeTruthy();
		expect(screen.getByText("Connected via IPv4")).toBeTruthy();
		expect(screen.getByText("Server: Frankfurt (FRA)")).toBeTruthy();
		expect(screen.getByText("Network: AS64500")).toBeTruthy();
		expect(screen.getByText("Public IP: 192.0.2.10")).toBeTruthy();
	});

	it("without the edge's coordinates only the lines are shown", () => {
		renderSpeed(
			<LocationCard
				run={run({ coloLat: null, coloLon: null, coloCity: null })}
			/>,
		);
		expect(screen.queryByRole("img")).toBeNull();
		expect(screen.getByText("Server: FRA")).toBeTruthy();
	});
});
