// node reader.mjs <path>: opens <path>; on each line reads it to the end with read() (so the position moves) and keeps it
// open. From the second line on it opens the file anew first, to read it from the start again.
import { closeSync, openSync, readSync } from "node:fs";
import { commands, say } from "./protocol.mjs";

const [path] = process.argv.slice(2);
const buffer = Buffer.alloc(1024 * 1024);
let fd = openSync(path, "r");
let used = false;

say({ event: "ready", pid: process.pid, fd });
commands(() => {
	if (used) {
		closeSync(fd);
		fd = openSync(path, "r");
	}
	used = true;
	let bytes = 0;
	for (let n = -1; n !== 0; ) {
		n = readSync(fd, buffer, 0, buffer.length, null);
		bytes += n;
	}
	say({ event: "done", bytes, fd });
});
