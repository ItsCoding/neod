import type { RemoteExit, RemoteProcess, TerminalDriver } from "@neo/host";
import { FILES, NeoError, sshTrouble } from "@neo/shared";
import {
	awaitHeader,
	type FilesExecutor,
	type HelperCall,
	HelperUnavailable,
	requestLine,
} from "./executor.js";
import {
	isSafeNodePath,
	type NodeProbe,
	PROBE_COMMAND,
	parseProbe,
	probeMessage,
} from "./node-lookup.js";
import type { HelperRequest } from "./protocol.js";
import { BOOTSTRAP, vmHelperPrelude } from "./vm-helper.js";

/** How long a machine's answer to "is there a Node" is believed when it was no. A yes is kept for the life of the server. */
const MISSING_TTL_MS = 5000;
/** A call (other than an upload, whose answer comes after the whole body) must be answered within this long. */
const HEADER_TIMEOUT_MS = 30_000;
const PROBE_TIMEOUT_MS = 20_000;
/** A line before the header (a login banner) may be this long. */
const NOISE_LIMIT = 64 * 1024;
/** The header line of an answer from a machine. The helper cuts a listing at 3 MiB of JSON (`LIST_MAX_BYTES`), so 4 MiB is room for the rest of the header; the check is made per piece, so a header can be one chunk longer. */
const HEADER_LIMIT = 4 * 1024 * 1024;
/** Objects and arrays in it: a listing has one or two per entry (the entry and its link), at most 20 000 entries. */
const STRUCTURAL_LIMIT = 3 * FILES.LIST_MAX_ENTRIES + 64;
/** The first line of the machine's standard error, printable and cut. */
const firstLine = (text: string) =>
	text
		.trim()
		.split(/\r?\n/)[0]
		?.replace(/[^\x20-\x7e]/g, "?")
		.slice(0, 200) ?? "";

export interface SshExecutorOptions {
	/** The terminal driver of the host (it holds the ssh account, the vault's key and the pinned host keys). */
	driver: () => Pick<TerminalDriver, "spawnRemote"> | undefined;
	/** The terminal target: the machine's name. */
	target: string;
	/** Epoch ms; the system clock by default. */
	clock?: () => number;
	headerTimeoutMs?: number;
	probeTimeoutMs?: number;
}

export interface SshExecutor extends FilesExecutor {
	/**
	 * Whether the machine can run the helper (asks once, then remembers; a "no" is asked again after a short while).
	 * `fresh` asks the machine again whatever is remembered; calls that run at once ask once.
	 */
	probe(options?: { fresh?: boolean }): Promise<NodeProbe>;
}

/**
 * What the owner is told when ssh could not be started and neod has no sentence of its own for it: no path, no key.
 * `why` only picks the sentence: a vault that is off has a command of its own, anything else is this server's.
 */
const notStarted = (machine: string, why = "") =>
	/ssh key vault is (disabled|off)/i.test(why)
		? `The ssh key vault is off, so neod cannot sign in to ${machine}. Run "sudo neo secrets init" on the server.`
		: `neod could not start ssh on this server, so ${machine} was not asked. Check that the ssh key vault has a default key (Settings > Keys & tokens) and that the server's temporary folder can be written.`;

/**
 * A refusal of the driver (a machine that is stopped, no ssh key) as the "cannot be reached" of the file service. It comes
 * before ssh runs, so it is neod's own. An error that is not neod's may name a path or a key file: it is not repeated.
 */
function unavailable(error: unknown, machine: string): HelperUnavailable {
	const sentence =
		error instanceof NeoError
			? error.message
			: notStarted(machine, error instanceof Error ? error.message : "");
	return new HelperUnavailable(sentence, { own: sentence });
}

/** ssh's words when the other side does not take the key it was offered. */
export const KEY_REFUSED = /Permission denied \([^)]*publickey/;

/**
 * A failure of ssh itself, in neod's words: never ssh's line, which the machine can choose. `own` where it is not the
 * machine's silence (ssh never ran, or it answered and neod was turned away); `cause` tells which it was.
 */
function sshFailed(
	machine: string,
	{ code, stderr }: RemoteExit,
	failure: Error,
): HelperUnavailable {
	const said = (sentence: string) =>
		new HelperUnavailable(sentence, { cause: failure, own: sentence });
	// without an exit code ssh never ran
	if (code === null) return said(notStarted(machine));
	// neod's own sentence about a changed host key
	if (failure instanceof NeoError && failure.code === "CONFLICT")
		return said(failure.message);
	if (KEY_REFUSED.test(failure.message))
		return said(
			`${machine} refuses neod's key. Set up terminal access again (Machines > ${machine} > Terminal access)`,
		);
	// what kind of trouble it was, in neod's words; the advice fits the kind
	const trouble = sshTrouble(`${stderr}\n${failure.message}`);
	if (!trouble) {
		// the cause is nowhere else: the first line, printable and cut, for the journal alone (a key sign-in: nothing of
		// neod's is secret in it)
		console.warn(
			`ssh to machine ${machine} failed (exit ${code}): ${firstLine(stderr) || firstLine(failure.message)}`,
		);
		return new HelperUnavailable(
			`neod cannot reach ${machine} over ssh. Check that it runs and that its ssh server is on`,
			{ cause: failure },
		);
	}
	const { reason, advice } = trouble;
	return new HelperUnavailable(
		`neod cannot reach ${machine} over ssh: ${reason}. ${advice}`,
		{
			cause: failure,
			why: `${reason[0]?.toUpperCase()}${reason.slice(1)}. ${advice}`,
		},
	);
}

