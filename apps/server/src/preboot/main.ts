import { closeSync, openSync, readFileSync, writeSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { isatty, ReadStream } from "node:tty";
import { connectOpener } from "./client.js";
import { readUnlockConf } from "./conf.js";
import { runConsolePrompt, runSetPasswordPrompt } from "./console.js";
import { finishAfterOpen } from "./finish.js";
import { startOpener } from "./opener.js";
import { createPageSupervisor, spawnPageChild } from "./page-supervisor.js";
import {
	appendAttempt,
	isLuks,
	isReencrypting,
	mapperExists,
	readCodeHash,
	readMode,
	runCryptsetup,
	runInplaceEncrypt,
	writeOpened,
	writeResumeKey,
} from "./system.js";

// `node /neo-preboot/preboot/main.js /neo-preboot/conf.json`, run by scripts/local-top/neo-preboot in the foreground until the volume is open:
// starts the opener (the one process that runs `cryptsetup open`) and the console prompt on /dev/console. Exits 0 once the volume is open;
// any other end makes the boot script start it again. The lock page and the ssh menu are other processes that talk to the opener.

const DEVICE_WAIT_S = 180;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForDevice(device: string): Promise<boolean> {
	for (let i = 0; i < DEVICE_WAIT_S; i++) {
		try {
			if ((await stat(device)).isBlockDevice()) return true;
		} catch {
			// not there yet: udev may still be working
		}
		await sleep(1000);
	}
	return false;
}

/** /dev/console as a stream the line reader can use: no echo is the reader's business, writes go straight to the fd. */
function openConsole(path = "/dev/console") {
	let fd: number;
	try {
		fd = openSync(path, "r+");
	} catch {
		return null;
	}
	if (!isatty(fd)) {
		closeSync(fd);
		return null;
	}
	const tty = new ReadStream(fd);
	return Object.assign(tty, {
		write: (s: string) => {
			try {
				writeSync(fd, s);
			} catch {
				// the console went away: nothing to show it to
			}
			return true;
		},
	}) as unknown as ReadStream & NodeJS.WritableStream;
}

async function main(): Promise<number> {
	const confPath = process.argv[2];
	if (!confPath) {
		process.stderr.write("usage: main.js <conf.json>\n");
		return 2;
	}
	const conf = readUnlockConf(await readFile(confPath, "utf8"));
	if (!(await waitForDevice(conf.device))) {
		process.stderr.write(
			"neo-preboot: the encrypted partition did not appear\n",
		);
		return 1;
	}
	// An in-place host whose partition is not encrypted (yet): either the boot script found it waiting for its password (set-password mode), or
	// there is nothing to unlock and the system starts as it is (a request that was refused, or never reached). A LUKS partition is always unlocked.
	let mode: "unlock" | "set-password" = "unlock";
	if (conf.layout === "inplace" && (await isLuks(conf.device)) === false) {
		if ((await readMode()) !== "set-password") {
			process.stderr.write(
				"neo-preboot: this disk is not encrypted: nothing to unlock, the system starts as it is\n",
			);
			return 0;
		}
		mode = "set-password";
	}
	const stop = new AbortController();
	const started = startOpener({
		device: conf.device,
		mapper: conf.mapper,
		mode,
		// set-password: the page and ssh need the one-time code of the request (the boot script left its hash); the console does not
		codeHash: mode === "set-password" ? await readCodeHash() : null,
		setPassword: async (password) => {
			const outcome = await runInplaceEncrypt(password);
			if (outcome === "ok") return true;
			// The program ends (after the answer is out). `refused`: the script wrote the reason to the step record and the disk is plain, so the program
			// ends 0 and the boot goes on as it was: it never asks for a password again and again. `unlock`: the partition is LUKS, cannot be read, or the
			// script ended without an answer of its own (a signal, an unknown exit code), so the boot script starts the program again and it decides from
			// the disk: unlock a LUKS partition, ask again while the mode file stands, never boot plain on a disk that has a header.
			setTimeout(() => {
				pages.close();
				stop.abort();
				process.exit(outcome === "unlock" ? 1 : 0);
			}, 3000);
			return outcome === "unlock" ? "restart" : false;
		},
		cryptsetup: (args, stdin) => runCryptsetup(args, stdin),
		appendAttempt: (line) => appendAttempt(line),
		now: () => Date.now(),
		isReencrypting: () => isReencrypting(conf.device),
		writeResumeKey: (secret) => writeResumeKey(secret),
		writeOpened: (info) => writeOpened(info),
		mapperExists: () => mapperExists(),
		global: { max: 20, windowMs: 900_000 },
		log: (line) => process.stderr.write(`neo-preboot: ${line}\n`),
	});
	const pages = createPageSupervisor({
		interfaces: () => networkInterfaces(),
		routeText: () => readFileSync("/proc/net/route", "utf8"),
		mode,
		spawnChild: spawnPageChild,
		attach: (stream) => started.attach(stream),
		now: () => Date.now(),
		log: (line) => process.stderr.write(`neo-preboot: ${line}\n`),
	});
	pages.start();
	const tty = openConsole();
	if (tty) {
		const client = connectOpener();
		void (mode === "set-password"
			? runSetPasswordPrompt(tty, client, { signal: stop.signal })
			: runConsolePrompt(tty, client, { signal: stop.signal }));
	}
	await finishAfterOpen({
		started,
		pages,
		stopConsole: () => stop.abort(),
	});
	return 0;
}

main().then(
	(code) => process.exit(code),
	(e: Error) => {
		// The message never holds a secret: nothing here ever sees one outside the opener.
		process.stderr.write(`neo-preboot: ${e.message}\n`);
		process.exit(1);
	},
);
