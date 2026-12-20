import {
	type GuestExecRequest,
	type GuestExecResult,
	NeoError,
} from "@neo/shared";
import { virshError } from "../libvirt/errors.js";
import type { Virsh } from "../libvirt/virsh.js";

/**
 * Commands and files in a guest through the QEMU guest agent (spec 6): `virsh qemu-agent-command` with the agent's JSON
 * (`guest-exec`, `guest-exec-status`, `guest-file-open`, `-read`, `-write`, `-close`). Nothing here changes the domain
 * (an agent command does not taint it), so these are plain virsh calls, not queued operations. The message shapes are
 * those of QEMU's qapi/qga schema; every failure is a NeoError.
 */

export interface AgentOptions {
	signal?: AbortSignal;
}

export interface GuestAgentClock {
	now(): number;
	sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

/** The longest one agent call may take (virsh `--timeout`); a command's own limit is polled on top of it. */
const CALL_TIMEOUT_S = 30;
const POLL_FIRST_MS = 50;
const POLL_MAX_MS = 500;
/** Bytes per `guest-file-read` and `guest-file-write`: the base64 of 48 KiB (64 KiB of text) fits one command line. */
const CHUNK = 48 * 1024;
/** What `guestFileWrite` takes at most (every 48 KiB chunk is one virsh process). */
export const MAX_FILE_WRITE_BYTES = 16 * 1024 * 1024;
/** The most one agent command (its JSON) may take: well under the 128 KiB of one argument (MAX_ARG_STRLEN) on Linux. */
const MAX_COMMAND_BYTES = 96 * 1024;
const MAX_PATH = 4096;
const DETAIL_CHARS = 300;

const NOT_CONNECTED =
	/Guest agent is not responding|agent is not connected|Guest agent not available|guest agent is not configured/i;
const AGENT_FAILED = /unable to execute QEMU agent command '([^']+)':\s*(.*)/i;

