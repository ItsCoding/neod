import type { OutageRecord } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { ConnectivityTab } from "./ConnectivityTab";
import { status, stored, target } from "./fixtures";
import { makeApi, renderConnectivity } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const outage = (over: Partial<OutageRecord> = {}): OutageRecord => ({
	id: "o1",
	scope: "internet",
	scopeName: "Internet",
	startedAt: Date.now() - 3_600_000,
	endedAt: Date.now() - 3_000_000,
	durationMs: 600_000,
	targets: [
		{ id: "default-google", name: "Google 8.8.8.8" },
		{ id: "default-quad9", name: "Quad9 9.9.9.9" },
	],
	note: null,
	...over,
});

beforeEach(() => {
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["home", "activity"]);
	api.connectivity.status.query.mockResolvedValue(status());
	api.connectivity.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	api.connectivity.targets.list.query.mockResolvedValue(stored);
	api.connectivity.settings.get.query.mockResolvedValue({ quorum: 2 });
	api.connectivity.outages.query.mockResolvedValue([]);
	api.connectivity.history.query.mockResolvedValue({
		range: "24h",
		points: [
			{ t: Date.now() - 600_000, okRatio: 1, p50Ms: 9, p95Ms: 15, maxMs: 20 },
		],
	});
});

describe("Connectivity tab", () => {
	it("shows the internet verdict, its quorum and the three uptimes", async () => {
		renderConnectivity(<ConnectivityTab />);
		expect(await screen.findByText("Online")).toBeTruthy();
		expect(
			screen.getByText(/3 of 3 internet checks answer \(2 needed\)/),
		).toBeTruthy();
		const uptime = screen.getByRole("region", { name: "Internet status" });
		expect(within(uptime).getByText("100 %")).toBeTruthy();
		expect(within(uptime).getByText("99.93 %")).toBeTruthy();
		expect(within(uptime).getByText("99.80 %")).toBeTruthy();
	});

	it("lists the checks by group with their state, latency and what they reach; a switched-off one is not shown as broken", async () => {
		renderConnectivity(<ConnectivityTab />);
		await screen.findByText("Online");
		const internet = screen.getByRole("region", { name: "Internet" });
		expect(within(internet).getByText("Cloudflare 1.1.1.1")).toBeTruthy();
		expect(within(internet).getByText(/Ping · 1\.1\.1\.1/)).toBeTruthy();
		expect(within(internet).getByText("12 ms")).toBeTruthy();
		const services = screen.getByRole("region", { name: "Services" });
		expect(within(services).getByText("NAS")).toBeTruthy();
		expect(within(services).getByText("No NAS share is set up")).toBeTruthy();
		expect(
			within(services).getAllByText("Not set up here").length,
		).toBeGreaterThan(0);
	});

	it("says why a check is down and that a ping was answered by TCP", async () => {
		api.connectivity.status.query.mockResolvedValue(
			status({
				internet: {
					state: "down",
					since: Date.now() - 120_000,
					quorum: 2,
					up: 1,
					total: 3,
					uptime: { h24: 0.98, d7: 1, d30: 1 },
				},
				targets: [
					target({
						id: "default-cloudflare",
						name: "Cloudflare 1.1.1.1",
						via: "tcp",
					}),
					target({
						id: "default-google",
						name: "Google 8.8.8.8",
						state: "down",
						detail: "No answer to a ping",
						latencyMs: null,
						failures: 3,
					}),
				],
			}),
		);
		renderConnectivity(<ConnectivityTab />);
		expect(await screen.findByText("Offline")).toBeTruthy();
		expect(screen.getByText(/1 of 3 internet checks answer/)).toBeTruthy();
		expect(screen.getByText("No answer to a ping")).toBeTruthy();
		expect(screen.getByText(/Answered by a TCP connect/)).toBeTruthy();
		expect(screen.getAllByText("Down").length).toBeGreaterThan(0);
	});

	it("charts the first internet check, and a click on another asks for that one's history", async () => {
		const user = userEvent.setup();
		renderConnectivity(<ConnectivityTab />);
		await screen.findByText("Online");
		await waitFor(() =>
			expect(api.connectivity.history.query).toHaveBeenCalledWith({
				id: "default-cloudflare",
				range: "24h",
			}),
		);
		expect(await screen.findByText("Latency: Cloudflare 1.1.1.1")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: /Google 8\.8\.8\.8/ }));
		await waitFor(() =>
			expect(api.connectivity.history.query).toHaveBeenCalledWith({
				id: "default-google",
				range: "24h",
			}),
		);
		await user.click(screen.getByRole("button", { name: "7 days" }));
		await waitFor(() =>
			expect(api.connectivity.history.query).toHaveBeenCalledWith({
				id: "default-google",
				range: "7d",
			}),
		);
	});

	it("a range without answers is an explanation, not an empty chart", async () => {
		api.connectivity.history.query.mockResolvedValue({
			range: "24h",
			points: [],
		});
		renderConnectivity(<ConnectivityTab />);
		expect(await screen.findByText("No answers in this range")).toBeTruthy();
	});

	it("lists outages, the ongoing one marked, and says so when there are none", async () => {
		api.connectivity.outages.query.mockResolvedValue([
			outage({
				id: "now",
				endedAt: null,
				durationMs: 0,
				scope: "default-tunnel",
				scopeName: "Cloudflare tunnel",
				targets: [{ id: "default-tunnel", name: "Cloudflare tunnel" }],
			}),
			outage({ note: "The monitor was stopped" }),
		]);
		renderConnectivity(<ConnectivityTab />);
		expect(await screen.findAllByText("Ongoing")).toBeTruthy();
		expect(
			screen.getByText("Cloudflare tunnel", { selector: "td" }),
		).toBeTruthy();
		expect(screen.getByText("The monitor was stopped")).toBeTruthy();
		expect(screen.getByText("Google 8.8.8.8, Quad9 9.9.9.9")).toBeTruthy();
	});

	it("without an outage the log says nothing has been recorded", async () => {
		renderConnectivity(<ConnectivityTab />);
		expect(await screen.findByText("No outages recorded")).toBeTruthy();
	});

	it("with the feature off it explains how to switch it on instead of showing an error", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		renderConnectivity(<ConnectivityTab />);
		expect(
			await screen.findByText("Connectivity is switched off"),
		).toBeTruthy();
		expect(api.connectivity.status.query).not.toHaveBeenCalled();
	});

	it("an answer that fails is an error banner", async () => {
		api.connectivity.status.query.mockRejectedValue(new Error("down"));
		renderConnectivity(<ConnectivityTab />);
		expect(
			await screen.findByText("The connectivity monitor does not answer"),
		).toBeTruthy();
	});

	it("keeps the status current from the subscription", async () => {
		renderConnectivity(<ConnectivityTab />);
		await screen.findByText("Online");
		expect(api.connectivity.watch.subscribe).toHaveBeenCalledTimes(1);
		const handlers = api.connectivity.watch.subscribe.mock.calls[0]?.[1] as
			| { onData: (s: unknown) => void }
			| undefined;
		handlers?.onData(
			status({
				internet: {
					state: "down",
					since: null,
					quorum: 2,
					up: 0,
					total: 3,
					uptime: { h24: 0.5, d7: null, d30: null },
				},
			}),
		);
		expect(await screen.findByText("Offline")).toBeTruthy();
	});

	it("works at phone width: the checks and the outages are lists", async () => {
		mockViewport(false);
		api.connectivity.outages.query.mockResolvedValue([outage()]);
		renderConnectivity(<ConnectivityTab />);
		await screen.findByText("Online");
		expect(screen.getAllByText("Cloudflare 1.1.1.1").length).toBeGreaterThan(0);
		expect(await screen.findByText(/Internet: /)).toBeTruthy();
		expect(document.querySelector("table")).toBeNull();
	});

	it("has no accessibility violations", async () => {
		const { container } = renderConnectivity(<ConnectivityTab />);
		await screen.findByText("Online");
		await screen.findByText("No outages recorded");
		expect((await axe(container)).violations).toEqual([]);
	});
});
