// Writes a file without fsync.
//   node writer.mjs <path> <mib>          opens <path>; on a line writes <mib> MiB, keeps the file open and stays alive
//   node writer.mjs --once <path> <mib>   writes <mib> MiB, closes the file, prints its own /proc stat line and ends
//   node writer.mjs --spawn <path> <mib>  on a line runs the --once form as a child process, waits for it (reaps it), stays alive
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { commands, say } from "./protocol.mjs";

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") ? args.shift() : null;
const [path, mib] = args;
const chunk = Buffer.alloc(1024 * 1024, 0x6e);

const write = (fd) => {
	for (let i = 0; i < Number(mib); i++)
		for (let done = 0; done < chunk.length; )
			done += writeSync(fd, chunk, done, chunk.length - done, null);
};

if (mode === "--once") {
	const fd = openSync(path, "w");
	write(fd);
	closeSync(fd);
	// Its page faults so far, for the parent's proof (there is no /proc where this runs outside Linux).
	try {
		process.stdout.write(readFileSync("/proc/self/stat", "utf8"));
	} catch {}
} else if (mode === "--spawn") {
	say({ event: "ready", pid: process.pid });
	commands(() => {
		const child = spawnSync(
			process.execPath,
			[fileURLToPath(import.meta.url), "--once", path, mib],
			{ encoding: "utf8" },
		);
		say({
			event: "done",
			status: child.status,
			childPid: child.pid,
			childStat: child.stdout,
			stderr: child.stderr,
		});
	});
} else {
	const fd = openSync(path, "w");
	say({ event: "ready", pid: process.pid, fd });
	commands(() => {
		write(fd);
		say({ event: "done", bytes: Number(mib) * chunk.length });
	});
}
