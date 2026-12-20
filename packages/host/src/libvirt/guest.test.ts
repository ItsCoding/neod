import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { minimalSpec } from "../contract/vm.contract.js";
import {
	FAKE_RFB,
	type FakeRfbServer,
	startFakeRfb,
} from "../mock/fake-rfb.js";
import type { HostExec } from "../ports.js";
import { KEYSYM } from "../real/keymap.js";
import { createRealVm } from "../real/libvirt.js";
import { buildDomainXml } from "./xml/build.js";

let dir: string;
let fake: FakeRfbServer;
beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "neo-guest-"));
	fake = await startFakeRfb(join(dir, "vnc.sock"), "dev");
});
afterEach(async () => {
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
});

const caps = { arch: "aarch64", accel: "tcg" } as Parameters<
	typeof minimalSpec
>[1];

function rig(
	opts: {
		keymap?: "de" | "en-us" | null | "unknown";
		running?: boolean;
		agent?: (json: {
			execute: string;
			arguments?: Record<string, unknown>;
		}) => string;
	} = {},
) {
	const calls: string[][] = [];
	let xml = buildDomainXml({
		...minimalSpec("dev", caps),
		keymap:
			opts.keymap === null || opts.keymap === "unknown"
				? "en-us"
				: (opts.keymap ?? "de"),
	});
	if (opts.keymap === null) xml = xml.replace(/ keymap='[^']*'/, "");
	if (opts.keymap === "unknown")
		xml = xml.replace(/ keymap='[^']*'/, " keymap='xx'");
	const exec: HostExec = async (_file, args) => {
		const argv = args.slice(2);
		calls.push(argv);
		const cmd = argv[0];
		if (cmd === "dumpxml") return { code: 0, stdout: xml, stderr: "" };
		if (cmd === "domdisplay")
			return opts.running === false
				? {
						code: 1,
						stdout: "",
						stderr:
							"error: Requested operation is not valid: domain is not running\n",
					}
				: { code: 0, stdout: `vnc+unix://${fake.path}\n`, stderr: "" };
		if (cmd === "qemu-agent-command" && opts.agent)
			return {
				code: 0,
				stdout: opts.agent(JSON.parse(argv[argv.length - 1] as string)),
				stderr: "",
			};
		return { code: 1, stdout: "", stderr: "error: unscripted\n" };
	};
	return { vm: createRealVm({ exec, inputDelayMs: 0 }), calls };
}

const hex = (n: number) => n.toString(16);

