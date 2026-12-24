import type { Machine } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { AutoUpdateStore } from "./store.js";
import { NEEDS_SUDO_CHECK } from "./vm-sudo.js";
import { createAutoUpdate } from "./wiring.js";

const opened: Array<{ $client: { close(): void } }> = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.$client.close();
});

const ID = "11111111-1111-4111-8111-111111111111";

const machine = (over: Partial<Machine>): Machine =>
	({
		id: ID,
		name: "dev-debian-01",
		os: { family: "linux", label: "Debian" },
		state: "running",
		ip: "192.168.1.50",
		...over,
	}) as Machine;

function setup() {
	const db = openDb(":memory:");
	opened.push(db);
	runMigrations(db);
	const state = {
		machines: [machine({})],
		enrolled: new Set([ID]),
		/** The machine service read libvirt at least once. */
		loaded: true,
	};
	const service = createAutoUpdate({
		db,
		clock: () => Date.UTC(2026, 10, 23, 12, 0),
		jobs: { register: () => {}, list: () => [] } as never,
		updates: { apt: { waiting: () => null } } as never,
		maintenance: {
			vmCollector: {
				// what the real collector says: enrolment and OS family only decide, the state does not
				enrolled: (m: Machine) =>
					m.os.family !== "windows" && state.enrolled.has(m.id),
				// not covered while the VM is off or has no address: this must not matter
				coverage: (m: Machine) => ({
					covered: m.state === "running" && !!m.ip && state.enrolled.has(m.id),
				}),
				view: () => ({ updates: [] }),
			},
		} as never,
		machines: {
			list: () => state.machines,
			get loaded() {
				return state.loaded;
			},
		},
		helper: { call: async () => ({}) } as never,
		onError: () => {},
	});
	const vmItems = async () =>
		(await service.items()).items.filter((i) => i.kind === "vm");
	return { service, state, vmItems };
}

describe("the VM items of auto-update (I-A3)", () => {
	test("a VM that is stopped, has no address, or is paused keeps its item (and so its settings and runs)", async () => {
		const t = setup();
		const [first] = await t.vmItems();
		expect(first).toMatchObject({ kind: "vm", name: "dev-debian-01" });
		for (const over of [
			{ state: "stopped" as const },
			{ ip: null },
			{ state: "paused" as const },
		]) {
			t.state.machines = [machine(over)];
			const items = await t.vmItems();
			expect(
				items.map((i) => i.id),
				JSON.stringify(over),
			).toEqual([first?.id]);
		}
	});

	test("a VM that cannot be looked into now shows no count (unknown), not `0 updates`", async () => {
		const t = setup();
		expect((await t.vmItems())[0]?.waiting).toBe(0);
		t.state.machines = [machine({ state: "stopped" })];
		expect((await t.vmItems())[0]?.waiting).toBeNull();
	});

	test("the item goes when the VM itself is gone, is not enrolled any more, or is a Windows guest", async () => {
		const t = setup();
		expect(await t.vmItems()).toHaveLength(1);
		t.state.enrolled.clear();
		expect(await t.vmItems()).toHaveLength(0);
		t.state.enrolled.add(ID);
		expect(await t.vmItems()).toHaveLength(1);
		t.state.machines = [];
		expect(await t.vmItems()).toHaveLength(0);
	});

	test("libvirt not read yet (the machine list is empty because it is unknown): no VM item goes, whatever asks, and the settings stay (M-5)", async () => {
		const t = setup();
		const [first] = await t.vmItems();
		expect(first).toBeTruthy();
		t.state.machines = [];
		t.state.loaded = false;
		expect((await t.vmItems()).map((i) => i.id)).toEqual([first?.id]);
		// the other kinds are still listed while the VMs are unknown
		expect((await t.service.items()).items.some((i) => i.kind === "host")).toBe(
			true,
		);
		// libvirt answers and the VM is positively gone: now it goes
		t.state.loaded = true;
		expect(await t.vmItems()).toHaveLength(0);
	});
});

