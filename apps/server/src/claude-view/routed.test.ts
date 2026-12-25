import { describe, expect, it, vi } from "vitest";
import type { EventHub } from "./events.js";
import { routeClaudeDriver, routeClaudeEvents } from "./routed.js";
import type { ClaudeServers } from "./servers.js";

const SERVER = "srv-0a1b2c3d";

describe("the chat view's way to a saved server", () => {
	const driver = () => ({
		runScript: vi.fn(async () => ({ code: 0, stdout: "driver", stderr: "" })),
		readClaudeTranscript: vi.fn(async () => null),
	});

	it("hands a saved server's scripts and reads to ClaudeServers, everything else to the driver", async () => {
		const host = driver();
		const servers = {
			runScript: vi.fn(async () => ({
				code: 0,
				stdout: "server",
				stderr: "",
			})),
			readTranscript: vi.fn(async () => null),
		};
		const routed = routeClaudeDriver(
			host,
			() => servers as unknown as ClaudeServers,
		);
		for (const target of [undefined, "vm1"])
			await expect(
				routed.runScript?.({ target, script: "true" }),
			).resolves.toMatchObject({ stdout: "driver" });
		await expect(
			routed.runScript?.({ target: SERVER, script: "true" }),
		).resolves.toMatchObject({ stdout: "server" });
		await routed.readClaudeTranscript?.({
			target: SERVER,
			path: "/p",
			from: 0,
			maxBytes: 1,
		});
		expect(servers.readTranscript).toHaveBeenCalledOnce();
		expect(host.readClaudeTranscript).not.toHaveBeenCalled();
		expect(host.runScript).toHaveBeenCalledTimes(2);
	});

	it("never falls back to the driver for a saved server", async () => {
		const host = driver();
		const routed = routeClaudeDriver(host, () => undefined);
		await expect(
			routed.runScript?.({ target: SERVER, script: "true" }),
		).rejects.toThrow("Not available on saved servers");
		expect(host.runScript).not.toHaveBeenCalled();
	});

	const hub = (trusted: boolean | null) => ({
		acquire: vi.fn(() => () => {}),
		subscribe: vi.fn(() => () => {}),
		hookState: vi.fn(() => ({ state: "busy" })),
		pluginTrusted: vi.fn(() => trusted),
	});

	it("takes no link of the machines' hub for a saved server and listens on the servers' one", () => {
		const machines = hub(true);
		const servers = hub(true);
		const events = routeClaudeEvents(
			machines as unknown as EventHub,
			() => servers as unknown as EventHub,
		);
		events.acquire(SERVER)();
		events.subscribe(SERVER, () => {});
		events.hookState(SERVER, "s");
		expect(machines.acquire).not.toHaveBeenCalled();
		expect(servers.acquire).not.toHaveBeenCalled();
		expect(servers.subscribe).toHaveBeenCalledOnce();
		expect(machines.subscribe).not.toHaveBeenCalled();
		expect(servers.hookState).toHaveBeenCalledOnce();
		events.acquire("vm1");
		expect(machines.acquire).toHaveBeenCalledWith("vm1", undefined);
	});

	it("believes nothing a server says while its plugin is not neod's", () => {
		const events = routeClaudeEvents(
			hub(true) as unknown as EventHub,
			() => hub(false) as unknown as EventHub,
		);
		expect(events.hookState(SERVER, "s")).toBeUndefined();
	});
});
