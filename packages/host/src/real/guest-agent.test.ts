import { readFileSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { Virsh } from "../libvirt/virsh.js";
import {
	agentError,
	createGuestAgent,
	type GuestAgentClock,
	MAX_FILE_WRITE_BYTES,
	parseAgentReply,
} from "./guest-agent.js";

const fixture = (name: string): string =>
	readFileSync(
		new URL(`./fixtures/guest-agent/${name}`, import.meta.url),
		"utf8",
	).trim();

type Command = { execute: string; arguments?: Record<string, unknown> };
type Reply = { stdout: string } | { stderr: string; code?: number };

/** A virsh that answers the agent commands from a script; `calls` records every argv. */
function scriptedVirsh(answer: (command: Command, n: number) => Reply) {
	const calls: string[][] = [];
	const commands: Command[] = [];
	const virsh: Virsh = {
		async run() {
			throw new Error("not used");
		},
		async raw(args) {
			calls.push(args);
			const json = args[args.length - 1] as string;
			const command = JSON.parse(json) as Command;
			commands.push(command);
			const reply = answer(command, commands.length);
			if ("stdout" in reply)
				return { code: 0, stdout: reply.stdout, stderr: "" };
			return { code: reply.code ?? 1, stdout: "", stderr: reply.stderr };
		},
	};
	return { virsh, calls, commands };
}

function fakeClock() {
	let now = 0;
	const sleeps: number[] = [];
	const clock: GuestAgentClock = {
		now: () => now,
		sleep: async (ms) => {
			sleeps.push(ms);
			now += ms;
		},
	};
	return { clock, sleeps };
}

const request = {
	path: "/bin/echo",
	args: ["hello"],
	timeoutMs: 5000,
	maxOutputBytes: 1000,
};

describe("parseAgentReply", () => {
	test("returns the return value", () => {
		expect(parseAgentReply(fixture("exec-pid.json"))).toEqual({ pid: 4711 });
	});
	test("an error reply is UNAVAILABLE with the cleaned description", () => {
		expect(() => parseAgentReply(fixture("error-reply.json"))).toThrowError(
			expect.objectContaining({
				code: "UNAVAILABLE",
				message: expect.stringContaining("No such file or directory"),
			}),
		);
	});
	test.each(["", "not json", "{}", "[]"])("%j is UNAVAILABLE", (text) => {
		expect(() => parseAgentReply(text)).toThrowError(
			expect.objectContaining({ code: "UNAVAILABLE" }),
		);
	});
});

describe("agentError", () => {
	test("no agent connected", () => {
		for (const stderr of [
			"error: Guest agent is not responding: QEMU guest agent is not connected\n",
			"error: Guest agent is not responding: Guest agent not available for now\n",
		])
			expect(agentError(stderr)).toMatchObject({
				code: "UNAVAILABLE",
				message: expect.stringContaining("guest agent is not running"),
			});
	});
	test("a stopped machine is CONFLICT, an unknown one NOT_FOUND", () => {
		expect(
			agentError(
				"error: Requested operation is not valid: domain is not running\n",
			).code,
		).toBe("CONFLICT");
		expect(agentError("error: failed to get domain 'x'\n").code).toBe(
			"NOT_FOUND",
		);
	});
	test("a failed guest-file-open on a missing file is NOT_FOUND", () => {
		const error = agentError(
			"error: internal error: unable to execute QEMU agent command 'guest-file-open': Failed to open file '/nope' (mode: 'r'): No such file or directory\n",
		);
		expect(error.code).toBe("NOT_FOUND");
	});
	test("other agent failures say which command failed", () => {
		const error = agentError(
			"error: internal error: unable to execute QEMU agent command 'guest-exec': Permission denied\n",
		);
		expect(error).toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("guest-exec"),
		});
	});
});