describe("input", () => {
	test("types over the VNC socket with the machine's keymap", async () => {
		const { vm } = rig({ keymap: "de" });
		await vm.input("dev", [{ type: "text", text: "@" }]);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(4));
		expect(
			fake
				.events()
				.map((e) =>
					e.type === "key" ? `${e.down ? "v" : "^"}${hex(e.keysym)}` : "p",
				),
		).toEqual([`v${hex(KEYSYM.AltGr)}`, "v40", "^40", `^${hex(KEYSYM.AltGr)}`]);
		// the session was shared, and has ended
		expect(fake.clientInits()).toEqual([1]);
		await vi.waitFor(() => expect(fake.connections()).toBe(0));
	});

	test("a machine without a keymap is typed for as en-us, what QEMU uses", async () => {
		const { vm } = rig({ keymap: null });
		// "@" is Shift+2 on en-us (on de it would be AltGr+q)
		await vm.input("dev", [{ type: "text", text: "@" }]);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(4));
		expect(
			fake
				.events()
				.map((e) =>
					e.type === "key" ? `${e.down ? "v" : "^"}${hex(e.keysym)}` : "p",
				),
		).toEqual([
			`v${hex(KEYSYM.Shift_L)}`,
			"v40",
			"^40",
			`^${hex(KEYSYM.Shift_L)}`,
		]);
		// the euro sign is not on en-us
		await expect(
			vm.input("dev", [{ type: "text", text: "€" }]),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("a keymap neod does not recognise refuses typed text and leaves named keys", async () => {
		const { vm, calls } = rig({ keymap: "unknown" });
		await expect(
			vm.input("dev", [{ type: "text", text: "abc" }]),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringMatching(/keymap.*Hardware/s),
		});
		await expect(
			vm.input("dev", [{ type: "key", key: "a" }]),
		).rejects.toMatchObject({ code: "INVALID" });
		// refused before the console was even asked for
		expect(calls.some((c) => c[0] === "domdisplay")).toBe(false);
		await vm.input("dev", [{ type: "key", key: "Return" }]);
		await vi.waitFor(() => expect(fake.events()).toHaveLength(2));
	});

	test("an en-us machine is typed for as en-us: the euro sign is not on it", async () => {
		const { vm, calls } = rig({ keymap: "en-us" });
		await expect(
			vm.input("dev", [{ type: "text", text: "a€" }]),
		).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining('"€"'),
		});
		// refused before the console was even asked for
		expect(calls.some((c) => c[0] === "domdisplay")).toBe(false);
		expect(fake.connections()).toBe(0);
	});

	test("a stopped machine is CONFLICT", async () => {
		const { vm } = rig({ running: false });
		await expect(
			vm.input("dev", [{ type: "key", key: "Return" }]),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(vm.screenSize("dev")).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("no events connect to nothing", async () => {
		const { vm, calls } = rig();
		await vm.input("dev", []);
		expect(calls.some((c) => c[0] === "domdisplay")).toBe(false);
	});

	test("the connection can be brought from outside (a socket that lives in a container)", async () => {
		const opened: string[] = [];
		const calls: string[][] = [];
		const exec: HostExec = async (_f, args) => {
			const argv = args.slice(2);
			calls.push(argv);
			if (argv[0] === "dumpxml")
				return {
					code: 0,
					stdout: buildDomainXml({ ...minimalSpec("dev", caps), keymap: "de" }),
					stderr: "",
				};
			return {
				code: 0,
				stdout: "vnc+unix:///run/container/vnc.sock\n",
				stderr: "",
			};
		};
		const vm = createRealVm({
			exec,
			inputDelayMs: 0,
			connectConsole: (path) => {
				opened.push(path);
				return connect({ path: fake.path });
			},
		});
		expect(await vm.screenSize("dev")).toEqual({
			width: FAKE_RFB.width,
			height: FAKE_RFB.height,
		});
		expect(opened).toEqual(["/run/container/vnc.sock"]);
	});
});

describe("screenSize", () => {
	test("is read from ServerInit", async () => {
		const { vm } = rig();
		expect(await vm.screenSize("dev")).toEqual({ width: 800, height: 600 });
	});
});

describe("guest agent calls", () => {
	test("guestExec runs qemu-agent-command with the domain and the JSON", async () => {
		const { vm, calls } = rig({
			agent: (c) =>
				c.execute === "guest-exec"
					? '{"return":{"pid":5}}'
					: '{"return":{"exited":true,"exitcode":0,"out-data":"b2sK"}}',
		});
		const result = await vm.guestExec("dev", {
			path: "/bin/echo",
			args: ["ok"],
			timeoutMs: 5000,
			maxOutputBytes: 100,
		});
		expect(result).toEqual({
			exitCode: 0,
			stdout: "ok\n",
			stderr: "",
			truncated: false,
		});
		const agentCalls = calls.filter((c) => c[0] === "qemu-agent-command");
		expect(agentCalls).toHaveLength(2);
		expect(agentCalls[0]?.slice(0, 3)).toEqual([
			"qemu-agent-command",
			"--domain",
			"dev",
		]);
	});

	test("a stopped machine is CONFLICT, a missing agent is UNAVAILABLE", async () => {
		const stopped: HostExec = async () => ({
			code: 1,
			stdout: "",
			stderr:
				"error: Requested operation is not valid: domain is not running\n",
		});
		await expect(
			createRealVm({ exec: stopped }).guestFileRead("dev", "/x", 10),
		).rejects.toMatchObject({ code: "CONFLICT" });
		const noAgent: HostExec = async () => ({
			code: 1,
			stdout: "",
			stderr:
				"error: Guest agent is not responding: QEMU guest agent is not connected\n",
		});
		await expect(
			createRealVm({ exec: noAgent }).guestFileWrite(
				"dev",
				"/x",
				Buffer.from("x"),
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a machine named like a number is addressed by its uuid", async () => {
		const uuid = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
		const calls: string[][] = [];
		const exec: HostExec = async (_f, args) => {
			const argv = args.slice(2);
			calls.push(argv);
			if (argv[0] === "list")
				return { code: 0, stdout: `${uuid} 12\n`, stderr: "" };
			return { code: 0, stdout: '{"return":{"pid":1}}', stderr: "" };
		};
		await createRealVm({ exec })
			.guestExec("12", {
				path: "/bin/true",
				args: [],
				timeoutMs: 1,
				maxOutputBytes: 1,
			})
			.catch(() => undefined);
		expect(calls.find((c) => c[0] === "qemu-agent-command")?.[2]).toBe(uuid);
	});
});
