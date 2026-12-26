import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { dockerEnv } from "@neo/host";
import { HOOK_ARGV0 } from "../helper/proc-redact.js";

/** The longest a pre- or post-deploy hook may run. */
export const HOOK_TIMEOUT_MS = 10 * 60_000;
const KILL_GRACE_MS = 5_000;

export interface HookContext {
	/** The project folder. */
	cwd: string;
	stack: string;
	revision: number;
	onLine(line: string): void;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface HookResult {
	/** The exit code; null when the hook was stopped. */
	code: number | null;
	timedOut: boolean;
	aborted: boolean;
}

/**
 * The environment of a hook: the allow-list every Docker child gets (D2: PATH, HOME, DOCKER_CONFIG, LANG, and since
 * G1-7 the switches that keep git out of the project folder: no repository, no system or global config) plus the stack
 * and the revision. Nothing of neo's own environment (the database, the key, the folders) is passed. A `git` in a hook
 * therefore fails: the checkout's git directory is neo's (in the state folder), and a `.git` in the project folder may
 * have been written by a container.
 */
export function hookEnv(
	stack: string,
	revision: number,
): Record<string, string> {
	return {
		...dockerEnv(),
		NEO_STACK: stack,
		NEO_REVISION: String(revision),
	};
}

/**
 * Runs the owner's script with `/bin/sh -e -c` as the job's user in the project folder. Its output goes to `onLine`
 * line by line; it is stopped after ten minutes or when the job is cancelled (the whole process group, first with
 * SIGTERM and then with SIGKILL). The caller decides what a non-zero exit means.
 */
export function runHook(script: string, ctx: HookContext): Promise<HookResult> {
	return new Promise((resolve, reject) => {
		// the name after the script is how the process list knows a hook (`helper/proc-redact.ts`)
		const child = spawn("/bin/sh", ["-e", "-c", script, HOOK_ARGV0], {
			cwd: ctx.cwd,
			env: hookEnv(ctx.stack, ctx.revision),
			stdio: ["ignore", "pipe", "pipe"],
			detached: true,
		});
		let timedOut = false;
		let aborted = false;
		let exited = false;
		const stopGroup = (signal: NodeJS.Signals) => {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, signal);
			} catch {
				// already gone
			}
		};
		const stop = () => {
			stopGroup("SIGTERM");
			setTimeout(() => {
				if (!exited) stopGroup("SIGKILL");
			}, KILL_GRACE_MS).unref();
		};
		const timer = setTimeout(() => {
			timedOut = true;
			stop();
		}, ctx.timeoutMs ?? HOOK_TIMEOUT_MS);
		timer.unref();
		const onAbort = () => {
			aborted = true;
			stop();
		};
		if (ctx.signal?.aborted) onAbort();
		else ctx.signal?.addEventListener("abort", onAbort, { once: true });

		const lines = (stream: NodeJS.ReadableStream) => {
			const decoder = new StringDecoder("utf8");
			let rest = "";
			stream.on("data", (chunk: Buffer) => {
				const parts = (rest + decoder.write(chunk)).split(/\r?\n/);
				rest = parts.pop() ?? "";
				for (const part of parts) ctx.onLine(part);
			});
			stream.on("end", () => {
				rest += decoder.end();
				if (rest) ctx.onLine(rest);
				rest = "";
			});
		};
		lines(child.stdout);
		lines(child.stderr);
		child.once("error", (error) => {
			clearTimeout(timer);
			exited = true;
			reject(error);
		});
		child.once("close", (code) => {
			clearTimeout(timer);
			exited = true;
			ctx.signal?.removeEventListener("abort", onAbort);
			resolve({ code: timedOut || aborted ? null : code, timedOut, aborted });
		});
	});
}