describe("exec", () => {
	test("a command that succeeds: arguments, capture-output, decoded output", async () => {
		const { virsh, commands, calls } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: fixture("status-ok.json"),
		}));
		const agent = createGuestAgent(virsh, fakeClock().clock);
		const result = await agent.exec("dev", {
			...request,
			env: { LANG: "C" },
			stdin: "in",
		});
		expect(result).toEqual({
			exitCode: 0,
			stdout: "hello\n",
			stderr: "",
			truncated: false,
		});
		expect(commands[0]).toEqual({
			execute: "guest-exec",
			arguments: {
				path: "/bin/echo",
				arg: ["hello"],
				env: ["LANG=C"],
				"input-data": Buffer.from("in").toString("base64"),
				"capture-output": true,
			},
		});
		expect(commands[1]).toEqual({
			execute: "guest-exec-status",
			arguments: { pid: 4711 },
		});
		// the domain goes in as a separate argument, the JSON as the last one
		expect(calls[0]?.slice(0, 3)).toEqual([
			"qemu-agent-command",
			"--domain",
			"dev",
		]);
	});

	test("polls until the command exits, with a growing pause", async () => {
		const clock = fakeClock();
		const { virsh } = scriptedVirsh((c, n) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: n < 5
						? fixture("status-running.json")
						: fixture("status-ok.json"),
		}));
		const result = await createGuestAgent(virsh, clock.clock).exec(
			"dev",
			request,
		);
		expect(result.exitCode).toBe(0);
		expect(clock.sleeps).toEqual([50, 75, 113]);
	});

	test("a non-zero exit keeps its code and stderr", async () => {
		const { virsh } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: fixture("status-fail.json"),
		}));
		const result = await createGuestAgent(virsh, fakeClock().clock).exec(
			"dev",
			request,
		);
		expect(result.exitCode).toBe(2);
		expect(result.stderr).toBe(
			"ls: cannot access '/x': No such file or directory\n",
		);
		expect(result.stdout).toBe("");
	});

	test("a command killed by a signal exits with 128 plus the signal", async () => {
		const { virsh } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: fixture("status-signal.json"),
		}));
		expect(
			(await createGuestAgent(virsh, fakeClock().clock).exec("dev", request))
				.exitCode,
		).toBe(137);
	});

	test("output is cut at maxOutputBytes and says so", async () => {
		const { virsh } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: fixture("status-truncated.json"),
		}));
		const agent = createGuestAgent(virsh, fakeClock().clock);
		// the agent itself said out-truncated
		expect((await agent.exec("dev", request)).truncated).toBe(true);
		// the fixture holds 10 bytes: a cap of 4 cuts it
		const cut = await agent.exec("dev", { ...request, maxOutputBytes: 4 });
		expect(cut.stdout).toBe("aaaa");
		expect(cut.truncated).toBe(true);
	});

	test("a cut never leaves half a character", async () => {
		const text = "aéé"; // 1 + 2 + 2 bytes
		const { virsh } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: JSON.stringify({
							return: {
								exited: true,
								exitcode: 0,
								"out-data": Buffer.from(text).toString("base64"),
							},
						}),
		}));
		const result = await createGuestAgent(virsh, fakeClock().clock).exec(
			"dev",
			{
				...request,
				maxOutputBytes: 4,
			},
		);
		expect(result.stdout).toBe("aé");
		expect(result.truncated).toBe(true);
	});

	test("a command that does not finish gives exitCode -1 and a clear message, and stops nothing", async () => {
		const clock = fakeClock();
		const { virsh, commands } = scriptedVirsh((c) => ({
			stdout:
				c.execute === "guest-exec"
					? fixture("exec-pid.json")
					: fixture("status-running.json"),
		}));
		const result = await createGuestAgent(virsh, clock.clock).exec("dev", {
			...request,
			timeoutMs: 2000,
		});
		expect(result).toMatchObject({
			exitCode: -1,
			stdout: "",
			truncated: false,
		});
		expect(result.stderr).toContain("did not finish within 2 s");
		expect(result.stderr).toContain("pid 4711");
		// only exec and status commands: nothing was killed
		expect(new Set(commands.map((c) => c.execute))).toEqual(
			new Set(["guest-exec", "guest-exec-status"]),
		);
	});

	test("no agent: UNAVAILABLE with a hint", async () => {
		const { virsh } = scriptedVirsh(() => ({
			stderr:
				"error: Guest agent is not responding: QEMU guest agent is not connected\n",
		}));
		await expect(
			createGuestAgent(virsh, fakeClock().clock).exec("dev", request),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("qemu-guest-agent"),
		});
	});

	test("an abort ends the poll with the signal's reason", async () => {
		const controller = new AbortController();
		const { virsh } = scriptedVirsh((c) => {
			if (c.execute === "guest-exec-status")
				controller.abort(new Error("stop"));
			return {
				stdout:
					c.execute === "guest-exec"
						? fixture("exec-pid.json")
						: fixture("status-running.json"),
			};
		});
		await expect(
			createGuestAgent(virsh, fakeClock().clock).exec("dev", request, {
				signal: controller.signal,
			}),
		).rejects.toThrow("stop");
	});

	test("the signal reaches virsh, so Stop ends a call that is waiting for the agent", async () => {
		const controller = new AbortController();
		let given: AbortSignal | undefined;
		const virsh: Virsh = {
			async run() {
				throw new Error("not used");
			},
			raw: (_args, opts) =>
				new Promise((_resolve, reject) => {
					given = opts?.signal;
					// what the real exec does when the signal fires: the child is killed and the call is "cancelled"
					opts?.signal?.addEventListener("abort", () =>
						reject(new NeoError("UNAVAILABLE", "virsh was cancelled")),
					);
				}),
		};
		const call = createGuestAgent(virsh, fakeClock().clock).exec(
			"dev",
			request,
			{ signal: controller.signal },
		);
		setTimeout(() => controller.abort(new Error("stop")), 10);
		// the reason of the abort, not "virsh was cancelled"
		await expect(call).rejects.toThrow("stop");
		expect(given).toBe(controller.signal);
	});

	test("a command too big for one argument is refused with a clear sentence and nothing is sent", async () => {
		const { virsh, calls } = scriptedVirsh(() => ({ stdout: "{}" }));
		const agent = createGuestAgent(virsh, fakeClock().clock);
		for (const big of [
			{ ...request, stdin: "x".repeat(100_000) },
			{ ...request, args: Array.from({ length: 30 }, () => "y".repeat(4000)) },
		])
			await expect(agent.exec("dev", big)).rejects.toMatchObject({
				code: "INVALID",
				message: expect.stringMatching(/too large.*file/s),
			});
		expect(calls).toEqual([]);
		// what fits still goes
		await agent
			.exec("dev", { ...request, stdin: "x".repeat(40_000) })
			.catch(() => undefined);
		expect(calls).toHaveLength(1);
	});

	test("a NUL in a path, argument or variable is INVALID and nothing is sent", async () => {
		const { virsh, calls } = scriptedVirsh(() => ({ stdout: "{}" }));
		const agent = createGuestAgent(virsh, fakeClock().clock);
		for (const bad of [
			{ ...request, path: "a\0b" },
			{ ...request, args: ["a\0"] },
			{ ...request, env: { "A=B": "x" } },
			{ ...request, path: "" },
		])
			await expect(agent.exec("dev", bad)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(calls).toEqual([]);
	});
});