describe("the sudo card of a VM item", () => {
	function withVm(
		over: { user?: string | null; exitCode?: number; safety?: boolean } = {},
	) {
		const db = openDb(":memory:");
		opened.push(db);
		runMigrations(db);
		const calls: string[][] = [];
		const service = createAutoUpdate({
			db,
			clock: () => Date.UTC(2026, 10, 23, 12, 0),
			jobs: { register: () => {}, list: () => [] } as never,
			updates: { apt: { waiting: () => null } } as never,
			maintenance: {
				vmCollector: {
					enrolled: () => true,
					coverage: () => ({ covered: true }),
					view: () => ({ updates: [] }),
				},
			} as never,
			machines: {
				list: () => [machine({})],
				power: async () => {},
			},
			helper: { call: async () => ({}) } as never,
			vm: {
				user: (id) =>
					id === ID ? (over.user === undefined ? "neo" : over.user) : null,
				exec: async (name, argv) => {
					calls.push([name, ...argv]);
					return { code: over.exitCode ?? 0, stdout: "", stderr: "" };
				},
				...(over.safety
					? {
							safety: {
								driver: {
									safetySupport: async () => ({ ok: true as const }),
									safetySnapshot: async (_n: string, id: string) => ({
										id,
										overlays: [],
										savedXml: "",
									}),
									revertSafetySnapshot: async () => {},
									releaseSafetySnapshot: async () => {},
									dumpXml: async () => "",
								},
								dataKey: null,
							},
						}
					: {}),
			},
			onError: () => {},
		});
		return { service, calls };
	}

	test("gives the enrolled account and the snippet for it, and checks the four lines over ssh in that machine", async () => {
		const t = withVm();
		const [item] = (await t.service.items()).items.filter(
			(i) => i.kind === "vm",
		);
		const info = await t.service.vmSudo(item?.id as string);
		expect(info.user).toBe("neo");
		expect(info.snippet).toContain("neo ALL=(root) NOPASSWD:");
		const result = await t.service.checkVmSudo(item?.id as string, "user");
		expect(result.ok).toBe(true);
		// the four lines, then one question about wider rights (the stand-in allows everything: broad)
		expect(t.calls).toHaveLength(5);
		expect(t.calls[4]?.slice(1).join(" ")).toBe("sudo -n -l true");
		expect(result.broad).toBe(true);
		expect(t.calls.every((c) => c[0] === "dev-debian-01")).toBe(true);
		expect(t.calls.every((c) => c.slice(1, 4).join(" ") === "sudo -n -l")).toBe(
			true,
		);
	});

	test("without the libvirt side of the safety snapshot a VM can only be notify or off", async () => {
		const t = withVm();
		const [item] = (await t.service.items()).items.filter(
			(i) => i.kind === "vm",
		);
		expect(t.service.hasPipeline("vm")).toBe(false);
		expect(item?.autoBlocked).toBe("Not available yet");
	});

	test("with it the VM pipeline is registered, and auto needs a passed check first", async () => {
		const t = withVm({ safety: true });
		const [item] = (await t.service.items()).items.filter(
			(i) => i.kind === "vm",
		);
		expect(t.service.hasPipeline("vm")).toBe(true);
		const id = item?.id as string;
		await expect(
			t.service.setItem({ itemId: id, overrides: { mode: "auto" } }, "user"),
		).rejects.toMatchObject({ code: "INVALID", message: NEEDS_SUDO_CHECK });
		await t.service.checkVmSudo(id, "user");
		const set = await t.service.setItem(
			{ itemId: id, overrides: { mode: "auto" } },
			"user",
		);
		expect(set.effective.mode).toBe("auto");
	});

	test("a machine that has no enrolment has no account", async () => {
		const t = withVm({ user: null });
		const [item] = (await t.service.items()).items.filter(
			(i) => i.kind === "vm",
		);
		await expect(t.service.vmSudo(item?.id as string)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("a refusal from sudo gives a check that is not ok", async () => {
		const t = withVm({ exitCode: 1 });
		const [item] = (await t.service.items()).items.filter(
			(i) => i.kind === "vm",
		);
		const result = await t.service.checkVmSudo(item?.id as string, "user");
		expect(result.ok).toBe(false);
		expect(result.missing).toHaveLength(4);
	});
});

describe("the host item while the kernel holds reboots", () => {
	test("neither Home nor the history asks for the reboot an earlier run waited for", () => {
		const db = openDb(":memory:");
		opened.push(db);
		runMigrations(db);
		let hold: object | null = null;
		let asked = 0;
		const clock = () => Date.UTC(2026, 10, 23, 12, 0);
		const service = createAutoUpdate({
			db,
			clock,
			jobs: { register: () => {}, list: () => [] } as never,
			updates: {
				apt: {
					waiting: () => null,
					kernelHold: () => {
						asked += 1;
						return hold;
					},
				},
			} as never,
			helper: { call: async () => ({}) } as never,
			onError: () => {},
		});
		const store = new AutoUpdateStore(db, clock);
		const item = store.upsertItem("host", "host", "Host");
		const runId = "22222222-2222-4222-8222-222222222222";
		store.startRun(item.id, runId, null);
		store.finishRun(runId, {
			outcome: "updated",
			summary: "1 update installed, a reboot is waiting",
			held: [{ what: "Reboot", reason: "reboot", detail: "Reboot needed." }],
			safety: null,
			level: null,
			rebootWaiting: true,
		});
		const shown = () => ({
			home: service.attention().map((a) => a.id),
			run: service.runs({ limit: 10 })[0],
		});
		expect(shown().home).toEqual([
			`autoupdate-run:${item.id}`,
			`autoupdate-reboot:${item.id}`,
		]);
		hold = { why: "not-used" };
		expect(shown().home).toEqual([]);
		expect(shown().run).toMatchObject({
			summary: "1 update installed",
			held: [],
			rebootWaiting: false,
		});
		expect(service.run(runId).rebootWaiting).toBe(false);
		// the stored run is as it was
		hold = null;
		expect(shown().run?.rebootWaiting).toBe(true);
		// `/boot` is read once for a list, not once for each run in it
		const second = "33333333-3333-4333-8333-333333333333";
		store.startRun(item.id, second, null);
		store.finishRun(second, {
			outcome: "updated",
			summary: "1 update installed",
			held: [],
			safety: null,
			level: null,
			rebootWaiting: false,
		});
		asked = 0;
		expect(service.runs({ limit: 10 })).toHaveLength(2);
		expect(asked).toBe(1);
	});
});

describe("the loose container items of auto-update", () => {
	test("a loose container that is stopped keeps its item (the mode and the history of the owner)", async () => {
		const db = openDb(":memory:");
		opened.push(db);
		runMigrations(db);
		const containers = [
			{ name: "plex", image: "plex:1", state: "running", stack: null },
			{ name: "old-tool", image: "tool:1", state: "exited", stack: null },
			{ name: "web-1", image: "nginx:1", state: "exited", stack: "web" },
		];
		const service = createAutoUpdate({
			db,
			clock: () => Date.UTC(2026, 10, 23, 12, 0),
			jobs: { register: () => {}, list: () => [] } as never,
			updates: { apt: { waiting: () => null } } as never,
			docker: {
				// what the driver does: without `all` only the running containers
				driver: {
					containers: async (q: { all?: boolean }) =>
						q.all === false
							? containers.filter((c) => c.state === "running")
							: containers,
				},
				services: { updates: { status: () => null } },
			} as never,
			helper: { call: async () => ({}) } as never,
			onError: () => {},
		});
		const names = (await service.items()).items
			.filter((i) => i.kind === "container")
			.map((i) => i.name);
		expect(names.sort()).toEqual(["old-tool", "plex"]);
	});
});
