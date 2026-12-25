import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { serverMasterArgs } from "./server-ssh.js";
import {
	CONTROL_PATH_MAX,
	createSharedSsh,
	followerArgs,
	followerConfig,
	forwardArgs,
	type SharedMaster,
	type SharedSshOptions,
} from "./shared-ssh.js";

// The shared connection of a saved server without ssh: the master is a fake that the test starts and ends. The follower's
// config is tried with the real `ssh` of this computer against sockets that have no master; nothing is dialled.

const TARGET = "srv-0a1b2c3d";

let dir: string;
// short: the control socket below it has to fit in `sun_path`
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "nm-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const away = () => new NeoError("UNAVAILABLE", "web-02 does not answer");
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

interface Started {
	target: string;
	socket: string;
	stop: AbortSignal;
	killed: boolean;
	/** The sign-in succeeds. */
	ready(): void;
	fail(error: Error): void;
	/** The connection drops by itself. */
	drop(): void;
}

function fixture(options: Partial<SharedSshOptions> = {}) {
	const starts: Started[] = [];
	const shared = createSharedSsh({
		away,
		baseDir: dir,
		start: (target, socket, stop) =>
			new Promise<SharedMaster>((resolve, reject) => {
				let end: () => void = () => {};
				const ended = new Promise<void>((done) => {
					end = done;
				});
				const started: Started = {
					target,
					socket,
					stop,
					killed: false,
					ready: () =>
						resolve({
							ended,
							kill() {
								started.killed = true;
								end();
							},
							scrub: (text) => text.replaceAll("secret", "***"),
						}),
					fail: reject,
					drop: () => end(),
				};
				stop.addEventListener("abort", () => reject(away()), { once: true });
				starts.push(started);
			}),
		...options,
	});
	/** The next start, once it was asked for. */
	const next = async (at = 0): Promise<Started> => {
		for (let i = 0; i < 100 && !starts[at]; i++) await tick();
		const started = starts[at];
		if (!started) throw new Error("no sign-in was started");
		return started;
	};
	const up = async (at = 0) => {
		const started = await next(at);
		started.ready();
		return started;
	};
	return { shared, starts, next, up };
}

const folders = () => readdirSync(dir).filter((n) => n.startsWith("neo-mux-"));

describe("a held server", () => {
	test("connect signs in once; calls go over it and the last release ends it", async () => {
		const { shared, starts, up } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const master = await up();
		await connecting;
		await hold.connect();
		const line = await shared.channel(TARGET);
		expect(starts).toHaveLength(1);
		expect(line.scrub("a secret")).toBe("a ***");
		line.release();
		line.release();
		expect(master.killed).toBe(false);
		hold.release();
		hold.release();
		expect(master.killed).toBe(true);
		expect(shared.active(TARGET)).toBe(false);
		await tick();
		expect(folders()).toEqual([]);
	});

	test("two holders: the connection lives until both let go", async () => {
		const { shared, up } = fixture();
		const first = shared.hold(TARGET);
		const second = shared.hold(TARGET);
		const connecting = first.connect();
		const master = await up();
		await connecting;
		first.release();
		expect(master.killed).toBe(false);
		second.release();
		expect(master.killed).toBe(true);
	});

	test("a call never signs in while the connection is down, and fails at once", async () => {
		const { shared, starts, up } = fixture();
		const hold = shared.hold(TARGET);
		await expect(shared.channel(TARGET)).rejects.toThrow(
			"web-02 does not answer",
		);
		expect(starts).toHaveLength(0);
		const connecting = hold.connect();
		const master = await up();
		await connecting;
		master.drop();
		await tick();
		await expect(shared.channel(TARGET)).rejects.toThrow(
			"web-02 does not answer",
		);
		expect(starts).toHaveLength(1);
		// its holder connects anew, when it decides to
		const again = hold.connect();
		await up(1);
		await again;
		(await shared.channel(TARGET)).release();
		expect(starts).toHaveLength(2);
		hold.release();
	});

	test("a call that comes during the sign-in waits for it and for its failure", async () => {
		const { shared, starts, next } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const call = shared.channel(TARGET);
		const failed = Promise.all([
			expect(connecting).rejects.toThrow("host key changed"),
			expect(call).rejects.toThrow("host key changed"),
		]);
		(await next()).fail(new NeoError("CONFLICT", "host key changed"));
		await failed;
		expect(starts).toHaveLength(1);
		expect(folders()).toEqual([]);
		hold.release();
	});
});

