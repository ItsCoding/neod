import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import { container } from "./helpers.js";

// neo-helper's socket as the server reaches it, for a test on this machine: a process in the container, running as the user
// named, is wired to the socket. For one operation at a time see `ask-helper.ts`; this one carries progress and long calls.

export const NODE = "/opt/neo/node/bin/node";
export const SOCKET = "/run/neo-helper/helper.sock";
export const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;

/** A duplex stream wired to the helper's socket by a process in the container running as `user`. */
export const relayAs = (user: string) => (): Duplex => {
	const child = spawn(
		"docker",
		["exec", "-i", "-u", user, container, NODE, "-e", RELAY, SOCKET],
		{ stdio: ["pipe", "pipe", "ignore"] },
	);
	const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
	stream.on("close", () => child.kill());
	return stream;
};

/** Without `timeoutMs` every operation waits as long as it declares itself. */
export const helperAs = (user: string, timeoutMs?: number): HelperClient =>
	createRealHelper({ connect: relayAs(user), timeoutMs });
