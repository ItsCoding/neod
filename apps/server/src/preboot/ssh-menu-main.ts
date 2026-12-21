import { spawn } from "node:child_process";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makePrivateDir } from "../statelock/header-backup.js";
import { connectOpener } from "./client.js";
import { readUnlockConf } from "./conf.js";
import { PB_IMAGE_DIR, PB_RUN } from "./paths.js";
import { restoreHeader } from "./restore-header.js";
import { runSshMenu } from "./ssh-menu.js";
import { mapperExists, runCryptsetup } from "./system.js";

// `node /neo-preboot/preboot/ssh-menu-main.js`, started by the wrapper /neo-preboot/ssh-menu that every authorized key of the unlock
// environment's dropbear forces. Wires the tested ssh menu to the real terminal, the opener's socket and cryptsetup.

const STASH = join(PB_RUN, "header.enc");

async function readStdin(maxBytes: number): Promise<Buffer | null> {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of process.stdin) {
		const b = chunk as Buffer;
		size += b.length;
		if (size > maxBytes) return null;
		chunks.push(b);
	}
	return Buffer.concat(chunks);
}

async function main(): Promise<number> {
	const conf = readUnlockConf(
		await readFile(join(PB_IMAGE_DIR, "conf.json"), "utf8"),
	);
	const tty = Object.assign(process.stdin, {
		write: (s: string) => process.stdout.write(s),
	}) as unknown as NodeJS.ReadableStream & NodeJS.WritableStream;
	return runSshMenu({
		env: process.env,
		tty,
		stdinIsTty: () => process.stdin.isTTY === true,
		readStdin,
		client: connectOpener(),
		out: (t) => process.stdout.write(t),
		err: (t) => process.stderr.write(t),
		stash: {
			save: (data) => writeFile(STASH, data, { mode: 0o600 }),
			load: () => readFile(STASH).catch(() => null),
			remove: async () => {
				await rm(STASH, { force: true });
			},
		},
		restore: (file, io) =>
			restoreHeader({
				device: conf.device,
				file,
				ask: io.ask,
				say: io.say,
				cryptsetup: (args) => runCryptsetup(args, ""),
				makeDir: () => makePrivateDir(PB_RUN),
				mapperExists: () => mapperExists(),
			}),
		execShell: () =>
			new Promise((resolve) => {
				const child = spawn("/bin/sh", [], { stdio: "inherit" });
				child.on("close", (code) => resolve(code ?? 0));
				child.on("error", () => resolve(1));
			}),
	});
}

main().then(
	(code) => process.exit(code),
	(e: Error) => {
		process.stderr.write(`neo-preboot: ${e.message}\n`);
		process.exit(1);
	},
);
