import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { startPageServer } from "./page-server.js";
import { createPairClient } from "./pair-client.js";
import { PB_IMAGE_DIR } from "./paths.js";

// `node page-main.js <address> <unlock|set-password>`, started by the root unlock program (page-supervisor.ts) with a connected socket pair
// as fd 3. Reads the TLS pair, binds <address>:443 as root, then drops to uid/gid 65534 (numeric: the initramfs has no user names) and
// serves the lock page. Everything it forwards goes over fd 3 to the opener; it has no other way to the disk.

const NOBODY = 65534;

function main(): void {
	const address = process.argv[2];
	const mode = process.argv[3] === "set-password" ? "set-password" : "unlock";
	if (!address) {
		process.stderr.write("usage: page-main.js <address> <mode>\n");
		process.exit(2);
	}
	const tls = {
		cert: readFileSync(`${PB_IMAGE_DIR}/tls/cert.pem`),
		key: readFileSync(`${PB_IMAGE_DIR}/tls/key.pem`),
	};
	const pair = createPairClient(
		new Socket({ fd: 3, readable: true, writable: true }),
	);
	const log = (line: string) =>
		process.stderr.write(`page ${address}: ${line}\n`);
	startPageServer({
		mode,
		address,
		tls,
		forward: (req) => pair.forward(req),
		status: () => pair.status(),
		setPassword: async (password, source, code) => {
			const r = await pair.setPassword({ secret: password, source, code });
			return {
				ok: r.result === "opened",
				busy: r.result === "busy",
				wrong: r.result === "wrong",
				...(r.result === "rate-limited" && {
					retryAfterS: r.retryAfterS ?? 60,
				}),
				...(r.reason !== undefined && { reason: r.reason }),
				...(r.restart === true && { restart: true }),
			};
		},
		now: () => Date.now(),
		log,
		dropPrivileges: () => {
			process.setgroups?.([]);
			process.setgid?.(NOBODY);
			process.setuid?.(NOBODY);
			if (process.getuid?.() !== NOBODY || process.getgid?.() !== NOBODY) {
				log("could not drop privileges; ending");
				process.exit(1);
			}
		},
		onError: () => process.exit(1),
	});
	process.on("SIGTERM", () => process.exit(0));
}

main();
