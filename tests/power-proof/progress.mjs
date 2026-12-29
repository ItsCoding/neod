// A process of its own beside the cases, which block while they wait for the guest: once a minute it writes to the job's log which case is on, for
// how long, and what the guests are doing, so that a hang can be told from slow work.
//   node tests/power-proof/progress.mjs <state file>

import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { IMAGES } from "./vm.mjs";

const EVERY_MS = 60_000;

/** `/run/proof-progress.log` is what a long command of a case says meanwhile (encrypted.mjs, move.sh). */
const LOOK = `echo "up $(cut -d' ' -f1 /proc/uptime) s, load $(cut -d' ' -f1-3 /proc/loadavg), $(df -h --output=avail / | tail -n 1 | tr -d ' ') free"
ps -eo pcpu,etime,args --sort=-pcpu --no-headers | grep -v 'ps -eo' | head -n 3 | cut -c1-150
systemctl list-jobs --no-legend | head -n 4
tail -c 400 /run/proof-progress.log 2>/dev/null | tr '\\r' '\\n' | tail -n 3
journalctl -b --no-pager -o short -n 200 | grep -v 'sshd\\|sudo\\|pam_unix\\|incoming request\\|request completed\\|session' | tail -n 4 | cut -c1-200`;

/** The end of a file that may be long. */
function tail(file, bytes = 2000) {
	try {
		const { size } = statSync(file);
		const buffer = Buffer.alloc(Math.min(size, bytes));
		const fd = openSync(file, "r");
		readSync(fd, buffer, 0, buffer.length, size - buffer.length);
		closeSync(fd);
		return buffer.toString("utf8").trimEnd().split("\n").slice(-3);
	} catch {
		return [];
	}
}

function guest({ port, console: file }) {
	const r = spawnSync(
		"ssh",
		[
			...["-i", join(IMAGES, "ssh_key"), "-p", String(port)],
			...["-o", "StrictHostKeyChecking=no", "-o", "BatchMode=yes"],
			...["-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"],
			...["-o", "ConnectTimeout=5", "user@127.0.0.1", "sudo bash -s"],
		],
		{ encoding: "utf8", input: LOOK, timeout: 20_000 },
	);
	return r.status === 0
		? r.stdout.trimEnd().split("\n")
		: ["no ssh; its console says:", ...tail(file)];
}

const parent = process.ppid;
setInterval(() => {
	// the cases are over, however they ended
	if (process.ppid !== parent) process.exit();
	let state;
	try {
		state = JSON.parse(readFileSync(process.argv[2], "utf8"));
	} catch {
		return;
	}
	const { id, from, limitS, vms } = state;
	const lines = [
		`[progress] ${id}, for ${Math.round((Date.now() - from) / 1000)} of ${limitS} s`,
		...vms.flatMap((vm) => [
			`  ${vm.name}:`,
			...guest(vm).map((l) => `    ${l}`),
		]),
	];
	console.log(lines.join("\n"));
}, EVERY_MS);