describe("a server nobody holds", () => {
	test("a call signs in for itself and lets go; calls side by side share it", async () => {
		const { shared, starts, up } = fixture();
		const one = shared.channel(TARGET);
		const two = shared.channel(TARGET);
		const master = await up();
		const first = await one;
		const second = await two;
		expect(starts).toHaveLength(1);
		first.release();
		expect(master.killed).toBe(false);
		second.release();
		expect(master.killed).toBe(true);
	});

	test("a caller that goes away leaves, and the sign-in is seen through before the connection ends", async () => {
		const { shared, next } = fixture();
		const stop = new AbortController();
		const call = shared.channel(TARGET, stop.signal);
		const started = await next();
		stop.abort(new Error("gone"));
		await expect(call).rejects.toThrow("gone");
		expect(started.killed).toBe(false);
		expect(started.stop.aborted).toBe(false);
		started.ready();
		await tick();
		expect(started.killed).toBe(true);
		expect(shared.active(TARGET)).toBe(false);
	});

	test("a forward takes the connection and keeps it until it is released, also on a held server that is down", async () => {
		const { shared, up } = fixture();
		const hold = shared.hold(TARGET);
		const asked = shared.forward(TARGET);
		const master = await up();
		const line = await asked;
		hold.release();
		expect(master.killed).toBe(false);
		line.release();
		expect(master.killed).toBe(true);
	});
});

describe("channels", () => {
	const two = () => fixture({ maxChannels: 2, channelWaitMs: 1000 });

	async function full(f: ReturnType<typeof fixture>) {
		const hold = f.shared.hold(TARGET);
		const connecting = hold.connect();
		const master = await f.up();
		await connecting;
		return {
			hold,
			master,
			a: await f.shared.channel(TARGET),
			b: await f.shared.channel(TARGET),
		};
	}

	test("no more than the limit run at once; the rest wait in turn", async () => {
		const f = two();
		const { a, b } = await full(f);
		const order: string[] = [];
		const c = f.shared.channel(TARGET).then((line) => {
			order.push("c");
			return line;
		});
		const d = f.shared.channel(TARGET).then((line) => {
			order.push("d");
			return line;
		});
		await tick();
		expect(order).toEqual([]);
		a.release();
		(await c).release();
		await d;
		expect(order).toEqual(["c", "d"]);
		b.release();
	});

	test("a wait has a time limit, and a caller can leave it", async () => {
		const f = fixture({ maxChannels: 1, channelWaitMs: 20 });
		const hold = f.shared.hold(TARGET);
		const connecting = hold.connect();
		await f.up();
		await connecting;
		const a = await f.shared.channel(TARGET);
		await expect(f.shared.channel(TARGET)).rejects.toThrow(/Too much runs/);
		const stop = new AbortController();
		const left = f.shared.channel(TARGET, stop.signal);
		await tick();
		stop.abort(new Error("gone"));
		await expect(left).rejects.toThrow("gone");
		a.release();
		// neither of them holds the place
		(await f.shared.channel(TARGET)).release();
	});

	test("the end of the connection fails everybody who waits, at once", async () => {
		const f = two();
		const { a, b, master } = await full(f);
		const waiting = f.shared.channel(TARGET);
		const failed = expect(waiting).rejects.toThrow("web-02 does not answer");
		await tick();
		master.drop();
		await failed;
		await a.ended;
		a.release();
		b.release();
	});
});

describe("reset and drain", () => {
	test("a reset ends the connection; its holder gets a new one", async () => {
		const { shared, up } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const old = await up();
		await connecting;
		shared.reset(TARGET);
		expect(old.killed).toBe(true);
		const again = hold.connect();
		const fresh = await up(1);
		await again;
		expect(fresh.killed).toBe(false);
		expect(fresh.socket).not.toBe(old.socket);
		hold.release();
	});

	test("a reset during the sign-in ends that connection once it is in", async () => {
		const { shared, next } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const failed = expect(connecting).rejects.toThrow("does not answer");
		const started = await next();
		shared.reset(TARGET);
		started.ready();
		await failed;
		expect(started.killed).toBe(true);
		hold.release();
	});

	test("unlessHeld spares a connection that a holder has, and ends one that only a call has", async () => {
		const { shared, up } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const master = await up();
		await connecting;
		shared.reset(TARGET, { unlessHeld: true });
		expect(master.killed).toBe(false);
		hold.release();

		const call = shared.channel(TARGET);
		const second = await up(1);
		const line = await call;
		shared.reset(TARGET, { unlessHeld: true });
		expect(second.killed).toBe(true);
		line.release();
	});

	test("drain ends every master, stops a sign-in and starts nothing more", async () => {
		const { shared, starts, up, next } = fixture();
		const one = shared.hold(TARGET);
		const connecting = one.connect();
		const master = await up();
		await connecting;
		const two = shared.hold("srv-99999999");
		const second = two.connect();
		const failed = expect(second).rejects.toThrow();
		const signing = await next(1);
		await shared.drain();
		await failed;
		expect(master.killed).toBe(true);
		expect(signing.stop.aborted).toBe(true);
		await expect(one.connect()).rejects.toThrow("neod is stopping");
		expect(starts).toHaveLength(2);
		expect(folders()).toEqual([]);
	});
});

