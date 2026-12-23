import type { IPty } from "@lydell/node-pty";
import type { TerminalTarget } from "@neo/shared";
import { describe, expect, test, vi } from "vitest";
import {
	CONTAINER_SHELL_SCRIPT,
	containerShellArgs,
	withContainerShells,
} from "./container-shell.js";
import type { ContainerRecord, TerminalDriver } from "./ports.js";

const WEB = "0123456789ab";
const DB = "ba9876543210";
const GONE = "aaaaaaaaaaaa";
const ID = "abcde12345";

const record = (
	id: string,
	name: string,
	over: Partial<ContainerRecord> = {},
): ContainerRecord =>
	({
		id,
		name,
		stack: null,
		project: null,
		service: null,
		image: "x",
		state: "running",
		...over,
	}) as ContainerRecord;

function fakePty() {
	const dataCbs: Array<(d: string | Buffer) => void> = [];
	const exitCbs: Array<(e: { exitCode: number }) => void> = [];
	const log: string[] = [];
	const pty = {
		onData: (cb: (d: string | Buffer) => void) => void dataCbs.push(cb),
		onExit: (cb: (e: { exitCode: number }) => void) => void exitCbs.push(cb),
		write: (d: string | Buffer) => void log.push(`write ${d.toString()}`),
		resize: (c: number, r: number) => void log.push(`resize ${c}x${r}`),
		pause: () => void log.push("pause"),
		resume: () => void log.push("resume"),
		kill: () => void log.push("kill"),
	};
	return {
		pty: pty as unknown as IPty,
		log,
		emit: (text: string) => {
			for (const cb of dataCbs) cb(Buffer.from(text));
		},
		exit: (exitCode: number) => {
			for (const cb of exitCbs) cb({ exitCode });
		},
	};
}

function rig(containers: ContainerRecord[], machines: TerminalTarget[] = []) {
	const ptys: ReturnType<typeof fakePty>[] = [];
	const spawned: string[] = [];
	const inner = {
		ensure: vi.fn(async () => {}),
		list: vi.fn(async () => []),
		adopt: vi.fn(async () => {}),
		attach: vi.fn(async () => {
			throw new Error("inner attach");
		}),
		kill: vi.fn(async () => {}),
		has: vi.fn(async () => "running" as const),
		capture: vi.fn(async () => "inner capture"),
		targets: vi.fn(
			async (): Promise<TerminalTarget[]> => [
				{ id: "host", label: "This host", kind: "host" },
				...machines,
			],
		),
	} satisfies TerminalDriver;
	const driver = withContainerShells({
		inner,
		docker: { containers: async () => containers },
		spawnShell: (id) => {
			spawned.push(id);
			const fake = fakePty();
			ptys.push(fake);
			return fake.pty;
		},
		now: () => 1000,
	});
	return { driver, inner, ptys, spawned };
}

describe("the shell command", () => {
	test("is docker exec -it with bash when there is one, else sh", () => {
		expect(containerShellArgs(WEB)).toEqual([
			"exec",
			"-it",
			WEB,
			"sh",
			"-c",
			"command -v bash >/dev/null && exec bash || exec sh",
		]);
		expect(CONTAINER_SHELL_SCRIPT).toBe(
			"command -v bash >/dev/null && exec bash || exec sh",
		);
	});

	test("takes a container id only, never a name or a flag", () => {
		for (const bad of ["web", "--privileged", "-it", "0123456789a", ""])
			expect(() => containerShellArgs(bad)).toThrow();
	});
});