const realClock: GuestAgentClock = {
	now: () => Date.now(),
	sleep: (ms, signal) =>
		new Promise((resolve, reject) => {
			if (signal?.aborted) return reject(abortReason(signal));
			const onAbort = () => {
				clearTimeout(timer);
				reject(signal ? abortReason(signal) : new Error("aborted"));
			};
			const timer = setTimeout(() => {
				signal?.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			signal?.addEventListener("abort", onAbort, { once: true });
		}),
};

const abortReason = (signal: AbortSignal): unknown =>
	signal.reason ?? new Error("aborted");

/** Text from the guest or from virsh, made safe to show: no control characters, cut. */
const clean = (text: string): string =>
	[...text]
		.map((char) => (char < " " || char === "\u007f" ? " " : char))
		.join("")
		.trim()
		.slice(0, DETAIL_CHARS);

/** Maps the stderr of a failed `virsh qemu-agent-command` to a NeoError. */
export function agentError(stderr: string): NeoError {
	if (NOT_CONNECTED.test(stderr))
		return new NeoError(
			"UNAVAILABLE",
			"The guest agent is not running in this machine (is qemu-guest-agent installed and started?); use the screen instead",
		);
	const failed = AGENT_FAILED.exec(stderr);
	if (failed) {
		const detail = clean(failed[2] ?? "");
		if (/No such file or directory|cannot find the (path|file)/i.test(detail))
			return new NeoError("NOT_FOUND", detail);
		return new NeoError(
			"UNAVAILABLE",
			`The guest agent could not run ${failed[1]}: ${detail}`,
		);
	}
	return virshError(stderr);
}

type Json = Record<string, unknown>;

function asObject(value: unknown): Json {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Json)
		: {};
}

/** `{"return": X}` of an agent reply: X. A reply that is no JSON, or carries an `error`, is a failure. */
export function parseAgentReply(stdout: string): unknown {
	let reply: unknown;
	try {
		reply = JSON.parse(stdout);
	} catch {
		throw new NeoError(
			"UNAVAILABLE",
			"The guest agent answered something that is not JSON",
		);
	}
	const object = asObject(reply);
	if ("error" in object) {
		const error = asObject(object.error);
		throw new NeoError(
			"UNAVAILABLE",
			`The guest agent refused the command: ${clean(String(error.desc ?? "unknown error"))}`,
		);
	}
	if (!("return" in object))
		throw new NeoError("UNAVAILABLE", "The guest agent sent no result");
	return object.return;
}

/** Cuts `buffer` to at most `max` bytes without leaving half of a UTF-8 character at the end. */
function cutUtf8(buffer: Buffer, max: number): Buffer {
	if (buffer.length <= max) return buffer;
	let end = max;
	// 0b10xxxxxx is a continuation byte: back up to the start of the character that is cut.
	while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end--;
	return buffer.subarray(0, end);
}

/** Decodes a base64 field of the agent and cuts it at `max` bytes. Returns the text and whether something was dropped. */
function decodeField(
	value: unknown,
	max: number,
	reportedTruncated: boolean,
): { text: string; truncated: boolean } {
	if (typeof value !== "string" || value === "")
		return { text: "", truncated: reportedTruncated };
	// Do not decode what is going to be dropped: 4 base64 characters are 3 bytes.
	const wanted = Math.ceil((max + 3) / 3) * 4;
	const head = value.length > wanted ? value.slice(0, wanted) : value;
	const bytes = Buffer.from(head, "base64");
	const cut = cutUtf8(bytes, max);
	return {
		text: cut.toString("utf8"),
		truncated: reportedTruncated || head !== value || cut.length < bytes.length,
	};
}

export function createGuestAgent(
	virsh: Virsh,
	clock: GuestAgentClock = realClock,
) {
	async function call(
		ref: string,
		command: Json,
		signal?: AbortSignal,
	): Promise<unknown> {
		if (signal?.aborted) throw abortReason(signal);
		const json = JSON.stringify(command);
		// The whole command is one argv string, and Linux refuses one argument above 128 KiB (E2BIG).
		if (Buffer.byteLength(json, "utf8") > MAX_COMMAND_BYTES)
			throw new NeoError(
				"INVALID",
				`The command is too large for the guest agent (its arguments and input together may be about ${MAX_COMMAND_BYTES / 1024} KiB). Put the data in a file in the machine, or send it in smaller parts.`,
			);
		let result: Awaited<ReturnType<Virsh["raw"]>>;
		try {
			// `signal` kills the virsh process, so Stop does not wait for an agent that is slow to answer.
			result = await virsh.raw(
				[
					"qemu-agent-command",
					"--domain",
					ref,
					"--timeout",
					String(CALL_TIMEOUT_S),
					json,
				],
				{ timeoutMs: (CALL_TIMEOUT_S + 10) * 1000, signal },
			);
		} catch (error) {
			// A cancelled call is the abort, with its reason (the owner's Stop), not "virsh was cancelled".
			if (signal?.aborted) throw abortReason(signal);
			throw error;
		}
		if (signal?.aborted) throw abortReason(signal);
		if (result.code !== 0) throw agentError(result.stderr);
		return parseAgentReply(result.stdout);
	}

	function checkPath(path: string): void {
		if (path === "" || path.length > MAX_PATH || path.includes("\0"))
			throw new NeoError(
				"INVALID",
				"The path must be 1 to 4096 characters without NUL",
			);
	}

	async function exec(
		ref: string,
		request: GuestExecRequest,
		options: AgentOptions = {},
	): Promise<GuestExecResult> {
		checkPath(request.path);
		if (
			request.args.some((a) => a.includes("\0")) ||
			Object.entries(request.env ?? {}).some(
				([k, v]) => k === "" || k.includes("=") || `${k}${v}`.includes("\0"),
			)
		)
			throw new NeoError(
				"INVALID",
				"A command argument or variable is not valid",
			);
		const started = clock.now();
		const arguments_: Json = {
			path: request.path,
			arg: request.args,
			"capture-output": true,
		};
		if (request.env)
			arguments_.env = Object.entries(request.env).map(([k, v]) => `${k}=${v}`);
		if (request.stdin !== undefined)
			arguments_["input-data"] = Buffer.from(request.stdin, "utf8").toString(
				"base64",
			);
		const begun = asObject(
			await call(
				ref,
				{ execute: "guest-exec", arguments: arguments_ },
				options.signal,
			),
		);
		const pid = begun.pid;
		if (typeof pid !== "number")
			throw new NeoError(
				"UNAVAILABLE",
				"The guest agent did not start the command",
			);

		let delay = POLL_FIRST_MS;
		for (;;) {
			const status = asObject(
				await call(
					ref,
					{ execute: "guest-exec-status", arguments: { pid } },
					options.signal,
				),
			);
			if (status.exited === true) {
				const out = decodeField(
					status["out-data"],
					request.maxOutputBytes,
					status["out-truncated"] === true,
				);
				const err = decodeField(
					status["err-data"],
					request.maxOutputBytes,
					status["err-truncated"] === true,
				);
				const signalNumber = status.signal;
				const code =
					typeof signalNumber === "number" && signalNumber > 0
						? 128 + signalNumber
						: typeof status.exitcode === "number"
							? status.exitcode
							: 0;
				return {
					exitCode: code,
					stdout: out.text,
					stderr: err.text,
					truncated: out.truncated || err.truncated,
				};
			}
			if (clock.now() - started >= request.timeoutMs)
				return {
					exitCode: -1,
					stdout: "",
					stderr: `The command did not finish within ${Math.ceil(request.timeoutMs / 1000)} s. It may still be running in the guest (pid ${pid}); nothing was stopped, and its output is lost.`,
					truncated: false,
				};
			await clock.sleep(delay, options.signal);
			delay = Math.min(Math.round(delay * 1.5), POLL_MAX_MS);
		}
	}

	async function closeHandle(
		ref: string,
		handle: unknown,
		signal?: AbortSignal,
	): Promise<void> {
		await call(
			ref,
			{ execute: "guest-file-close", arguments: { handle } },
			signal,
		);
	}

	async function openFile(
		ref: string,
		path: string,
		mode: "r" | "w",
		signal?: AbortSignal,
	): Promise<number> {
		checkPath(path);
		const handle = await call(
			ref,
			{ execute: "guest-file-open", arguments: { path, mode } },
			signal,
		);
		if (typeof handle !== "number")
			throw new NeoError(
				"UNAVAILABLE",
				"The guest agent did not open the file",
			);
		return handle;
	}

	async function readFile(
		ref: string,
		path: string,
		maxBytes: number,
		options: AgentOptions = {},
	): Promise<Buffer> {
		if (!Number.isInteger(maxBytes) || maxBytes < 0)
			throw new NeoError("INVALID", "maxBytes must be a non-negative integer");
		const handle = await openFile(ref, path, "r", options.signal);
		const parts: Buffer[] = [];
		let total = 0;
		try {
			for (;;) {
				// One byte more than the cap shows that there is more to read.
				const want = Math.min(CHUNK, maxBytes + 1 - total);
				const reply = asObject(
					await call(
						ref,
						{
							execute: "guest-file-read",
							arguments: { handle, count: want },
						},
						options.signal,
					),
				);
				const part = Buffer.from(String(reply["buf-b64"] ?? ""), "base64");
				parts.push(part);
				total += part.length;
				if (total > maxBytes)
					throw new NeoError(
						"INVALID",
						`The file is larger than ${maxBytes} bytes; read a part of it with a command (head, tail, sed)`,
					);
				if (reply.eof === true || part.length === 0) break;
			}
		} catch (error) {
			await closeHandle(ref, handle).catch(() => undefined);
			throw error;
		}
		await closeHandle(ref, handle, options.signal);
		return Buffer.concat(parts);
	}

	async function writeFile(
		ref: string,
		path: string,
		data: Buffer,
		mode: number | undefined,
		options: AgentOptions = {},
	): Promise<void> {
		if (data.length > MAX_FILE_WRITE_BYTES)
			throw new NeoError(
				"INVALID",
				`A file written through the guest agent is at most ${MAX_FILE_WRITE_BYTES} bytes`,
			);
		if (
			mode !== undefined &&
			(!Number.isInteger(mode) || mode < 0 || mode > 0o7777)
		)
			throw new NeoError("INVALID", "The mode must be between 0 and 0o7777");
		const handle = await openFile(ref, path, "w", options.signal);
		try {
			for (let at = 0; at < data.length; at += CHUNK) {
				const chunk = data.subarray(at, at + CHUNK);
				const reply = asObject(
					await call(
						ref,
						{
							execute: "guest-file-write",
							arguments: { handle, "buf-b64": chunk.toString("base64") },
						},
						options.signal,
					),
				);
				if (reply.count !== chunk.length)
					throw new NeoError(
						"UNAVAILABLE",
						"The guest agent wrote only part of the file",
					);
			}
		} catch (error) {
			await closeHandle(ref, handle).catch(() => undefined);
			throw error;
		}
		await closeHandle(ref, handle, options.signal);
		if (mode !== undefined) {
			// The agent opens files with the default permissions and has no call to change them: ask chmod (not on Windows).
			const result = await exec(
				ref,
				{
					path: "/bin/chmod",
					args: [mode.toString(8), "--", path],
					timeoutMs: 10_000,
					maxOutputBytes: 2048,
				},
				options,
			);
			if (result.exitCode !== 0)
				throw new NeoError(
					"UNAVAILABLE",
					`The file was written but its mode could not be set: ${clean(result.stderr)}`,
				);
		}
	}

	return { exec, readFile, writeFile };
}

export type GuestAgent = ReturnType<typeof createGuestAgent>;