describe("the private folder and the socket", () => {
	test("only neod enters it; the follower's config is 0600", async () => {
		const { shared, up } = fixture();
		const hold = shared.hold(TARGET);
		const connecting = hold.connect();
		const master = await up();
		await connecting;
		const line = await shared.channel(TARGET);
		const folder = dirname(master.socket);
		expect(dirname(line.configFile)).toBe(folder);
		expect(statSync(folder).mode & 0o777).toBe(0o700);
		expect(statSync(line.configFile).mode & 0o777).toBe(0o600);
		expect(readFileSync(line.configFile, "utf8")).toContain(
			`ControlPath ${master.socket}\n`,
		);
		line.release();
		hold.release();
		await tick();
		expect(existsSync(folder)).toBe(false);
	});

	test("a folder too deep for a socket is refused before any sign-in", async () => {
		const deep = join(dir, "x".repeat(CONTROL_PATH_MAX));
		mkdirSync(deep);
		const { shared, starts } = fixture({ baseDir: deep });
		await expect(shared.channel(TARGET)).rejects.toThrow(/control socket/);
		expect(starts).toHaveLength(0);
		expect(readdirSync(deep)).toEqual([]);
	});
});

describe("what ssh is told", () => {
	test("the master listens, stays our child and notices a lost line", () => {
		const args = serverMasterArgs(
			{ configFile: "/run/neo/neo-srv-x/config" },
			"/run/neo/neo-mux-y/s",
			"REMOTE",
		);
		expect(args.slice(0, 5)).toEqual([
			"-F",
			"/run/neo/neo-srv-x/config",
			"-M",
			"-S",
			"/run/neo/neo-mux-y/s",
		]);
		expect(args).toContain("ControlPersist=no");
		expect(args).toContain("ServerAliveInterval=10");
		expect(args).toContain("StreamLocalBindMask=0117");
		expect(args.slice(-3)).toEqual(["--", "neo-dest", "REMOTE"]);
	});

	test("a follower and a forward name the follower's config and nothing else", () => {
		expect(followerArgs("/f", "REMOTE")).toEqual([
			"-F",
			"/f",
			"-T",
			"--",
			"neo-dest",
			"REMOTE",
		]);
		expect(forwardArgs("/f", "cancel", "/a:/b")).toEqual([
			"-F",
			"/f",
			"-O",
			"cancel",
			"-L",
			"/a:/b",
			"--",
			"neo-dest",
		]);
	});
});

describe("a follower without a master does not sign in (the real ssh of this computer)", () => {
	/** `false`, the follower's ProxyCommand, replaced by one that says that ssh came that way, and nowhere else. */
	function run(socket: string, args: (config: string) => string[]) {
		const bin = join(dir, "bin");
		mkdirSync(bin, { recursive: true });
		const marker = join(dir, "proxy-ran");
		rmSync(marker, { force: true });
		writeFileSync(join(bin, "false"), `#!/bin/sh\n: >${marker}\nexit 1\n`);
		chmodSync(join(bin, "false"), 0o755);
		const config = join(dir, "follow");
		writeFileSync(config, followerConfig(socket));
		const result = spawnSync("ssh", args(config), {
			env: { PATH: `${bin}:${process.env.PATH}` },
			encoding: "utf8",
			timeout: 20_000,
		});
		return { result, proxied: existsSync(marker) };
	}

	test("no socket: ssh can only run the failing ProxyCommand", () => {
		const { result, proxied } = run(join(dir, "none"), (config) =>
			followerArgs(config, "true"),
		);
		expect(result.status).toBe(255);
		expect(proxied).toBe(true);
	});

	test("a socket that nobody listens on: the same", async () => {
		const socket = join(dir, "dead");
		writeFileSync(socket, "");
		const { result, proxied } = run(socket, (config) =>
			followerArgs(config, "true"),
		);
		expect(result.status).toBe(255);
		expect(proxied).toBe(true);
	});

	test("a socket that answers nothing like a master: the same", async () => {
		const socket = join(dir, "other");
		const server = createServer((c) => c.end());
		await new Promise<void>((resolve) => server.listen(socket, resolve));
		try {
			const bin = join(dir, "bin");
			const config = join(dir, "follow");
			mkdirSync(bin, { recursive: true });
			writeFileSync(join(bin, "false"), "#!/bin/sh\nexit 1\n");
			chmodSync(join(bin, "false"), 0o755);
			writeFileSync(config, followerConfig(socket));
			const { spawn } = await import("node:child_process");
			const child = spawn("ssh", followerArgs(config, "true"), {
				env: { PATH: `${bin}:${process.env.PATH}` },
			});
			const code = await new Promise<number | null>((resolve) =>
				child.on("close", resolve),
			);
			expect(code).toBe(255);
		} finally {
			server.close();
		}
	});

	test("a forward asked of no master fails and connects nowhere", () => {
		const { result, proxied } = run(join(dir, "none"), (config) =>
			forwardArgs(config, "forward", `${join(dir, "l")}:/r`),
		);
		expect(result.status).toBe(255);
		expect(proxied).toBe(false);
	});
});
