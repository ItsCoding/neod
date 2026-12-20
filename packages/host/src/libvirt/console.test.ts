import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createConsole, parseDomdisplay } from "./console.js";
import { createVirsh } from "./virsh.js";

const SOCKET = "/var/lib/libvirt/qemu/domain-3-x/vnc.sock";

function rig(
	replies: Record<
		string,
		{ code?: number; stdout?: string; stderr?: string }
	> = {},
) {
	const calls: string[][] = [];
	const signals: (AbortSignal | undefined)[] = [];
	const exec: HostExec = async (_file, args, opts) => {
		const argv = args.slice(2);
		calls.push(argv);
		signals.push(opts?.signal);
		const reply = replies[argv.join(" ")];
		return {
			code: reply?.code ?? (reply ? 0 : 1),
			stdout: reply?.stdout ?? "",
			stderr: reply?.stderr ?? (reply ? "" : "error: unscripted\n"),
		};
	};
	return { console: createConsole(createVirsh(exec)), calls, signals };
}

describe("parseDomdisplay", () => {
	test(`domdisplay output vnc+unix://${SOCKET} gives that path`, () => {
		expect(parseDomdisplay(`vnc+unix://${SOCKET}\n`)).toBe(SOCKET);
	});

	test("an output without vnc+unix is UNAVAILABLE", () => {
		for (const out of [
			"",
			"\n",
			"vnc://127.0.0.1:0\n",
			"spice://127.0.0.1:5900\n",
			"vnc+unix://\n",
			"vnc+unix:///\n",
		])
			expect(() => parseDomdisplay(out), out).toThrowError(
				expect.objectContaining({ code: "UNAVAILABLE" }),
			);
	});

	test("a path that is not one absolute normalised file path is refused", () => {
		for (const out of [
			"vnc+unix://relative/vnc.sock\n",
			"vnc+unix:///var/lib/../etc/passwd\n",
			"vnc+unix:///var/lib//x\n",
			"vnc+unix:///var/lib/x%00y\n",
			"vnc+unix:///var/lib/x%0Ay\n",
			"vnc+unix:///var/lib/x%zz\n",
		])
			expect(() => parseDomdisplay(out), out).toThrowError(
				expect.objectContaining({ code: "UNAVAILABLE" }),
			);
	});

	test("the first vnc+unix line wins when libvirt prints more than one", () => {
		expect(parseDomdisplay(`spice://x\nvnc+unix://${SOCKET}\n`)).toBe(SOCKET);
	});
});

describe("consoleSocket and screenshot", () => {
	test("consoleSocket asks domdisplay with --domain and returns the path", async () => {
		const r = rig({
			"domdisplay --domain dev-01": { stdout: `vnc+unix://${SOCKET}\n` },
		});
		await expect(r.console.consoleSocket("dev-01")).resolves.toBe(SOCKET);
		expect(r.calls).toEqual([["domdisplay", "--domain", "dev-01"]]);
	});

	test("a number-like name is looked up by uuid first, so it cannot hit another domain's id", async () => {
		const uuid = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
		const r = rig({
			"list --all --uuid --name": { stdout: `${uuid} 12\n` },
			[`domdisplay --domain ${uuid}`]: { stdout: `vnc+unix://${SOCKET}\n` },
		});
		await r.console.consoleSocket("12");
		expect(r.calls.at(-1)).toEqual(["domdisplay", "--domain", uuid]);
	});

	test("a hostile name is INVALID before any command", async () => {
		const r = rig();
		for (const name of ["-rf", "../x", "x\ny", "x".repeat(201), ""])
			await expect(r.console.consoleSocket(name)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(r.calls).toEqual([]);
	});

	test("a legal but odd name stays one argv element", async () => {
		const r = rig({
			"domdisplay --domain a b $(id)": { stdout: `vnc+unix://${SOCKET}\n` },
		});
		await r.console.consoleSocket("a b $(id)");
		expect(r.calls).toEqual([["domdisplay", "--domain", "a b $(id)"]]);
	});

	test("a machine that is not running is CONFLICT, an unknown one NOT_FOUND", async () => {
		const stopped = rig({
			"domdisplay --domain dev-01": {
				code: 1,
				stderr:
					"error: Requested operation is not valid: domain is not running\n",
			},
		});
		await expect(stopped.console.consoleSocket("dev-01")).rejects.toMatchObject(
			{
				code: "CONFLICT",
				message: "dev-01 is not running",
			},
		);
		const missing = rig({
			"domdisplay --domain nope": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
		});
		await expect(missing.console.consoleSocket("nope")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("screenshot passes the file as a --file value, and only an absolute path", async () => {
		const r = rig({
			"screenshot --domain dev-01 --file /tmp/neo-shot/a.png": {
				stdout:
					"Screenshot saved to /tmp/neo-shot/a.png, with type of image/png\n",
			},
		});
		await r.console.screenshot("dev-01", "/tmp/neo-shot/a.png");
		expect(r.calls).toEqual([
			["screenshot", "--domain", "dev-01", "--file", "/tmp/neo-shot/a.png"],
		]);
		for (const file of ["a.png", "-x", "/tmp/../etc/x", "", "/", "/a//b"])
			await expect(r.console.screenshot("dev-01", file)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(r.calls).toHaveLength(1);
	});

	test("the signal of a screenshot reaches virsh, so Stop does not wait for a slow capture", async () => {
		const r = rig({
			"screenshot --domain dev-01 --file /tmp/a.png": { stdout: "saved\n" },
		});
		const controller = new AbortController();
		await r.console.screenshot("dev-01", "/tmp/a.png", {
			signal: controller.signal,
		});
		expect(r.signals.at(-1)).toBe(controller.signal);
	});

	test("a screenshot of a machine that is not running is CONFLICT", async () => {
		const r = rig({
			"screenshot --domain dev-01 --file /tmp/a.png": {
				code: 1,
				stderr:
					"error: Requested operation is not valid: domain is not running\n",
			},
		});
		await expect(
			r.console.screenshot("dev-01", "/tmp/a.png"),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
