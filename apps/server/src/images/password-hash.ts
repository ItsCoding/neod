import { spawn } from "node:child_process";
import { NeoError } from "@neo/shared";

const HASH = /^\$6\$[./A-Za-z0-9]{8,16}\$[./A-Za-z0-9]{86}$/;
const FAILED = "The password could not be prepared for the new system";

/**
 * The password as `/etc/shadow` holds it (SHA-512 crypt with a salt of chance), made by `openssl`, which every neod host has. The text goes
 * in on stdin: it is in no argument, which every user of the host could read. No error says anything about it.
 */
export function hashPassword(password: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const failed = () => reject(new NeoError("INTERNAL", FAILED));
		const child = spawn("openssl", ["passwd", "-6", "-stdin"], {
			stdio: ["pipe", "pipe", "ignore"],
			timeout: 10_000,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LC_ALL: "C" },
		});
		let out = "";
		child.stdout.on("data", (chunk: Buffer) => {
			if (out.length < 1000) out += chunk.toString("latin1");
		});
		child.on("error", failed);
		// openssl that ends before it has read everything
		child.stdin.on("error", () => {});
		child.on("close", (code) => {
			const hash = out.trim();
			if (code === 0 && HASH.test(hash)) resolve(hash);
			else failed();
		});
		child.stdin.end(`${password}\n`);
	});
}