/** What a helper that ended without an answer said, as one sentence. */
function lastWordsOf(
	machine: string,
	node: string,
	exit: RemoteExit | undefined,
): string {
	if (!exit) return "";
	const line = firstLine(exit.stderr);
	if (exit.code === 127 || exit.code === 126) {
		return `Node.js is not installed in ${machine} any more (${node} cannot be started); open Files again to look for it`;
	}
	if (line.startsWith("neo-files:"))
		return `${machine}: ${line.slice(10).trim()}`;
	return line === "" ? "" : `The file helper in ${machine} stopped: ${line}`;
}

/**
 * Runs the file helper in a machine over the machine's terminal ssh account (`TerminalDriver.spawnRemote`): the same
 * account, key and pinned host key as its terminal sessions, one ssh connection per call. The helper is the one the host
 * uses, sent to `node` on the machine at every call (see vm-helper.ts), so the operations behave the same. The command
 * line contains no client input at all: the request, with the paths, travels as JSON on standard input.
 */
export function createSshExecutor(options: SshExecutorOptions): SshExecutor {
	const clock = options.clock ?? Date.now;
	const headerTimeoutMs = options.headerTimeoutMs ?? HEADER_TIMEOUT_MS;
	const probeTimeoutMs = options.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
	const machine = options.target;
	let known: { probe: NodeProbe; at: number } | undefined;
	let asking: Promise<NodeProbe> | undefined;

	const spawn = async (command: string[]): Promise<RemoteProcess> => {
		const driver = options.driver();
		if (!driver?.spawnRemote) {
			const cannot =
				"This server cannot open files in machines (its terminal driver cannot run commands there)";
			throw new HelperUnavailable(cannot, { own: cannot });
		}
		try {
			return await driver.spawnRemote({ target: options.target, command });
		} catch (error) {
			throw unavailable(error, machine);
		}
	};

	async function ask(): Promise<NodeProbe> {
		const remote = await spawn(PROBE_COMMAND);
		const chunks: Buffer[] = [];
		// Its answer is what it printed up to the end of its output, which can come after the exit is known.
		const printed = new Promise<void>((resolve) => {
			remote.stdout.on("data", (chunk: Buffer) => {
				if (chunks.length < 64) chunks.push(chunk);
			});
			remote.stdout.once("end", resolve);
			remote.stdout.once("close", resolve);
			remote.stdout.once("error", () => resolve());
		});
		remote.stdin.end();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const exit = await Promise.race([
			remote.exited.then(async (done) => {
				await printed;
				return done;
			}),
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => {
					remote.kill();
					resolve(undefined);
				}, probeTimeoutMs);
			}),
		]);
		clearTimeout(timer);
		if (!exit) {
			throw new HelperUnavailable(`${machine} did not answer in time`);
		}
		if (exit.failure) throw sshFailed(machine, exit, exit.failure);
		return parseProbe(Buffer.concat(chunks).toString("utf8"));
	}

	const probe = (options?: { fresh?: boolean }): Promise<NodeProbe> => {
		if (!options?.fresh) {
			if (known?.probe.ok) return Promise.resolve(known.probe);
			if (known && clock() - known.at < MISSING_TTL_MS) {
				return Promise.resolve(known.probe);
			}
		}
		asking ??= ask()
			.then((result) => {
				known = { probe: result, at: clock() };
				return result;
			})
			.finally(() => {
				asking = undefined;
			});
		return asking;
	};

	return {
		probe,
		async start(request: HelperRequest): Promise<HelperCall> {
			const verdict = await probe();
			if (!verdict.ok) {
				throw new HelperUnavailable(probeMessage(machine, verdict));
			}
			const prelude = await vmHelperPrelude();
			// The program is run by the absolute path the probe found (the machine's words are checked again here): the
			// ssh command is not a login shell, so a `node` of nvm is not on its PATH.
			const node = verdict.path;
			if (node === undefined || !isSafeNodePath(node)) {
				throw new HelperUnavailable(
					`${machine} gave a path for Node.js that cannot be used`,
				);
			}
			const remote = await spawn([node, "-e", BOOTSTRAP]);
			let last: RemoteExit | undefined;
			const exited = remote.exited.then((exit) => {
				last = exit;
				// The machine lost its node since the probe: ask again next time.
				if (exit.code === 127 || exit.code === 126) known = undefined;
				return exit.code;
			});
			// The helper's modules, then the request (JSON, with the paths), then the request's body from the caller.
			remote.stdin.write(prelude);
			remote.stdin.write(requestLine(request));
			const header = awaitHeader(
				remote.stdout,
				() => lastWordsOf(machine, node, last),
				undefined,
				remote.exited,
				// A machine's helper is not trusted: a banner of a few KiB is plenty, and a header is bounded in size and in objects.
				{
					noise: NOISE_LIMIT,
					header: HEADER_LIMIT,
					structural: STRUCTURAL_LIMIT,
				},
			).catch((error) => {
				throw last?.failure ? sshFailed(machine, last, last.failure) : error;
			});
			// A garbled or oversize answer ends the connection at once; nothing keeps reading it.
			header.catch(() => remote.kill());
			// An upload is answered after its body is in; everything else must be answered soon.
			if (request.op !== "upload") {
				const timer = setTimeout(() => remote.kill(), headerTimeoutMs);
				timer.unref();
				const clear = () => clearTimeout(timer);
				header.then(clear, clear);
			}
			return {
				header,
				body: remote.stdout,
				stdin: remote.stdin,
				// The helper sees its input end before the announced size (or the hang-up) and removes its temporary file.
				abort: () => remote.kill(),
				exited,
			};
		},
	};
}
