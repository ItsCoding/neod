import { NeoError } from "@neo/shared";
import type { SpawnStream, VmDriver, VolumeStream } from "../ports.js";
import { virshError } from "./errors.js";
import { poolOf, volumeOf } from "./storage.js";
import { VIRSH_URI, type Virsh } from "./virsh.js";

// Volumes streamed through virsh over a pipe: `vol-download --file /dev/stdout` and `vol-upload --file /dev/stdin`.
// libvirt stays the only reader and writer of pool files (the neo user cannot open them); the bytes pass through the
// virsh child's pipes. A pipe cannot seek, so neither command gets `--sparse`.

type Methods = Pick<VmDriver, "readVolume" | "writeVolume" | "volumeLength">;

const STDERR_CAP = 4096;
/** How long the exit waits for the last bytes of stderr, so the error text is complete. */
const STDERR_GRACE_MS = 500;

export interface VolumeStreamDeps {
	/** Starts `virsh -c qemu:///system <args>` with a pipe on the side the caller needs. */
	virshSpawn: SpawnStream;
	virsh: Virsh;
}

function start(
	virshSpawn: SpawnStream,
	args: string[],
	side: "stdout" | "stdin",
): VolumeStream {
	// `-q` matters: libvirt 11.3's virsh prints one "\n" to stdout after a `vol-download --file /dev/stdout` (found on the dev
	// target: 4194305 bytes for a 4 MiB volume), which would be one byte too many in the stream. The byte count that the
	// streaming code checks is what would catch any other such surprise.
	const child = virshSpawn("virsh", ["-q", "-c", VIRSH_URI, ...args], {
		stderr: true,
		stdin: side === "stdin",
	});
	let killed = false;
	let stderr = "";
	const stderrEnded = new Promise<void>((resolve) => {
		const stream = child.stderr;
		if (!stream) return resolve();
		stream.on("data", (chunk: Buffer | string) => {
			if (stderr.length < STDERR_CAP)
				stderr = (stderr + chunk.toString()).slice(0, STDERR_CAP);
		});
		stream.once("end", resolve);
		stream.once("close", resolve);
		stream.once("error", () => resolve());
	});
	// The program may be gone before the caller writes the last bytes: that is `done`'s business, not an unhandled error.
	child.stdin?.on("error", () => {});
	const done = new Promise<void>((resolve, reject) => {
		child.onExit((code) => {
			const settle = () => {
				if (killed)
					reject(new NeoError("UNAVAILABLE", "The disk transfer was stopped"));
				else if (code === 0) resolve();
				else reject(virshError(stderr));
			};
			Promise.race([
				stderrEnded,
				new Promise<void>((r) => setTimeout(r, STDERR_GRACE_MS)),
			]).then(settle, settle);
		});
	});
	// A caller that only cares about the bytes must not crash the process with an unhandled rejection.
	done.catch(() => {});
	return {
		...(side === "stdout" ? { stdout: child.stdout } : {}),
		...(side === "stdin" && child.stdin ? { stdin: child.stdin } : {}),
		done,
		kill() {
			killed = true;
			child.kill();
		},
	};
}

export function createVolumeStream(deps: VolumeStreamDeps): Methods {
	return {
		readVolume(pool, name) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			return start(
				deps.virshSpawn,
				["vol-download", "--pool", p, "--vol", volume, "--file", "/dev/stdout"],
				"stdout",
			);
		},

		writeVolume(pool, name) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			return start(
				deps.virshSpawn,
				["vol-upload", "--pool", p, "--vol", volume, "--file", "/dev/stdin"],
				"stdin",
			);
		},

		async volumeLength(pool, name) {
			const p = poolOf(pool);
			const volume = volumeOf(name);
			// A volume written behind libvirt's back (or by a stream) is only known after a refresh.
			await deps.virsh.run(["pool-refresh", "--pool", p]);
			const out = await deps.virsh.run([
				"vol-info",
				"--pool",
				p,
				"--vol",
				volume,
				"--bytes",
				"--physical",
			]);
			const match = /^Physical:\s+(\d+)/m.exec(out);
			if (!match?.[1])
				throw new NeoError(
					"INTERNAL",
					"libvirt did not report the length of the volume",
				);
			return Number(match[1]);
		},
	};
}