/** A guest file system behind the agent: open, read, write, close. */
function fileAgent(files: Map<string, Buffer>, readChunk?: number) {
	let next = 3;
	const handles = new Map<number, { path: string; mode: string; at: number }>();
	return scriptedVirsh((c) => {
		const a = c.arguments ?? {};
		const out = (value: unknown) => ({
			stdout: JSON.stringify({ return: value }),
		});
		switch (c.execute) {
			case "guest-file-open": {
				const path = String(a.path);
				if (a.mode === "r" && !files.has(path))
					return {
						stderr: `error: internal error: unable to execute QEMU agent command 'guest-file-open': Failed to open file '${path}' (mode: 'r'): No such file or directory\n`,
					};
				if (a.mode === "w") files.set(path, Buffer.alloc(0));
				const handle = next++;
				handles.set(handle, { path, mode: String(a.mode), at: 0 });
				return out(handle);
			}
			case "guest-file-read": {
				const h = handles.get(Number(a.handle));
				if (!h)
					return {
						stderr:
							"error: unable to execute QEMU agent command 'guest-file-read': bad handle\n",
					};
				const data = files.get(h.path) ?? Buffer.alloc(0);
				const count = Math.min(
					Number(a.count),
					readChunk ?? Number.POSITIVE_INFINITY,
				);
				const part = data.subarray(h.at, h.at + count);
				h.at += part.length;
				return out({
					count: part.length,
					"buf-b64": part.toString("base64"),
					eof: h.at >= data.length,
				});
			}
			case "guest-file-write": {
				const h = handles.get(Number(a.handle));
				const part = Buffer.from(String(a["buf-b64"]), "base64");
				if (!h)
					return {
						stderr:
							"error: unable to execute QEMU agent command 'guest-file-write': bad handle\n",
					};
				files.set(
					h.path,
					Buffer.concat([files.get(h.path) ?? Buffer.alloc(0), part]),
				);
				return out({ count: part.length, eof: false });
			}
			case "guest-file-close":
				handles.delete(Number(a.handle));
				return out({});
			case "guest-exec":
				return out({ pid: 9 });
			case "guest-exec-status":
				return out({ exited: true, exitcode: 0 });
			default:
				return { stderr: "error: unknown command\n" };
		}
	});
}

