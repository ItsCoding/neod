// SPIKE prototype of the unlock program (T4/T5): node built-ins only. THROW-AWAY.
//   parent (root): the opener. It spawns the page child with a socketpair on fd 3, answers {op:"open",secret} by running
//                  `cryptsetup open --key-file=- DEV neo-root` with the secret on stdin, and exits 0 after the first success.
//   child  (ROLE=page): binds :443 as root, THEN drops to uid/gid 65534 (S10) and serves; every request goes to the parent over fd 3.
const cp = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");
const https = require("node:https");

const role = process.env.ROLE || "opener";
const R = "/run/neo-preboot";

function readSafe(f) {
	try {
		return fs.readFileSync(f, "utf8");
	} catch (e) {
		return `ERR ${e.code}`;
	}
}
function procStats() {
	const out = [];
	for (const d of fs.readdirSync("/proc")) {
		if (!/^\d+$/.test(d)) continue;
		const st = readSafe(`/proc/${d}/status`);
		const name = /Name:\s+(\S+)/.exec(st)?.[1];
		const rss = /VmRSS:\s+(\d+) kB/.exec(st)?.[1];
		if (name && rss) out.push(`${name}:${rss}`);
	}
	return out;
}

if (role === "page") {
	const key = fs.readFileSync("/neo-preboot/tls/key.pem");
	const cert = fs.readFileSync("/neo-preboot/tls/cert.pem");
	const up = new net.Socket({ fd: 3, readable: true, writable: true });
	let buf = "";
	const waiters = [];
	up.on("data", (d) => {
		buf += d.toString();
		let i = buf.indexOf("\n");
		while (i >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			const w = waiters.shift();
			if (w) w(JSON.parse(line));
			i = buf.indexOf("\n");
		}
	});
	const ask = (obj) =>
		new Promise((res) => {
			waiters.push(res);
			up.write(`${JSON.stringify(obj)}\n`);
		});
	let state = "locked";
	const srv = https.createServer({ key, cert }, async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		if (req.method === "GET" && req.url === "/status") {
			res.setHeader("content-type", "application/json");
			return res.end(JSON.stringify({ state }));
		}
		if (req.method === "GET" && req.url === "/stats") {
			res.setHeader("content-type", "application/json");
			const mi = readSafe("/proc/meminfo")
				.split("\n")
				.filter((l) =>
					/^(MemTotal|MemFree|MemAvailable|Cached|Shmem|Buffers):/.test(l),
				);
			return res.end(
				JSON.stringify({
					uid: process.getuid(),
					gid: process.getgid(),
					rss: process.memoryUsage().rss,
					uptime: readSafe("/proc/uptime").split(" ")[0],
					meminfo: mi,
					procs: procStats(),
					node: process.version,
				}),
			);
		}
		if (req.method === "POST" && req.url === "/unlock") {
			let body = "";
			req.on("data", (d) => {
				body += d;
				if (body.length > 2048) req.destroy();
			});
			req.on("end", async () => {
				let pw = "";
				try {
					pw = JSON.parse(body).password;
				} catch {}
				const r = await ask({
					op: "open",
					secret: pw,
					source: req.socket.remoteAddress,
				});
				if (r.result === "opened") state = "opened";
				res.statusCode = r.result === "opened" ? 200 : 401;
				res.end(JSON.stringify({ result: r.result }));
			});
			return;
		}
		res.setHeader("content-type", "text/html");
		res.end("<h1>neod is locked</h1>\n");
	});
	srv.listen(443, "0.0.0.0", () => {
		const before = { uid: process.getuid(), gid: process.getgid() };
		process.setgid(65534);
		process.setuid(65534);
		console.log(
			`page: listening on 443 as ${before.uid}; now uid=${process.getuid()} gid=${process.getgid()} rss=${process.memoryUsage().rss}`,
		);
	});
} else {
	const dev = process.argv[2];
	fs.mkdirSync(R, { recursive: true });
	const child = cp.spawn(process.execPath, [__filename], {
		env: { ROLE: "page" },
		stdio: ["ignore", "inherit", "inherit", "pipe"],
	});
	const sock = child.stdio[3];
	let buf = "";
	let opened = false;
	sock.on("data", (d) => {
		buf += d.toString();
		let i = buf.indexOf("\n");
		while (i >= 0) {
			const line = buf.slice(0, i);
			buf = buf.slice(i + 1);
			const m = JSON.parse(line);
			const r = cp.spawnSync(
				"cryptsetup",
				[
					"open",
					"--type",
					"luks2",
					"--allow-discards",
					"--key-file=-",
					dev,
					"neo-root",
				],
				{ input: m.secret ?? "" },
			);
			const result =
				r.status === 0 ? "opened" : r.status === 2 ? "wrong" : "error";
			fs.appendFileSync(
				`${R}/attempts`,
				`${JSON.stringify({ at: new Date().toISOString(), source: String(m.source).replace(/[^A-Za-z0-9:._%-]/g, "_"), result })}\n`,
			);
			sock.write(`${JSON.stringify({ result })}\n`);
			if (result === "opened" && !opened) {
				opened = true;
				fs.writeFileSync(
					`${R}/opened`,
					JSON.stringify({ at: new Date().toISOString(), recovered: false }),
					{ mode: 0o600 },
				);
				fs.chmodSync(`${R}/opened`, 0o600);
				setTimeout(() => {
					child.kill("SIGTERM");
					process.exit(0);
				}, 1000);
			}
			i = buf.indexOf("\n");
		}
	});
	child.on("exit", (c) => {
		if (!opened) process.exit(c || 1);
	});
}
