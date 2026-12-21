// A stand-in for neo-agent that speaks the wire protocol of packages/shared/src/boxes.ts by hand (it imports nothing), so the
// BoxConnection contract tests do not depend on the real agent. One process per session, like the real one.
//
// FAKE_MODE: normal | hang (hello, then silence) | rubbish (hello, then garbage) | refuse (exit 255 like ssh without a login)
//          | mute (no hello at all) | wrongv (a hello with another protocol number) | bigline (hello, then a line over 1 MiB)
// FAKE_RELEASE: the release in the hello.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";

const mode = process.env.FAKE_MODE ?? "normal";
const release = process.env.FAKE_RELEASE ?? "1.0.0";
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const pattern = (i) => (i * 31 + 7) & 0xff;

if (mode === "refuse") {
	process.stderr.write("neo@192.168.1.20: Permission denied (publickey).\n");
	process.exit(255);
}
if (mode === "mute") setInterval(() => {}, 1000);
else {
	const v = mode === "wrongv" ? 2 : 1;
	send({
		v,
		release,
		machineId: "0123456789abcdef0123456789abcdef",
		role: "worker",
	});
	if (mode === "rubbish") process.stdout.write("this is not json\n");
	if (mode === "bigline")
		process.stdout.write(`${"x".repeat(1024 * 1024 + 10)}\n`);
	if (mode === "hang") setInterval(() => {}, 1000);
	if (mode === "normal") main();
}

let holdExit = false;

function main() {
	let buf = Buffer.alloc(0);
	let opened = false;
	const onData = (chunk) => {
		buf = Buffer.concat([buf, chunk]);
		for (;;) {
			const end = buf.indexOf(10);
			if (end < 0) return;
			const line = buf.subarray(0, end).toString("utf8");
			buf = buf.subarray(end + 1);
			const msg = JSON.parse(line);
			if (!opened) {
				opened = true;
				if (msg.kind === "stream") {
					process.stdin.off("data", onData);
					process.stdin.pause();
					return stream(msg, buf);
				}
				if (msg.kind === "call") {
					call(msg);
					continue;
				}
				continue;
			}
			request(msg);
		}
	};
	process.stdin.on("data", onData);
	process.stdin.on("end", () => {
		if (!holdExit) process.exit(0);
	});
}

function info() {
	return {
		hostName: "box-2",
		os: "Debian GNU/Linux 13 (trixie)",
		kernel: "6.12.0",
		uptimeSeconds: 5,
		threads: 4,
		memoryBytes: 8_000_000_000,
		diskFreeBytes: 100_000_000,
		mac: "02:00:00:00:00:01",
		address: "192.168.1.20",
	};
}

function request({ id, op, args }) {
	const reply = (result) => send({ id, ok: true, result });
	switch (op) {
		case "box.ping":
			return reply({ t: Date.now() });
		case "box.info":
			return reply(info());
		case "test.echo":
			return reply({ echo: args });
		case "test.slow":
			return void setTimeout(() => reply({ echo: args }), args.ms);
		case "test.bad":
			return reply({ unexpected: true });
		case "test.fail":
			return send({
				id,
				ok: false,
				error: { code: "CONFLICT", message: "it is taken" },
			});
		case "test.event":
			send({ event: { topic: "test.hello", data: { n: 1 } } });
			return reply({ echo: null });
		case "test.exit":
			return process.exit(1);
		case "test.never":
			return;
		case "test.noreply-ping":
			return;
		default:
			return send({
				id,
				ok: false,
				error: { code: "NOT_FOUND", message: "unknown" },
			});
	}
}

function call({ op, args }) {
	holdExit = true;
	if (op === "test.count") {
		let i = 0;
		const tick = () => {
			if (i < args.n) {
				send({ progress: { i } });
				i += 1;
				setTimeout(tick, args.delayMs ?? 0);
			} else send({ ok: true, result: { done: args.n } });
		};
		tick();
	} else if (op === "test.wait") {
		// ends only when box 1 closes the session; says so in a marker file
		process.stdin.on("end", () => {
			writeFileSync(args.marker, "aborted");
			process.exit(0);
		});
		process.stdin.resume();
	} else if (op === "test.callfail") {
		send({ ok: false, error: { code: "INVALID", message: "nope" } });
	} else if (op === "test.badprogress") {
		send({ progress: "not an object" });
	} else send({ ok: false, error: { code: "NOT_FOUND", message: "unknown" } });
}

function stream({ op, args }, rest) {
	holdExit = true;
	if (op === "test.sink") {
		send({ ok: true, result: null });
		const hash = createHash("sha256");
		let count = 0;
		const eat = (chunk) => {
			hash.update(chunk);
			count += chunk.length;
		};
		if (rest.length > 0) eat(rest);
		process.stdin.on("data", eat);
		process.stdin.on("end", () => {
			process.stdout.write(`${count} ${hash.digest("hex")}\n`, () =>
				process.exit(0),
			);
		});
		process.stdin.resume();
	} else if (op === "test.source") {
		send({ ok: true, result: null });
		let i = 0;
		const total = args.bytes;
		const pump = () => {
			while (i < total) {
				const n = Math.min(65536, total - i);
				const chunk = Buffer.alloc(n);
				for (let k = 0; k < n; k += 1) chunk[k] = pattern(i + k);
				i += n;
				if (!process.stdout.write(chunk))
					return void process.stdout.once("drain", pump);
			}
			process.stdout.write("", () => process.exit(0));
		};
		pump();
		process.stdin.on("end", () => process.exit(0));
		process.stdin.resume();
	} else if (op === "test.echo-stream") {
		send({ ok: true, result: null });
		if (rest.length > 0) process.stdout.write(rest);
		process.stdin.pipe(process.stdout);
		process.stdin.resume();
	} else if (op === "test.streamfail") {
		send({ ok: false, error: { code: "NOT_FOUND", message: "no such thing" } });
		process.exit(0);
	} else {
		send({ ok: false, error: { code: "NOT_FOUND", message: "unknown" } });
		process.exit(0);
	}
}
