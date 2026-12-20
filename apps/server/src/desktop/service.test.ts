import { describe, expect, test, vi } from "vitest";
import { DesktopServices } from "./service.js";

// The ticket of the VS Code route is refused unless the caller brings its check: a caller that forgets it gets no ticket.

const NAMES = { subdomain: "lab", baseDomain: "example.test" };
const route = (kind: string, id: string) => ({
	id: "abcdefghijkl",
	label: "code-neo",
	listener: "internal",
	owner: { kind, id },
	upstream: { kind: "unix", path: "/var/lib/neo-gateway/vscode/host.sock" },
	access: { kind: "any" },
	auth: "neo",
	createdAt: 1,
	updatedAt: 1,
});

function make(kind: string) {
	const issueTicket = vi.fn(() => ({
		ticket: "t",
		expiresAt: 30_000,
		host: "code-neo.lab.example.test",
	}));
	const services = new DesktopServices({
		gateway: {
			names: () => NAMES,
			routes: () => [route(kind, kind === "vscode" ? "host" : "notes")],
		} as never,
		grants: { issueTicket } as never,
		clock: () => 0,
		stackName: () => "Notes",
		machineName: () => undefined,
	});
	return { services, issueTicket };
}

describe("DesktopServices.open", () => {
	test("the VS Code route needs the caller's gate; without it nothing is issued", () => {
		const { services, issueTicket } = make("vscode");
		expect(() => services.open("s1", 1_000, "abcdefghijkl", "/")).toThrow(
			/own checks/,
		);
		expect(issueTicket).not.toHaveBeenCalled();
	});

	test("the gate gets the route it is about, can refuse, and caps the grant", () => {
		const { services, issueTicket } = make("vscode");
		const seen: string[] = [];
		services.open("s1", 1_000, "abcdefghijkl", "/", (r) => {
			seen.push(r.owner.kind);
			return 400;
		});
		expect(seen).toEqual(["vscode"]);
		expect(issueTicket).toHaveBeenCalledWith("s1", 400, "abcdefghijkl");
		issueTicket.mockClear();
		expect(() =>
			services.open("s1", 1_000, "abcdefghijkl", "/", () => {
				throw new Error("no");
			}),
		).toThrow("no");
		expect(issueTicket).not.toHaveBeenCalled();
		// never longer than the neo session
		services.open("s1", 100, "abcdefghijkl", "/", () => 400);
		expect(issueTicket).toHaveBeenLastCalledWith("s1", 100, "abcdefghijkl");
	});

	test("another app needs no gate and lasts as long as the session", () => {
		const { services, issueTicket } = make("stack");
		services.open("s1", 1_000, "abcdefghijkl", "/");
		expect(issueTicket).toHaveBeenCalledWith("s1", 1_000, "abcdefghijkl");
	});
});

describe("DesktopServices.list owner run state", () => {
	const stackRoute = (id: string, slot?: string) => ({
		...route("stack", "s1"),
		id,
		label: `app-${id}`,
		owner: { kind: "stack", id: "s1", ...(slot ? { slot } : {}) },
	});
	const machineRoute = {
		...route("machine", "m1"),
		id: "mmmmmmmmmmmm",
		label: "box",
		owner: { kind: "machine", uuid: "m1" },
	};

	function make(
		routes: unknown[],
		ownerRun?: () => Promise<
			| ((
					id: string,
					slot: string,
			  ) => {
					state: "running" | "partial" | "stopped";
					service: string | null;
			  } | null)
			| null
		>,
	) {
		return new DesktopServices({
			gateway: { names: () => NAMES, routes: () => routes } as never,
			grants: {} as never,
			clock: () => 0,
			stackName: () => "gluetun",
			machineName: () => "Box",
			ownerRun,
		});
	}

	test("a stack's routes carry its state; a machine route and an unknown state carry none", async () => {
		const services = make(
			[
				stackRoute("aaaaaaaaaaaa", "web"),
				stackRoute("bbbbbbbbbbbb", "api"),
				machineRoute,
			],
			async () => (_id, slot) =>
				slot === "web"
					? { state: "stopped", service: "web" }
					: { state: "partial", service: "api" },
		);
		const list = await services.list();
		expect(list.map((a) => [a.label, a.ownerState, a.ownerService])).toEqual([
			["app-aaaaaaaaaaaa", "stopped", null],
			["app-bbbbbbbbbbbb", "partial", "api"],
			["box", undefined, undefined],
		]);
	});

	test("running, and no state at all when Docker could not be read", async () => {
		const route1 = stackRoute("aaaaaaaaaaaa");
		const running = make([route1], async () => () => ({
			state: "running",
			service: null,
		}));
		expect((await running.list())[0]?.ownerState).toBe("running");
		const unknown = make([route1], async () => null);
		expect((await unknown.list())[0]?.ownerState).toBeUndefined();
		const without = make([route1]);
		expect((await without.list())[0]?.ownerState).toBeUndefined();
	});
});

