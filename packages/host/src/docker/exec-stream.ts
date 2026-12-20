import { NeoError } from "@neo/shared";
import type { ExecStreamSpec } from "../ports.js";
import type { DockerCli } from "./cli.js";
import { refusal } from "./exec.js";
import { assertDockerId } from "./ids.js";

/** How much of a command's standard error is kept by default. */
const STDERR_DEFAULT = 8 * 1024;
/** After the client has exited the pipes may still hold the last bytes: this long is waited for them. */
const END_GRACE_MS = 2000;

/**
 * `docker exec` with streams (see `ExecStreamSpec`). No timeout of its own: a dump of a large database takes as long as it takes;
 * the caller's signal ends it. The argv is a program and its arguments (never a shell line built here); `docker exec` inherits the
 * container's own environment, which is where a command that needs a credential reads it.
 */
export async function dockerExecStream(
	cli: DockerCli,
	spec: ExecStreamSpec,
): Promise<{ code: number | null; stderr: string }> {
	assertDockerId(spec.container);
	if (spec.argv.length === 0 || spec.argv.some((a) => typeof a !== "string"))
		throw new NeoError("INVALID", "a command is required");
	if (spec.argv.some((a) => a.includes("\0")))
		throw new NeoError("INVALID", "an argument contains NUL");
	const child = cli.open(
		["exec", ...(spec.stdin ? ["-i"] : []), spec.container, ...spec.argv],
		spec.stdin ? { stdin: true } : {},
	);
	const keep = Math.max(1, spec.stderrMaxBytes ?? STDERR_DEFAULT);
	let stderr = Buffer.alloc(0);
	const ended: Promise<void>[] = [];
	const follow = (stream: NodeJS.ReadableStream | undefined) =>
		new Promise<void>((resolve) => {
			if (!stream) return resolve();
			stream.on("end", resolve);
			stream.on("close", resolve);
			stream.on("error", () => resolve());
		});
	if (spec.stdout) {
		// the caller ends its own stream after this call; here nothing of the output is dropped
		child.stdout.pipe(spec.stdout, { end: false });
		spec.stdout.on("error", () => child.kill());
	} else child.stdout.resume();
	ended.push(follow(child.stdout));
	child.stderr?.on("data", (chunk: Buffer | string) => {
		const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
		stderr = Buffer.concat([stderr, buffer]);
		if (stderr.length > keep) stderr = stderr.subarray(stderr.length - keep);
	});
	ended.push(follow(child.stderr));
	if (spec.stdin && child.stdin) {
		// a command that ends before its input is read closes the pipe: that is its exit code's business, not an error here
		child.stdin.on("error", () => {});
		spec.stdin.on("error", () => child.kill());
		// an input that is closed before its end would leave the command waiting for ever
		spec.stdin.on("close", () => {
			if (
				!(spec.stdin as { readableEnded?: boolean } | undefined)?.readableEnded
			)
				child.kill();
		});
		spec.stdin.pipe(child.stdin);
	}
	return new Promise((resolve, reject) => {
		let aborted = false;
		const onAbort = () => {
			aborted = true;
			child.kill();
		};
		if (spec.signal?.aborted) onAbort();
		else spec.signal?.addEventListener("abort", onAbort, { once: true });
		child.onExit((code) => {
			spec.signal?.removeEventListener("abort", onAbort);
			const grace = new Promise<void>((done) => {
				setTimeout(done, END_GRACE_MS).unref();
			});
			void Promise.race([Promise.all(ended).then(() => {}), grace]).then(() => {
				const text = stderr.toString("utf8");
				if (aborted) return resolve({ code: null, stderr: text });
				if (code === null)
					return reject(
						new NeoError(
							"UNAVAILABLE",
							"could not run docker (is it installed?)",
						),
					);
				if (code === 1 || code === 126 || code === 127) {
					const failure = refusal(text);
					if (failure) return reject(failure);
				}
				resolve({ code, stderr: text });
			});
		});
	});
}
