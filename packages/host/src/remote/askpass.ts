// The askpass of a saved password (design D5b), started by `bin/neo-ssh-askpass` as a child of the ssh that asks. It passes ssh's
// question to neod over the connection's socket and writes the answer to its standard output, nowhere else. Without an answer it
// ends the ssh that asked: ssh takes a failed askpass for an empty password and would send it. Node's own modules only, and
// nothing is ever written to standard error (that is ssh's, and in a session the terminal).
import { writeSync } from "node:fs";
import { connect } from "node:net";

const ANSWER_WAIT_MS = 10_000;
/** The ssh that asks. */
const asker = process.ppid;

function refuse(): never {
	try {
		// only while it is still there: an orphan's new parent is not the one that asked
		if (asker > 1 && process.ppid === asker) process.kill(asker, "SIGKILL");
	} catch {
		// it is gone already
	}
	process.exit(1);
}

process.on("uncaughtException", refuse);
process.on("unhandledRejection", refuse);
for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const)
	process.on(signal, refuse);

const path = process.env.NEO_ASKPASS_SOCKET;
const prompt = process.argv[2];
if (!path || prompt === undefined) refuse();

setTimeout(refuse, ANSWER_WAIT_MS);
const socket = connect(path, () => {
	socket.write(
		`${JSON.stringify({ prompt, pid: process.pid, ppid: asker })}\n`,
	);
});
let received = "";
socket.setEncoding("utf8");
socket.on("data", (chunk: string) => {
	received += chunk;
	const end = received.indexOf("\n");
	if (end < 0) return;
	const { answer } = JSON.parse(received.slice(0, end)) as { answer?: unknown };
	if (typeof answer !== "string") refuse();
	const bytes = Buffer.from(answer, "utf8");
	for (let at = 0; at < bytes.length; ) at += writeSync(1, bytes, at);
	process.exit(0);
});
socket.on("error", refuse);
socket.on("close", refuse);