describe("files", () => {
	test("write then read round trip over several chunks, handles are closed", async () => {
		const files = new Map<string, Buffer>();
		const { virsh, commands } = fileAgent(files, 10_000);
		const agent = createGuestAgent(virsh, fakeClock().clock);
		const data = Buffer.alloc(120_000, "xyz");
		await agent.writeFile("dev", "/tmp/a", data, undefined);
		expect(files.get("/tmp/a")).toEqual(data);
		const writes = commands.filter((c) => c.execute === "guest-file-write");
		expect(writes).toHaveLength(3); // 48 KiB chunks
		expect(await agent.readFile("dev", "/tmp/a", 200_000)).toEqual(data);
		const opened = commands.filter(
			(c) => c.execute === "guest-file-open",
		).length;
		expect(
			commands.filter((c) => c.execute === "guest-file-close"),
		).toHaveLength(opened);
	});

	test("an empty file is created", async () => {
		const files = new Map<string, Buffer>();
		const { virsh } = fileAgent(files);
		const agent = createGuestAgent(virsh, fakeClock().clock);
		await agent.writeFile("dev", "/tmp/empty", Buffer.alloc(0), undefined);
		expect(files.get("/tmp/empty")).toEqual(Buffer.alloc(0));
		expect(await agent.readFile("dev", "/tmp/empty", 10)).toEqual(
			Buffer.alloc(0),
		);
	});

	test("a file of exactly maxBytes is read; one byte more is refused and the handle is closed", async () => {
		const files = new Map<string, Buffer>([["/f", Buffer.alloc(100, "a")]]);
		const { virsh, commands } = fileAgent(files);
		const agent = createGuestAgent(virsh, fakeClock().clock);
		expect((await agent.readFile("dev", "/f", 100)).length).toBe(100);
		await expect(agent.readFile("dev", "/f", 99)).rejects.toMatchObject({
			code: "INVALID",
			message: expect.stringContaining("larger than 99 bytes"),
		});
		expect(
			commands.filter((c) => c.execute === "guest-file-close"),
		).toHaveLength(
			commands.filter((c) => c.execute === "guest-file-open").length,
		);
	});

	test("reading a missing file is NOT_FOUND", async () => {
		const { virsh } = fileAgent(new Map());
		await expect(
			createGuestAgent(virsh, fakeClock().clock).readFile("dev", "/nope", 10),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a mode is applied with chmod after the write, a failing chmod is reported", async () => {
		const files = new Map<string, Buffer>();
		const ok = fileAgent(files);
		await createGuestAgent(ok.virsh, fakeClock().clock).writeFile(
			"dev",
			"/tmp/s",
			Buffer.from("secret"),
			0o600,
		);
		const exec = ok.commands.find((c) => c.execute === "guest-exec");
		expect(exec?.arguments).toMatchObject({
			path: "/bin/chmod",
			arg: ["600", "--", "/tmp/s"],
		});

		const bad = scriptedVirsh((c) => {
			if (c.execute === "guest-file-open")
				return { stdout: fixture("file-handle.json") };
			if (c.execute === "guest-file-write")
				return { stdout: '{"return":{"count":1,"eof":false}}' };
			if (c.execute === "guest-file-close") return { stdout: '{"return":{}}' };
			if (c.execute === "guest-exec")
				return { stdout: fixture("exec-pid.json") };
			return {
				stdout: JSON.stringify({
					return: {
						exited: true,
						exitcode: 1,
						"err-data": Buffer.from("chmod: no\n").toString("base64"),
					},
				}),
			};
		});
		await expect(
			createGuestAgent(bad.virsh, fakeClock().clock).writeFile(
				"dev",
				"/tmp/s",
				Buffer.from("x"),
				0o644,
			),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("mode could not be set"),
		});
	});

	test("a short write is an error and the handle is closed", async () => {
		const { virsh, commands } = scriptedVirsh((c) => {
			if (c.execute === "guest-file-open")
				return { stdout: fixture("file-handle.json") };
			if (c.execute === "guest-file-write")
				return { stdout: '{"return":{"count":0,"eof":false}}' };
			return { stdout: '{"return":{}}' };
		});
		await expect(
			createGuestAgent(virsh, fakeClock().clock).writeFile(
				"dev",
				"/x",
				Buffer.from("abc"),
				undefined,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(commands.at(-1)?.execute).toBe("guest-file-close");
	});

	test("limits and bad arguments are INVALID", async () => {
		const { virsh, calls } = scriptedVirsh(() => ({ stdout: "{}" }));
		const agent = createGuestAgent(virsh, fakeClock().clock);
		await expect(
			agent.writeFile(
				"dev",
				"/x",
				Buffer.alloc(MAX_FILE_WRITE_BYTES + 1),
				undefined,
			),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			agent.writeFile("dev", "/x", Buffer.alloc(1), 0o10000),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(agent.readFile("dev", "", 10)).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(agent.readFile("dev", "/x", -1)).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toEqual([]);
	});

	test("no agent: the file calls say so", async () => {
		const { virsh } = scriptedVirsh(() => ({
			stderr:
				"error: Guest agent is not responding: QEMU guest agent is not connected\n",
		}));
		await expect(
			createGuestAgent(virsh, fakeClock().clock).readFile("dev", "/x", 10),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
