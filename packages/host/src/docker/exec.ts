import { NeoError } from "@neo/shared";
import type { ExecResult, ExecSpec } from "../ports.js";
import type { DockerCli } from "./cli.js";
import { dockerError, firstErrorLine } from "./errors.js";
import { assertDockerId } from "./ids.js";

/** How long after the timeout the `docker exec` client is killed when the command did not end by itself. */
export const EXEC_CLIENT_GRACE_MS = 3000;

/**
 * Runs inside the container: the first argument is the timeout in seconds, the rest the command.
 *
 * With `setsid` (busybox and util-linux both have it) the command is started in a session of its own, so that its process group is
 * its own; a timer in the background kills that whole group (`kill -KILL -- -<pid>`) when the time is up, so what the command
 * started (`npm` and the `node` it runs, a test runner and its workers) does not keep running after the call answered "killed".
 * `wait` brings back the command's own exit code (137 when the timer killed it). Without `setsid` the command runs as it is,
 * under `timeout -s KILL` when there is one (it kills the command itself and, on busybox, not what it started), else plain:
 * the `docker exec` client is killed instead (3 s after the timeout), which does not stop the command.
 *
 * The timer's output goes to /dev/null: a process that holds the pipes of the exec would keep the call from ending.
 */
const WRAPPER = [
	"t=$1; shift",
	"if command -v setsid >/dev/null 2>&1; then",
	'  setsid "$@" &',
	"  p=$!",
	'  ( sleep "$t"; kill -KILL -- "-$p" ) >/dev/null 2>&1 &',
	"  k=$!",
	'  wait "$p"; c=$?',
	'  pkill -P "$k" >/dev/null 2>&1; kill "$k" >/dev/null 2>&1',
	'  exit "$c"',
	'elif command -v timeout >/dev/null 2>&1; then exec timeout -s KILL "$t" "$@"',
	'else exec "$@"; fi',
].join("\n");

/** The first `maxBytes` of a stream; what comes after is counted out and dropped. */
function capture(stream: NodeJS.ReadableStream | undefined, maxBytes: number) {
	const chunks: Buffer[] = [];
	let size = 0;
	let truncated = false;
	const done = new Promise<void>((resolve) => {
		if (!stream) return resolve();
		stream.on("data", (chunk: Buffer | string) => {
			const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
			const room = maxBytes - size;
			if (room <= 0) {
				if (buffer.length > 0) truncated = true;
				return;
			}
			if (buffer.length > room) truncated = true;
			const piece = buffer.subarray(0, room);
			chunks.push(piece);
			size += piece.length;
		});
		stream.on("end", resolve);
		stream.on("close", resolve);
		stream.on("error", () => resolve());
	});
	return {
		done,
		text: () => Buffer.concat(chunks).toString("utf8"),
		truncated: () => truncated,
	};
}

/** A refusal of `docker exec` itself (not of the command): the text starts with the daemon's or the runtime's own line. */
export function refusal(stderr: string): NeoError | null {
	const text = stderr.trim();
	if (/^Error response from daemon:/i.test(text)) {
		if (/is not running|is paused|is restarting/i.test(text))
			return new NeoError("CONFLICT", firstErrorLine(text));
		return dockerError(text);
	}
	if (/^OCI runtime exec failed/i.test(text))
		return new NeoError("INVALID", firstErrorLine(text));
	if (
		/^(Cannot connect to the Docker daemon|permission denied while trying to connect)/i.test(
			text,
		)
	)
		return dockerError(text);
	return null;
}

export async function dockerExec(
	cli: DockerCli,
	spec: ExecSpec,
): Promise<ExecResult> {
	assertDockerId(spec.container);
	if (spec.argv.length === 0 || spec.argv.some((a) => typeof a !== "string"))
		throw new NeoError("INVALID", "a command is required");
	if (
		spec.workdir !== undefined &&
		(!spec.workdir.startsWith("/") || /[\0\n\r]/.test(spec.workdir))
	)
		throw new NeoError(
			"INVALID",
			"the working directory must be an absolute path",
		);
	const seconds = Math.max(1, Math.ceil(spec.timeoutMs / 1000));
	const child = cli.open([
		"exec",
		...(spec.workdir !== undefined ? ["--workdir", spec.workdir] : []),
		spec.container,
		"sh",
		"-c",
		WRAPPER,
		"sh",
		String(seconds),
		...spec.argv,
	]);
	const out = capture(child.stdout, spec.maxBytes);
	const err = capture(child.stderr, spec.maxBytes);
	const started = Date.now();
	return new Promise<ExecResult>((resolve, reject) => {
		let clientKilled = false;
		const timer = setTimeout(() => {
			clientKilled = true;
			child.kill();
		}, spec.timeoutMs + EXEC_CLIENT_GRACE_MS);
		child.onExit((code) => {
			clearTimeout(timer);
			// the pipes may still hold the last bytes; a command that left a child holding them open must not hold us
			const grace = new Promise<void>((done) => setTimeout(done, 1000));
			void Promise.race([
				Promise.all([out.done, err.done]).then(() => {}),
				grace,
			]).then(() => {
				const stderr = err.text();
				if (code === null && !clientKilled)
					return reject(
						new NeoError(
							"UNAVAILABLE",
							"could not run docker (is it installed?)",
						),
					);
				if (!clientKilled && (code === 1 || code === 126 || code === 127)) {
					const failure = refusal(stderr);
					if (failure) return reject(failure);
				}
				const killedByTimeout =
					!clientKilled &&
					(code === 137 || code === 124) &&
					Date.now() - started >= spec.timeoutMs;
				resolve({
					code: clientKilled ? null : code,
					stdout: out.text(),
					stderr,
					truncated: { stdout: out.truncated(), stderr: err.truncated() },
					timedOut: clientKilled || killedByTimeout,
				});
			});
		});
	});
}
