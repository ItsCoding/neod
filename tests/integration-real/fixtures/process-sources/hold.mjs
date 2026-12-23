// Holds something open and does nothing else.
//   node hold.mjs <path>          the file, open for reading
//   node hold.mjs --pread <path>  the same, after one pread() of the first 4 KiB (the position does not move)
//   node hold.mjs --dir <path>    the folder, open with opendir() and as the working directory
import { opendirSync, openSync, readSync } from "node:fs";
import { commands, say } from "./protocol.mjs";

const args = process.argv.slice(2);
const mode = args[0]?.startsWith("--") ? args.shift() : null;
const [path] = args;

let held;
if (mode === "--dir") {
	held = opendirSync(path);
	process.chdir(path);
} else {
	held = openSync(path, "r");
	if (mode === "--pread") readSync(held, Buffer.alloc(4096), 0, 4096, 0);
}
say({ event: "ready", pid: process.pid });
// `held` stays referenced, so that a folder handle is not closed by the garbage collector.
commands(() => say({ event: "holding", what: typeof held }));
