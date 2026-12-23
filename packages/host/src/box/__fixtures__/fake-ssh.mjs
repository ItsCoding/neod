// Stands in for `ssh` in the transport test: says what it was started with and what the key file looked like, then echoes lines.
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
const keyFile = argv[argv.indexOf("-i") + 1];
const knownHosts = argv
	.find((a) => a.startsWith("UserKnownHostsFile="))
	?.slice("UserKnownHostsFile=".length);
process.stdout.write(
	`${JSON.stringify({
		argv,
		keyMode: statSync(keyFile).mode & 0o777,
		dirMode: statSync(keyFile.replace(/\/id$/, "")).mode & 0o777,
		keyBytes: readFileSync(keyFile).length,
		knownHosts: readFileSync(knownHosts, "utf8"),
		env: Object.keys(process.env).sort(),
	})}\n`,
);
createInterface({ input: process.stdin }).on("line", (line) =>
	process.stdout.write(`echo:${line}\n`),
);