describe("DesktopServices.list does not wait for Docker", () => {
	const stack = {
		...route("stack", "s1"),
		id: "aaaaaaaaaaaa",
		label: "app",
		owner: { kind: "stack", id: "s1", slot: "web" },
	};
	const known = () => ({ state: "stopped" as const, service: "web" });

	function make(
		read: () => Promise<
			((id: string, slot: string) => ReturnType<typeof known>) | null
		>,
		over: { clock?: () => number; ttl?: number; timeout?: number } = {},
	) {
		const errors: unknown[] = [];
		const services = new DesktopServices({
			gateway: { names: () => NAMES, routes: () => [stack] } as never,
			grants: {} as never,
			clock: over.clock ?? (() => 0),
			stackName: () => "gluetun",
			machineName: () => undefined,
			ownerRun: read,
			ownerRunTimeoutMs: over.timeout ?? 30,
			ownerRunTtlMs: over.ttl ?? 0,
			onError: (e) => errors.push(e),
		});
		return { services, errors };
	}

	test("a Docker read that hangs gives the list without run state after the bound", async () => {
		const { services } = make(() => new Promise(() => {}));
		const started = Date.now();
		const list = await services.list();
		expect(Date.now() - started).toBeLessThan(2_000);
		expect(list).toHaveLength(1);
		expect(list[0]?.ownerState).toBeUndefined();
	});

	test("a read that fails is unknown and reported", async () => {
		const { services, errors } = make(async () => {
			throw new Error("docker is down");
		});
		expect((await services.list())[0]?.ownerState).toBeUndefined();
		expect(errors).toHaveLength(1);
	});

	test("callers that ask while a read runs share it", async () => {
		let reads = 0;
		let release: (v: () => ReturnType<typeof known>) => void = () => {};
		const { services } = make(
			() => {
				reads++;
				return new Promise((resolve) => {
					release = (found) => resolve(found);
				});
			},
			{ timeout: 5_000 },
		);
		const both = Promise.all([services.list(), services.list()]);
		await new Promise((r) => setTimeout(r, 10));
		release(known);
		const [a, b] = await both;
		expect(reads).toBe(1);
		expect(a[0]?.ownerState).toBe("stopped");
		expect(b[0]?.ownerState).toBe("stopped");
	});

	test("an answer is reused for the ttl, then read again", async () => {
		let now = 1_000;
		let reads = 0;
		const { services } = make(
			async () => {
				reads++;
				return known;
			},
			{ clock: () => now, ttl: 3_000 },
		);
		await services.list();
		now += 2_000;
		await services.list();
		expect(reads).toBe(1);
		now += 1_500;
		await services.list();
		expect(reads).toBe(2);
	});

	test("a slow read that finishes after the bound serves the next list", async () => {
		let release: (v: () => ReturnType<typeof known>) => void = () => {};
		const { services } = make(
			() => new Promise((resolve) => (release = (found) => resolve(found))),
			{ ttl: 60_000 },
		);
		expect((await services.list())[0]?.ownerState).toBeUndefined();
		release(known);
		await new Promise((r) => setTimeout(r, 10));
		expect((await services.list())[0]?.ownerState).toBe("stopped");
	});
});
