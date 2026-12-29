import type { HelperClient } from "@neo/host";
import {
	type BoxView,
	NeoError,
	type OpsFacts,
	OpsServiceList,
	type OpsUnitFact,
	opsServicesOf,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { HostFacts } from "./facts.js";
import { OpsServices, type ServicesDeps } from "./services.js";

const T0 = 1_798_522_320_000;
const TWO = "box-0f0f0f0f";

let db: Db;
beforeEach(() => {
	vi.useFakeTimers({ now: T0 });
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => {
	vi.useRealTimers();
});

const box = (id: string, over: Partial<BoxView> = {}) =>
	({
		id,
		name: id === "local" ? "neo-host" : "box-2",
		link: "online",
		since: 1,
		reason: null,
		...over,
	}) as BoxView;

function rig(over: Partial<ServicesDeps> = {}) {
	const state = {
		boxes: [box("local"), box(TWO)],
		units: {} as Record<string, Partial<OpsUnitFact>>,
		bootId: "11111111-1111-4111-8111-111111111111",
		reads: 0,
		silent: false,
		held: null as string | null,
		/** What the features say, by `<box>/<service>`; the others should run. */
		wanted: {} as Record<string, boolean | null>,
		libvirtAnswers: true,
		libvirtAsked: 0,
		/** What the helper does with the order. */
		order: async (): Promise<void> => {},
	};
	const calls: string[] = [];
	const audits: string[] = [];
	const factsOf = (id: string): OpsFacts => ({
		at: Date.now(),
		bootId: state.bootId,
		startedAt: T0 - 86_400_000,
		virtual: false,
		units: opsServicesOf(id === "local" ? "panel" : "worker")
			.flatMap((row) => [...row.units])
			.map((unit) => ({
				unit,
				load: "loaded",
				active: "active",
				sub: "running",
				result: "success",
				enabled: "enabled",
				restarts: 0,
				exitStatus: 0,
				activeSince: T0 - 3_600_000,
				changedAt: T0 - 3_600_000,
				memoryBytes: 10,
				...state.units[unit],
			})),
		runs: [],
		terminals: 0,
		rootEncrypted: false,
	});
	const facts = new HostFacts(async (id) => {
		state.reads += 1;
		if (state.silent) throw new NeoError("UNAVAILABLE", "no answer");
		return factsOf(id);
	});
	const services = new OpsServices({
		db,
		clock: () => Date.now(),
		boxes: () => state.boxes,
		facts,
		helper: (id) =>
			({
				call: async (op: string, args: { service?: string }) => {
					if (op === "helper.ping") return {};
					calls.push(`${id}:${op} ${args.service}`);
					await state.order();
					return { ok: true, at: Date.now() };
				},
			}) as unknown as HelperClient,
		hidden: new Set(["memory"]),
		wanted: ({ id }, service) => {
			const said = state.wanted[`${id}/${service}`];
			return said === undefined ? true : said;
		},
		libvirtAnswers: async () => {
			state.libvirtAsked += 1;
			return state.libvirtAnswers;
		},
		restartNeod: async () => void calls.push("neod"),
		restartTunnel: async () => void calls.push("tunnel"),
		held: () => state.held,
		audit: (action, target) => void audits.push(`${action} ${target}`),
		onError: () => {},
		...over,
	});
	const stateOf = async (id: string, on = "local") =>
		(await services.list(on)).services.find((s) => s.id === id);
	return { state, calls, audits, services, stateOf };
}

describe("the list", () => {
	test("every row of each computer, without the ones whose feature is off", async () => {
		const r = rig();
		const own = OpsServiceList.parse(await r.services.list("local"));
		expect(own.away).toBeNull();
		expect(own.services.every((s) => s.state === "healthy")).toBe(true);
		expect(own.services.map((s) => s.id)).not.toContain("memory");
		expect(own.services.map((s) => s.id)).not.toContain("link");
		const other = OpsServiceList.parse(await r.services.list(TWO));
		expect(other.services.map((s) => s.id)).toEqual([
			"helper",
			"tailscaled",
			"link",
			"docker",
			"libvirt",
			"docker-firewall",
		]);
		expect(other.services.filter((s) => s.restart).map((s) => s.id)).toEqual([
			"helper",
			"tailscaled",
		]);
	});

	test("a unit that is not installed has no row; read-only rows have no restart", async () => {
		const r = rig();
		r.state.units["libvirtd.socket"] = { load: "not-found" };
		r.state.units["libvirtd.service"] = { load: "not-found" };
		expect(await r.stateOf("libvirt")).toBeUndefined();
		expect((await r.stateOf("docker"))?.restart).toBeNull();
	});

	test("many pages that ask at once are one reading, and one that is seconds old is enough", async () => {
		const r = rig();
		await Promise.all([1, 2, 3].map(() => r.services.list("local")));
		await r.services.list("local");
		expect(r.state.reads).toBe(1);
		vi.advanceTimersByTime(5000);
		await r.services.list("local");
		expect(r.state.reads).toBe(2);
	});

	test("a computer that does not answer: nothing is known, nothing is down", async () => {
		const r = rig();
		await r.services.list(TWO);
		r.state.boxes[1] = box(TWO, { link: "offline", reason: "no answer" });
		const list = OpsServiceList.parse(await r.services.list(TWO));
		expect(list.away).toMatch(/^box-2 does not answer/);
		for (const row of list.services) {
			expect(row.state).toBe(row.id === "link" ? "down" : "unknown");
			if (row.restart) expect(row.restart.blocked).toMatch(/does not answer/);
		}
		await expect(r.services.restart(TWO, "helper")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		r.state.boxes[1] = box(TWO, { link: "mismatch" });
		expect((await r.services.list(TWO)).away).toMatch(/being updated/);
		r.state.boxes[1] = box(TWO, {
			link: "mismatch",
			update: { step: "failed", message: "The installer failed" },
		});
		expect((await r.services.list(TWO)).away).toMatch(/could not be updated/);
	});

	test("systemd that restarts it again and again: it has problems", async () => {
		const r = rig();
		await r.services.list("local");
		for (let i = 1; i <= 3; i++) {
			vi.advanceTimersByTime(60_000);
			r.state.units["neo-caddy.service"] = { restarts: i };
			await r.services.list("local");
		}
		expect((await r.stateOf("caddy"))?.state).toBe("degraded");
		vi.advanceTimersByTime(3_600_000);
		expect((await r.stateOf("caddy"))?.state).toBe("healthy");
	});
});

describe("a service at rest", () => {
	const rest = { active: "inactive", sub: "dead", activeSince: null };

	test("off when its feature is off, down when it should run, unknown when nobody can say", async () => {
		const r = rig();
		r.state.units["neo-dns-ts.service"] = rest;
		r.state.wanted["local/dns-ts"] = false;
		expect(await r.stateOf("dns-ts")).toMatchObject({
			state: "off",
			detail: null,
			restart: { blocked: expect.stringMatching(/switched off/) },
		});
		r.state.wanted["local/dns-ts"] = true;
		expect((await r.stateOf("dns-ts"))?.state).toBe("down");
		r.state.wanted["local/dns-ts"] = null;
		expect(await r.stateOf("dns-ts")).toMatchObject({
			state: "unknown",
			detail: expect.stringMatching(/cannot tell/),
			// starting it by hand is still possible
			restart: { blocked: null },
		});
	});

	test("libvirt that ended by itself waits in its socket; without one it is asked, and only silence is a fault", async () => {
		const r = rig();
		r.state.units["libvirtd.service"] = rest;
		expect((await r.stateOf("libvirt"))?.state).toBe("healthy");
		expect(r.state.libvirtAsked).toBe(0);
		r.state.units["libvirtd.socket"] = rest;
		vi.advanceTimersByTime(5000);
		expect((await r.stateOf("libvirt"))?.state).toBe("healthy");
		expect(r.state.libvirtAsked).toBe(1);
		r.state.libvirtAnswers = false;
		vi.advanceTimersByTime(5000);
		expect((await r.stateOf("libvirt"))?.state).toBe("down");
		expect((await r.stateOf("libvirt", TWO))?.state).toBe("down");
	});

	test("the button's service that found no button, and the firewall rules of a Docker that does not run, are no faults", async () => {
		const r = rig();
		r.state.units = {
			"neo-power.service": rest,
			"docker.socket": rest,
			"docker.service": rest,
			"neo-docker-firewall.service": rest,
		};
		expect((await r.stateOf("neo"))?.state).toBe("healthy");
		expect((await r.stateOf("docker"))?.state).toBe("down");
		expect((await r.stateOf("docker-firewall"))?.state).toBe("unknown");
		r.state.units = { "neo-docker-firewall.service": rest };
		vi.advanceTimersByTime(5000);
		expect((await r.stateOf("docker-firewall"))?.state).toBe("down");
		r.state.units = { "neo-power.service": { active: "failed" } };
		vi.advanceTimersByTime(5000);
		expect((await r.stateOf("neo"))?.state).toBe("down");
	});
});

describe("a restart", () => {
	test("is done when systemd says the unit has a new start", async () => {
		const r = rig();
		await r.services.list("local");
		const asked = await r.services.restart("local", "caddy");
		expect(asked.state).toBe("requested");
		expect(r.calls).toEqual(["local:service.restart caddy"]);
		await vi.advanceTimersByTimeAsync(2000);
		expect((await r.stateOf("caddy"))?.state).toBe("restarting");
		await expect(r.services.restart("local", "caddy")).rejects.toThrow(
			/restarting already/,
		);
		r.state.units["neo-caddy.service"] = { activeSince: T0 + 2000 };
		await vi.advanceTimersByTimeAsync(2000);
		expect(r.services.result(asked.id)).toMatchObject({
			state: "done",
			message: null,
		});
		expect((await r.stateOf("caddy"))?.last?.state).toBe("done");
		expect(r.audits).toEqual(["ops.service.restart.done caddy"]);
	});

	test("one that does not come back has failed, and says why", async () => {
		const r = rig();
		const asked = await r.services.restart(TWO, "tailscaled");
		r.state.units["tailscaled.service"] = {
			active: "failed",
			result: "exit-code",
			exitStatus: 1,
		};
		await vi.advanceTimersByTimeAsync(40_000);
		expect(r.services.result(asked.id).state).toBe("requested");
		await vi.advanceTimersByTimeAsync(25_000);
		expect(r.services.result(asked.id)).toMatchObject({
			state: "failed",
			message: "It did not start again. It ended with exit code 1.",
		});
	});

	test("refused by the helper: the refusal is the answer, and nothing is kept", async () => {
		const r = rig();
		r.state.order = async () => {
			throw new NeoError("CONFLICT", "Packages are being installed");
		};
		await expect(r.services.restart("local", "caddy")).rejects.toThrow(
			"Packages are being installed",
		);
		expect((await r.stateOf("caddy"))?.last).toBeNull();
	});

	test("neod through its gate, the tunnel as its own page does", async () => {
		const r = rig();
		await r.services.restart("local", "neo");
		await r.services.restart("local", "cloudflared");
		expect(r.calls).toEqual(["neod", "tunnel"]);
	});

	test("not what is read only, hidden, of another role, switched off, or on its way down", async () => {
		const r = rig();
		await expect(r.services.restart("local", "docker")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(r.services.restart("local", "memory")).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(r.services.restart(TWO, "caddy")).rejects.toMatchObject({
			code: "INVALID",
		});
		r.state.units["neo-dns-ts.service"] = {
			active: "inactive",
			enabled: "disabled",
		};
		await r.services.list("local");
		await expect(r.services.restart("local", "dns-ts")).rejects.toThrow(
			/switched off/,
		);
		r.state.held = "This server is about to restart.";
		await expect(r.services.restart("local", "caddy")).rejects.toThrow(
			/about to restart/,
		);
		expect(r.calls).toEqual([]);
	});

	test("a new neod finishes its own restart, and does not claim to have seen another", async () => {
		const r = rig();
		const own = await r.services.restart("local", "neo");
		const other = await r.services.restart("local", "caddy");
		r.services.stop();
		const next = rig();
		await next.services.start();
		expect(next.services.result(own.id).state).toBe("done");
		expect(next.services.result(other.id)).toMatchObject({
			state: "failed",
			message: expect.stringMatching(/nobody saw/),
		});
		next.services.stop();
	});
});

describe("what Home says", () => {
	const down = { active: "failed", result: "exit-code", exitStatus: 1 };

	test("a service that is down for half a minute, with its computer", async () => {
		const r = rig();
		r.state.units["neo-caddy.service"] = down;
		await r.services.tick();
		expect(r.services.attention()).toEqual([]);
		vi.advanceTimersByTime(31_000);
		await r.services.tick();
		expect(r.services.attention()).toEqual([
			expect.objectContaining({
				id: "service-down:caddy",
				level: "error",
				href: "/settings/power",
			}),
		]);
		r.state.units = { "tailscaled.service": down };
		await r.services.tick();
		vi.advanceTimersByTime(31_000);
		await r.services.tick();
		expect(r.services.attention().map((i) => [i.id, i.href])).toEqual([
			["service-down:tailscaled", "/settings/power"],
			[`service-down:${TWO}:tailscaled`, `/settings/power?box=${TWO}`],
		]);
	});

	test("nothing while the computer is on its way down or away, or the restart is the owner's", async () => {
		const r = rig();
		r.state.units["neo-caddy.service"] = down;
		await r.services.tick();
		vi.advanceTimersByTime(31_000);
		await r.services.tick();
		r.state.held = "going down";
		expect(r.services.attention()).toEqual([]);
		r.state.held = null;
		await r.services.restart("local", "caddy");
		expect(r.services.attention()).toEqual([]);
		r.services.stop();
	});

	test("neod that ended by itself, once and for a day", async () => {
		const first = rig();
		first.state.units["neo.service"] = { restarts: 1 };
		await first.services.start();
		expect(first.services.attention()).toMatchObject([
			{ id: `neo-restarted:${T0}` },
		]);
		first.services.stop();
		vi.advanceTimersByTime(23 * 3_600_000);
		// restarted by the owner: the count begins anew
		const next = rig();
		await next.services.start();
		expect(next.services.attention()).toHaveLength(1);
		vi.advanceTimersByTime(2 * 3_600_000);
		expect(next.services.attention()).toEqual([]);
		next.services.stop();
	});
});