describe("container targets", () => {
	test("are the running containers only, after the host and the machines, with their stack", async () => {
		const t = rig(
			[
				record(WEB, "web", { stack: "site" as ContainerRecord["stack"] }),
				record(DB, "db", { state: "exited" }),
				record(GONE, "paused-one", { state: "paused" }),
			],
			[{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" }],
		);
		expect(await t.driver.targets?.()).toEqual([
			{ id: "host", label: "This host", kind: "host" },
			{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" },
			{ id: WEB, label: "web", kind: "container", stack: "site" },
		]);
	});

	test("a driver without targets still lists the host", async () => {
		const { targets: _unused, ...bare } = rig([]).inner;
		const driver = withContainerShells({
			inner: bare,
			docker: { containers: async () => [record(WEB, "web")] },
			spawnShell: () => fakePty().pty,
		});
		expect(await driver.targets?.()).toEqual([
			{ id: "host", label: "This host", kind: "host" },
			{ id: WEB, label: "web", kind: "container" },
		]);
	});
});

describe("a container session", () => {
	test("starts the shell of that container, with no tmux and nothing from the inner driver", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		expect(t.spawned).toEqual([WEB]);
		expect(t.inner.ensure).not.toHaveBeenCalled();
		expect(await t.driver.list(WEB)).toEqual([
			{
				id: ID,
				name: `neo-${ID}`,
				createdAt: 1000,
				attachedClients: 0,
				paneCommand: "sh",
				cwd: "",
			},
		]);
		expect(t.inner.list).not.toHaveBeenCalled();
	});

	test("is refused for a container that is not running, is gone, or when a command or folder is asked", async () => {
		const t = rig([record(DB, "db", { state: "exited" })]);
		await expect(t.driver.ensure({ id: ID, target: DB })).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		await expect(
			t.driver.ensure({ id: ID, target: GONE }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		const up = rig([record(WEB, "web")]);
		await expect(
			up.driver.ensure({ id: ID, target: WEB, command: "ls" }),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			up.driver.ensure({ id: ID, target: WEB, cwd: "/srv" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(up.spawned).toEqual([]);
	});

	test("the host and a machine go to the inner driver", async () => {
		const t = rig(
			[record(WEB, "web")],
			[{ id: "dev-box", label: "dev-box", kind: "vm", state: "available" }],
		);
		await t.driver.ensure({ id: ID, target: "host" });
		await t.driver.ensure({ id: ID, target: "dev-box" });
		await t.driver.list();
		await t.driver.list("dev-box");
		expect(t.inner.ensure).toHaveBeenCalledTimes(2);
		expect(t.inner.list).toHaveBeenCalledTimes(2);
		expect(t.spawned).toEqual([]);
	});

	test("a machine named like a container id is still a machine", async () => {
		const t = rig(
			[record(WEB, "web")],
			[{ id: WEB, label: WEB, kind: "vm", state: "available" }],
		);
		await t.driver.ensure({ id: ID, target: WEB });
		expect(t.inner.ensure).toHaveBeenCalledTimes(1);
		expect(t.spawned).toEqual([]);
	});

	test("ends when the process exits: it is no longer listed and an attachment is told the code", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		const attachment = await t.driver.attach(ID, {
			target: WEB,
			mode: "control",
			cols: 100,
			rows: 30,
		});
		const exits: Array<number | null> = [];
		attachment.onExit((code) => exits.push(code));
		t.ptys[0]?.exit(3);
		expect(exits).toEqual([3]);
		expect(await t.driver.list(WEB)).toEqual([]);
		await expect(
			t.driver.attach(ID, {
				target: WEB,
				mode: "control",
				cols: 80,
				rows: 24,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a session of a container that was stopped meanwhile (a restart of neod) lists as nothing", async () => {
		const t = rig([]);
		expect(await t.driver.list(GONE)).toEqual([]);
		expect(t.inner.list).not.toHaveBeenCalled();
	});

	test("control writes and resizes, a mirror cannot, detaching leaves the shell running", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		const pty = t.ptys[0];
		const control = await t.driver.attach(ID, {
			target: WEB,
			mode: "control",
			cols: 120,
			rows: 40,
		});
		const mirror = await t.driver.attach(ID, {
			target: WEB,
			mode: "mirror",
			cols: 80,
			rows: 24,
		});
		expect((await t.driver.list(WEB))[0]?.attachedClients).toBe(2);
		control.write("ls\n");
		mirror.write("rm -rf /\n");
		mirror.resize(10, 10);
		control.resize(90, 30);
		expect(pty?.log).toEqual(["resize 120x40", "write ls\n", "resize 90x30"]);
		const seen: string[] = [];
		mirror.onData((chunk) => seen.push(Buffer.from(chunk).toString()));
		pty?.emit("hello");
		expect(seen).toEqual(["hello"]);
		control.close();
		mirror.close();
		expect((await t.driver.list(WEB))[0]?.attachedClients).toBe(0);
		expect(pty?.log).not.toContain("kill");
	});

	test("a new attachment is replayed what the shell printed, without clipboard copies", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		t.ptys[0]?.emit("one \x1b]52;c;aGk=\x07two");
		const late = await t.driver.attach(ID, {
			target: WEB,
			mode: "mirror",
			cols: 80,
			rows: 24,
		});
		const seen: string[] = [];
		late.onData((chunk) => seen.push(Buffer.from(chunk).toString()));
		await Promise.resolve();
		expect(seen.join("")).toBe("one two");
		expect(await t.driver.capture(ID, 5, WEB)).toBe(
			"one \x1b]52;c;aGk=\x07two",
		);
	});

	test("kill ends the process and the session", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		await t.driver.kill(ID, WEB);
		expect(t.ptys[0]?.log).toContain("kill");
		expect(await t.driver.list(WEB)).toEqual([]);
		expect(t.inner.kill).not.toHaveBeenCalled();
	});

	test("is asked about in neod itself, never in the inner driver", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		expect(await t.driver.has(ID, WEB)).toBe("running");
		t.ptys[0]?.exit(0);
		expect(await t.driver.has(ID, WEB)).toBe("no-session");
		expect(t.inner.has).not.toHaveBeenCalled();
		expect(await t.driver.has(ID)).toBe("running");
		expect(t.inner.has).toHaveBeenCalledWith(ID, undefined);
	});

	test("a file cannot be pasted into it", async () => {
		const t = rig([record(WEB, "web")]);
		await expect(
			t.driver.storePaste?.({
				target: WEB,
				name: "a.txt",
				size: 1,
				stream: undefined as never,
				signal: undefined as never,
			} as never),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("drain ends every shell", async () => {
		const t = rig([record(WEB, "web")]);
		await t.driver.ensure({ id: ID, target: WEB });
		await t.driver.drain?.();
		expect(t.ptys[0]?.log).toContain("kill");
	});
});

describe("a full container id", () => {
	test("is shortened to the 12 characters docker ps prints, in the target and in the session", async () => {
		const full = `${WEB}${"f".repeat(52)}`;
		const t = rig([record(full, "web")]);
		expect(await t.driver.targets?.()).toContainEqual({
			id: WEB,
			label: "web",
			kind: "container",
		});
		await t.driver.ensure({ id: ID, target: WEB });
		expect(t.spawned).toEqual([WEB]);
	});
});

describe("containers on another box", () => {
	const BOX = "box-00000b02";
	const NEAR = "1111111111aa";
	const FAR = `${NEAR}${"e".repeat(52)}`;

	/** A rig whose other box runs `far`; its shells are recorded in `opened`. */
	function twoBoxes(
		local: ContainerRecord[],
		far: ContainerRecord[],
		hold?: () => Promise<void>,
	) {
		const opened: string[] = [];
		const ptys: ReturnType<typeof fakePty>[] = [];
		const inner = {
			ensure: vi.fn(async () => {}),
			list: vi.fn(async () => []),
			adopt: vi.fn(async () => {}),
			attach: vi.fn(async () => {
				throw new Error("inner attach");
			}),
			kill: vi.fn(async () => {}),
			has: vi.fn(async () => "running" as const),
			capture: vi.fn(async () => ""),
		} satisfies TerminalDriver;
		const spawned: string[] = [];
		const driver = withContainerShells({
			inner,
			docker: { containers: async () => local },
			spawnShell: (id) => {
				spawned.push(id);
				return fakePty().pty;
			},
			boxes: {
				remote: {
					containers: async () =>
						far.map((c) => ({
							...c,
							box: BOX,
							offline: false,
							seenAt: null,
						})),
				},
				nameOf: () => "box-2",
				shell: async (box, id) => {
					await hold?.();
					opened.push(`${box} ${id}`);
					const p = fakePty();
					ptys.push(p);
					return p.pty;
				},
			},
		});
		return { driver, opened, ptys, spawned };
	}

	test("are targets that say their box", async () => {
		const t = twoBoxes([record(WEB, "web")], [record(FAR, "web")]);
		expect(await t.driver.targets?.()).toEqual([
			{ id: "host", label: "This host", kind: "host" },
			{ id: WEB, label: "web", kind: "container" },
			{ id: NEAR, label: "web (box-2)", kind: "container", box: BOX },
		]);
	});

	test("get their shell on their box", async () => {
		const t = twoBoxes([record(WEB, "web")], [record(FAR, "uptime")]);
		await t.driver.ensure({ id: ID, target: NEAR });
		expect(t.opened).toEqual([`${BOX} ${FAR}`]);
		expect(t.spawned).toEqual([]);
		const attachment = await t.driver.attach(ID, {
			target: NEAR,
			mode: "control",
			cols: 90,
			rows: 20,
		});
		attachment.write("ls\n");
		expect(t.ptys[0]?.log).toEqual(["resize 90x20", "write ls\n"]);
		await t.driver.kill(ID, NEAR);
		expect(t.ptys[0]?.log).toContain("kill");
	});

	test("never take the place of a container of this server with the same id, running or not", async () => {
		const far = [record(`${DB}${"e".repeat(52)}`, "impostor")];
		const t = twoBoxes([record(DB, "db", { state: "exited" })], far);
		expect(
			(await t.driver.targets?.())?.filter((c) => c.kind === "container"),
		).toEqual([]);
		await expect(t.driver.ensure({ id: ID, target: DB })).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(t.opened).toEqual([]);
	});

	test("asked twice at once, one of the two shells is closed again", async () => {
		let open = () => {};
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		const t = twoBoxes([], [record(FAR, "uptime")], () => gate);
		const both = Promise.all([
			t.driver.ensure({ id: ID, target: NEAR }),
			t.driver.ensure({ id: ID, target: NEAR }),
		]);
		setTimeout(open, 5);
		await both;
		expect(t.ptys.map((p) => p.log.includes("kill"))).toEqual([false, true]);
		expect(await t.driver.list(NEAR)).toHaveLength(1);
	});
});
