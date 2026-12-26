import type { RunScriptOptions, Tunnel } from "@neo/host";
import {
	type GatewayRoute,
	NeoError,
	VSCODE,
	vscodeSocketPath,
} from "@neo/shared";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
	defaultUpstreamPolicy,
	UpstreamPolicies,
} from "../gateway/upstream-policy.js";
import { CODE_SERVER_PINS, CODE_SERVER_VERSION } from "./pins.js";
import {
	DETECT_SCRIPT,
	INSTALL_SCRIPT,
	PROBE_SCRIPT,
	START_SCRIPT,
	STOP_SCRIPT,
} from "./scripts.js";
import {
	type VsCodeAudit,
	type VsCodeMachine,
	VsCodeService,
} from "./service.js";
import { NO_WINDOW_STOP_MS, WINDOW_LEASE_TTL_MS } from "./settings.js";

// The state machine of the VS Code server with a fake machine (scripts answered by hand), a fake gateway that applies the
// real upstream policy, fake tunnels, a fake clock and fake timers.

const HOST: VsCodeMachine = {
	ownerId: "host",
	target: "host",
	label: "This host",
	user: "user",
	vm: false,
	unusable: null,
	ssh: { host: null, port: 22 },
};
const VM: VsCodeMachine = {
	ownerId: "7d4a1c52-0b7e-4c3f-9a55-3c1f0e2b8a10",
	target: "dev box",
	label: "dev box",
	user: "devuser",
	vm: true,
	unusable: null,
	ssh: { host: "192.168.122.41", port: 22 },
};

/** The server's socket on the machine, as the scripts name it. */
const RS = "/home/x/.local/share/neo/code-server-run/s";
/** The socket of an owner on the host, in the gateway's reserved directory. */
const LOCAL = (ownerId: string) => vscodeSocketPath(VSCODE.SOCKET_DIR, ownerId);

const LINUX = [
	"OS Linux",
	"ARCH x86_64",
	"FETCH curl",
	"HASH yes",
	"TAR yes",
	"TMUX yes",
	"SYSTEMD no",
	"FREEKB 9000000",
	"OK detected",
].join("\n");

interface Call {
	script: string;
	args: string[];
	target: string | undefined;
	savedServer?: true;
}

class FakeTunnel implements Tunnel {
	closed = false;
	#ended: { code: number; stderr: string } | null = null;
	#exit: Array<(code: number | null, stderr: string) => void> = [];
	said = "";
	close() {
		if (this.closed) return;
		this.closed = true;
		this.#end(0, "");
	}
	stderr() {
		return this.said;
	}
	onExit(cb: (code: number | null, stderr: string) => void) {
		// like the real forward: a late listener hears of an exit that has happened
		if (this.#ended) cb(this.#ended.code, this.#ended.stderr);
		else this.#exit.push(cb);
	}
	drop(stderr = "Connection reset") {
		this.#end(255, stderr);
	}
	#end(code: number, stderr: string) {
		this.#ended = { code, stderr };
		for (const cb of this.#exit.splice(0)) cb(code, stderr);
	}
}

let now: number;
let calls: Call[];
let audits: VsCodeAudit[];
let routes: GatewayRoute[];
let removed: string[];
let tunnels: FakeTunnel[];
let tunnelOpens: Array<{
	target: string;
	localSocket: string;
	remoteSocket: string;
}>;
let scheduled: Array<{ fn: () => void; ms: number; cancelled: boolean }>;
let probe: () => string;
let running: boolean;
let detect: string;
let install: (options: RunScriptOptions) => Promise<string> | string;
let start: (args: string[]) => string;
let stop: () => string;
let errors: unknown[];
let answered: string[];
let healthy: (socket: string) => boolean;
let healthChecked: string[];
let idleMinutes: number;
let gatewayUp: boolean;
let paneCwd: () => Promise<string | null>;
let machines: Map<string, VsCodeMachine>;
let driverHasTunnel: boolean;
let updateAccess: ConstructorParameters<
	typeof VsCodeService
>[0]["updateAccess"];

beforeEach(() => {
	now = 1_800_000_000_000;
	calls = [];
	audits = [];
	routes = [];
	removed = [];
	tunnels = [];
	tunnelOpens = [];
	scheduled = [];
	running = false;
	probe = () => "STOPPED";
	detect = LINUX;
	install = (options) => {
		options.onLine?.("STEP download");
		options.onLine?.("STEP verify");
		options.onLine?.("STEP unpack");
		return `OK /home/x/.local/share/neo/code-server/${CODE_SERVER_VERSION}`;
	};
	start = () => {
		running = true;
		return `OK ${RS}`;
	};
	stop = () => {
		running = false;
		return "OK stopped";
	};
	errors = [];
	answered = [];
	healthy = () => true;
	healthChecked = [];
	idleMinutes = 30;
	gatewayUp = true;
	paneCwd = async () => "/home/user/my project";
	machines = new Map([
		["host", HOST],
		["dev box", VM],
	]);
	driverHasTunnel = true;
	updateAccess = undefined;
});

function make() {
	const policies = new UpstreamPolicies(
		defaultUpstreamPolicy(() => []),
		VSCODE.SOCKET_DIR,
	);
	const responders = new Map<
		string,
		(o: RunScriptOptions) => Promise<string> | string
	>([
		[PROBE_SCRIPT, () => (running ? probe() : "STOPPED")],
		[DETECT_SCRIPT, () => detect],
		[INSTALL_SCRIPT, (o) => install(o)],
		[START_SCRIPT, (o) => start(o.args ?? [])],
		[STOP_SCRIPT, () => stop()],
	]);
	const driver = {
		runScript: vi.fn(async (o: RunScriptOptions) => {
			calls.push({
				script: o.script,
				args: o.args ?? [],
				target: o.target,
				...(o.savedServer ? { savedServer: true as const } : {}),
			});
			if (o.signal?.aborted) throw new NeoError("UNAVAILABLE", "aborted");
			const respond = responders.get(o.script);
			if (!respond) throw new Error("unknown script");
			const stdout = await respond(o);
			return { code: 0, stdout, stderr: "" };
		}),
		openTunnel: driverHasTunnel
			? vi.fn(
					async (o: {
						target: string;
						localSocket: string;
						remoteSocket: string;
					}) => {
						tunnelOpens.push(o);
						const tunnel = new FakeTunnel();
						tunnels.push(tunnel);
						return tunnel;
					},
				)
			: undefined,
		paneCwd: vi.fn(async () => paneCwd()),
	};
	const gateway = {
		routes: () => routes,
		putRoute: vi.fn(
			async (
				input: Parameters<
					NonNullable<
						ReturnType<
							ConstructorParameters<typeof VsCodeService>[0]["gateway"]
						>
					>["putRoute"]
				>[0],
			) => {
				policies.check("vscode", input.upstream, input.owner);
				const route: GatewayRoute = {
					id: input.owner.id === "host" ? "abcdefghijkl" : "mnopqrstuvwx",
					label: input.label,
					listener: "internal",
					owner: input.owner,
					upstream: input.upstream,
					access: input.access,
					auth: input.auth,
					createdAt: now,
					updatedAt: now,
				};
				routes = [...routes.filter((r) => r.id !== route.id), route];
				return route;
			},
		),
		removeRoute: vi.fn(async (owner: { kind: "vscode"; id: string }) => {
			removed.push(owner.id);
			routes = routes.filter(
				(r) => !(r.owner.kind === "vscode" && r.owner.id === owner.id),
			);
		}),
	};
	const service = new VsCodeService({
		driver: () => driver as never,
		gateway: () => (gatewayUp ? gateway : undefined),
		locate: (target) => {
			const found = machines.get(target);
			if (!found)
				throw new NeoError("NOT_FOUND", `${target} has no terminal access`);
			return found;
		},
		locateOwner: (id) => [...machines.values()].find((m) => m.ownerId === id),
		clock: () => now,
		idleMinutes: () => idleMinutes,
		audit: (entry) => audits.push(entry),
		onError: (error) => errors.push(error),
		answered: (target) => answered.push(target),
		socketDir: VSCODE.SOCKET_DIR,
		health: async (socket) => {
			healthChecked.push(socket);
			return healthy(socket);
		},
		updateAccess: updateAccess
			? (m, s) => updateAccess?.(m, s) as never
			: undefined,
		sleep: async () => undefined,
		healthWaitMs: 1000,
		schedule: (fn, ms) => {
			const entry = { fn, ms, cancelled: false };
			scheduled.push(entry);
			return () => {
				entry.cancelled = true;
			};
		},
		tickMs: 0,
	});
	return { service, driver, gateway };
}

const settled = async (service: VsCodeService, target: string, state: string) =>
	vi.waitFor(async () => {
		expect((await service.status(target)).state).toBe(state);
	});

const scriptsRun = () =>
	calls.map((c) =>
		c.script === PROBE_SCRIPT
			? "probe"
			: c.script === DETECT_SCRIPT
				? "detect"
				: c.script === INSTALL_SCRIPT
					? "install"
					: c.script === START_SCRIPT
						? "start"
						: "stop",
	);

describe("starting on the host", () => {
	test("installs the pinned release, starts it on a unix socket, forwards that to a socket of the host and publishes a desktop-only route that dials the host socket", async () => {
		const { service, gateway } = make();
		const first = await service.start("host", {
			actor: "owner1",
			ip: "10.0.0.5",
		});
		expect(first.state).toBe("installing");
		expect(first.message).toBe(
			`Installing VS Code server, about ${VSCODE.DOWNLOAD_MB} MB`,
		);
		await settled(service, "host", "running");
		expect(scriptsRun()).toEqual(["probe", "detect", "install", "start"]);

		const installCall = calls.find((c) => c.script === INSTALL_SCRIPT);
		expect(installCall?.args).toEqual([
			CODE_SERVER_VERSION,
			CODE_SERVER_PINS.amd64.url,
			CODE_SERVER_PINS.amd64.sha256,
			String(CODE_SERVER_PINS.amd64.size),
		]);
		expect(installCall?.target).toBeUndefined();
		const startCall = calls.find((c) => c.script === START_SCRIPT);
		const [version, idle, mode, conf] = startCall?.args ?? [];
		expect(version).toBe(CODE_SERVER_VERSION);
		expect(idle).toBe(String((30 + 2) * 60));
		expect(mode).toBe("tmux");
		expect(conf).toBe("/usr/share/neo/tmux.conf");
		// no port is asked of the machine any more: the server picks nothing, the script names its own socket
		expect(startCall?.args).toHaveLength(4);

		expect(gateway.putRoute).toHaveBeenCalledTimes(1);
		expect(gateway.putRoute).toHaveBeenCalledWith({
			owner: { kind: "vscode", id: "host" },
			label: "code-neo",
			upstream: {
				kind: "unix",
				path: `${VSCODE.SOCKET_DIR}/host.sock`,
				scheme: "http",
			},
			access: { kind: "any" },
			auth: "neo",
		});
		// the host is reached by the same ssh forward as a machine, to the user's socket
		expect(tunnelOpens).toEqual([
			{ target: "host", localSocket: LOCAL("host"), remoteSocket: RS },
		]);
		expect(healthChecked).toContain(LOCAL("host"));
		const status = await service.status("host");
		expect(status).toMatchObject({
			state: "running",
			routeId: "abcdefghijkl",
			label: "code-neo",
			message: null,
		});
		expect(audits).toEqual([
			{
				actor: "owner1",
				ip: "10.0.0.5",
				action: "vscode.start",
				target: "This host as user",
			},
		]);
		expect(service.running("host")).toEqual({
			routeId: "abcdefghijkl",
			label: "code-neo",
		});
	});

	test("the progress shows the step the install is in", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		install = async (o) => {
			o.onLine?.("STEP download");
			await gate;
			o.onLine?.("STEP verify");
			return "OK /x";
		};
		const { service } = make();
		await service.start("host");
		await vi.waitFor(async () => {
			expect((await service.status("host")).message).toBe(
				`Downloading VS Code server (about ${VSCODE.DOWNLOAD_MB} MB)`,
			);
		});
		expect((await service.status("host")).state).toBe("installing");
		release();
		await settled(service, "host", "running");
	});

	test("a second start while it runs, or is starting, does nothing more", async () => {
		const { service } = make();
		await service.start("host");
		const again = await service.start("host");
		expect(["installing", "starting"]).toContain(again.state);
		await settled(service, "host", "running");
		expect((await service.start("host")).state).toBe("running");
		expect(scriptsRun().filter((s) => s === "start")).toHaveLength(1);
		expect(audits.filter((a) => a.action === "vscode.start")).toHaveLength(1);
	});

	test("a server that already runs (found by the probe) is taken over without an install", async () => {
		running = true;
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 10 500`;
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "running");
		expect(scriptsRun()).toEqual(["probe"]);
		expect(routes[0]?.upstream).toEqual({
			kind: "unix",
			path: LOCAL("host"),
			scheme: "http",
		});
		expect(tunnelOpens[0]?.remoteSocket).toBe(RS);
	});

	test("a socket that is in use on the machine fails the start with the machine's sentence, once", async () => {
		start = () => "ERR BUSY the socket is in use on the machine";
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toBe(
			"the socket is in use on the machine",
		);
		expect(calls.filter((c) => c.script === START_SCRIPT)).toHaveLength(1);
		expect(routes).toEqual([]);
		expect(tunnelOpens).toEqual([]);
	});

	test("a socket path the machine names that cannot go into an ssh option is refused, and nothing is forwarded", async () => {
		for (const bad of [
			"relative",
			"/a/../b",
			"/a:/etc/shadow",
			`/${"a".repeat(120)}`,
			"",
		]) {
			start = () => {
				running = true;
				return `OK ${bad}`;
			};
			const { service } = make();
			await service.start("host");
			await settled(service, "host", "failed");
			expect((await service.status("host")).message).toMatch(
				/did not name the server.s socket|gave no answer/,
			);
			expect(tunnelOpens).toEqual([]);
			expect(routes).toEqual([]);
			await service.stop("host");
		}
	});

	test("a machine with systemd --user and lingering uses it", async () => {
		detect = LINUX.replace("SYSTEMD no", "SYSTEMD yes");
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "running");
		expect(calls.find((c) => c.script === START_SCRIPT)?.args[2]).toBe(
			"systemd",
		);
	});

	test("arm64 gets the arm64 pin", async () => {
		detect = LINUX.replace("x86_64", "aarch64");
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "running");
		expect(calls.find((c) => c.script === INSTALL_SCRIPT)?.args[2]).toBe(
			CODE_SERVER_PINS.arm64.sha256,
		);
	});
});

describe("when something is wrong", () => {
	test("a download that does not match the pin fails with the machine's sentence, stops what it started and publishes nothing", async () => {
		install = () =>
			"ERR HASH the download does not match the pinned SHA-256: refused";
		const { service, gateway } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		const status = await service.status("host");
		expect(status.message).toBe(
			"the download does not match the pinned SHA-256: refused",
		);
		expect(status.routeId).toBeNull();
		expect(gateway.putRoute).not.toHaveBeenCalled();
		expect(scriptsRun()).not.toContain("start");
		expect(scriptsRun().at(-1)).toBe("stop");
		expect(routes).toEqual([]);
	});

	test("a machine without internet says so", async () => {
		install = () =>
			"ERR DOWNLOAD could not download it (does the machine have internet access?): Could not resolve host";
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toMatch(
			/does the machine have internet access\?/,
		);
	});

	test("a machine without curl or wget, without tar or a hash tool, or with neither tmux nor systemd gets a plain request", async () => {
		const cases: Array<[string, RegExp]> = [
			[LINUX.replace("FETCH curl", "FETCH none"), /needs curl or wget/],
			[LINUX.replace("HASH yes", "HASH no"), /needs sha256sum or shasum/],
			[LINUX.replace("TAR yes", "TAR no"), /needs tar/],
		];
		for (const [text, pattern] of cases) {
			detect = text;
			const { service } = make();
			await service.start("host");
			await settled(service, "host", "failed");
			expect((await service.status("host")).message).toMatch(pattern);
			expect(scriptsRun()).not.toContain("install");
			calls = [];
			await service.stop("host");
		}
		detect = LINUX.replace("TMUX yes", "TMUX no");
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toMatch(/needs tmux/);
	});

	test("an unsupported CPU or system is named", async () => {
		detect = LINUX.replace("x86_64", "armv7l");
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toMatch(
			/no build for this machine's CPU \(armv7l\)/,
		);
		const other = make();
		detect = LINUX.replace("OS Linux", "OS FreeBSD");
		await other.service.start("host");
		await settled(other.service, "host", "failed");
		expect((await other.service.status("host")).message).toMatch(
			/Linux machines only/,
		);
	});

	test("ssh failing (no route, a changed host key) is shown as the failure", async () => {
		const { service, driver } = make();
		driver.runScript.mockRejectedValue(
			new NeoError(
				"CONFLICT",
				"ssh to the machine failed: its host key changed",
			),
		);
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toMatch(/host key changed/);
	});

	test("an unexpected error shows a generic sentence (its text is reported to the log, not to the browser)", async () => {
		install = () => {
			throw new Error("secret detail /home/x/.ssh");
		};
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toBe(
			"VS Code server could not be started",
		);
		expect(errors).toHaveLength(1);
	});

	test("a server that starts but never answers fails and is stopped", async () => {
		healthy = () => false;
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toMatch(
			/could not reach it/,
		);
		expect(scriptsRun().at(-1)).toBe("stop");
		expect(routes).toEqual([]);
		expect(tunnels[0]?.closed).toBe(true);
	});

	test("when the forward itself fails, what ssh said is part of the sentence (for example a host that does not allow socket forwarding)", async () => {
		healthy = () => false;
		const { service, driver } = make();
		driver.openTunnel?.mockImplementation(async (o) => {
			tunnelOpens.push(o);
			const tunnel = new FakeTunnel();
			tunnels.push(tunnel);
			tunnel.drop(
				"channel 0: open failed: connect failed: open failed\nmore\u0007",
			);
			return tunnel;
		});
		await service.start("host");
		await settled(service, "host", "failed");
		const message = (await service.status("host")).message ?? "";
		expect(message).toMatch(
			/could not reach it \(channel 0: open failed: connect failed/,
		);
		// one line only, no control characters
		expect(message).not.toContain("\n");
		expect(message).not.toContain("\u0007");
	});

	test("a server that never answers through the forward: the sentence names both causes and where to look; no route, no fallback", async () => {
		healthy = () => false;
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		const message = (await service.status("host")).message ?? "";
		expect(message).toContain(
			"sshd refused the forward, or the server's socket is gone",
		);
		expect(message).toContain("DisableForwarding");
		expect(message).toContain("AllowStreamLocalForwarding");
		expect(message).toContain("refused streamlocal port forward");
		expect(message).toContain("run the neod installer again");
		expect(routes).toEqual([]);
		expect(tunnels[0]?.closed).toBe(true);
		expect(scriptsRun().at(-1)).toBe("stop");
		const vm = make();
		await vm.service.start("dev box");
		await settled(vm.service, "dev box", "failed");
		expect((await vm.service.status("dev box")).message).toContain(
			"set up Terminal access again",
		);
	});

	test("when ssh itself ended, sshd is not blamed: the sentence says the connection ended", async () => {
		healthy = () => false;
		const { service, driver } = make();
		driver.openTunnel?.mockImplementation(async (o) => {
			tunnelOpens.push(o);
			const tunnel = new FakeTunnel();
			tunnels.push(tunnel);
			tunnel.drop("Permission denied (publickey).");
			return tunnel;
		});
		await service.start("host");
		await settled(service, "host", "failed");
		const message = (await service.status("host")).message ?? "";
		expect(message).toContain("(Permission denied (publickey).)");
		expect(message).toContain("the ssh connection to this host ended");
		expect(message).not.toContain("sshd refused the forward");
	});

	test("format and bidi characters of ssh's words are not shown", async () => {
		healthy = () => false;
		const { service, driver } = make();
		driver.openTunnel?.mockImplementation(async (o) => {
			tunnelOpens.push(o);
			const tunnel = new FakeTunnel();
			tunnels.push(tunnel);
			tunnel.drop("bad‮evil​x \u0085 line\nnext");
			return tunnel;
		});
		await service.start("host");
		await settled(service, "host", "failed");
		const message = (await service.status("host")).message ?? "";
		expect(message).toContain("(bad evil x   line)");
		for (const c of ["‮", "​", "\u0085"]) expect(message).not.toContain(c);
	});

	describe("a VM's key line is made current before the first tunnel of every start", () => {
		test("the machine is asked first, once; `updated` is audited, `unchanged` is not", async () => {
			const order: string[] = [];
			let outcome: "updated" | "unchanged" = "updated";
			updateAccess = async (m) => {
				order.push(`access ${m.target} tunnels=${tunnels.length}`);
				return outcome;
			};
			const { service } = make();
			await service.start("dev box");
			await settled(service, "dev box", "running");
			expect(order).toEqual(["access dev box tunnels=0"]);
			expect(tunnels).toHaveLength(1);
			expect(audits.map((a) => a.action)).toContain("vscode.access-update");
			// a second start: the line is current now
			await service.stop("dev box");
			audits.length = 0;
			outcome = "unchanged";
			await service.start("dev box");
			await settled(service, "dev box", "running");
			expect(order).toHaveLength(2);
			expect(audits.map((a) => a.action)).not.toContain("vscode.access-update");
		});

		test("a machine that cannot be asked (or has no neod line) is reported and audited, and the start goes on", async () => {
			updateAccess = async () => {
				throw new NeoError("UNAVAILABLE", "ssh failed");
			};
			const first = make();
			await first.service.start("dev box");
			await settled(first.service, "dev box", "running");
			expect(errors).toHaveLength(1);
			expect(audits.map((a) => a.action)).toContain(
				"vscode.access-update-failed",
			);
			await first.service.stop("dev box");
			audits.length = 0;
			errors.length = 0;
			updateAccess = (async () => "no-line") as never;
			const second = make();
			await second.service.start("dev box");
			await settled(second.service, "dev box", "running");
			expect(errors).toHaveLength(0);
			expect(audits.map((a) => a.action)).toContain(
				"vscode.access-update-failed",
			);
		});

		test("a stop during the check opens no tunnel; the status says what is waited for after the check", async () => {
			let release: (outcome: "unchanged") => void = () => undefined;
			updateAccess = () =>
				new Promise<"unchanged">((resolve) => {
					release = resolve;
				});
			const { service } = make();
			await service.start("dev box");
			await vi.waitFor(async () =>
				expect((await service.status("dev box")).message).toBe(
					"Checking neod's access to the machine",
				),
			);
			const stopping = service.stop("dev box");
			release("unchanged");
			await stopping;
			await settled(service, "dev box", "stopped");
			expect(tunnelOpens).toEqual([]);

			// and when it is not stopped, the message moves on once the check is done
			updateAccess = async () => "unchanged";
			healthy = () => false;
			const again = make();
			await again.service.start("dev box");
			await settled(again.service, "dev box", "failed");
			expect(tunnelOpens).toHaveLength(1);
		});

		test("the host's line is the installer's: never asked", async () => {
			let calls = 0;
			updateAccess = async () => {
				calls += 1;
				return "updated";
			};
			const { service } = make();
			await service.start("host");
			await settled(service, "host", "running");
			expect(calls).toBe(0);
		});
	});

	test("a socket that is not the server's own run-directory socket is not forwarded", async () => {
		probe = () =>
			`RUNNING /home/x/.docker/run/docker.sock ${CODE_SERVER_VERSION} 5 5`;
		running = true;
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toBe(
			"The machine did not name the server's socket",
		);
		expect(tunnelOpens).toEqual([]);
	});

	test("a route that the gateway refuses (the name is taken) fails and stops the server", async () => {
		const { service, gateway } = make();
		gateway.putRoute.mockRejectedValue(
			new NeoError("CONFLICT", "The name code-neo is already in use"),
		);
		await service.start("host");
		await settled(service, "host", "failed");
		expect((await service.status("host")).message).toBe(
			"The name code-neo is already in use",
		);
		expect(scriptsRun().at(-1)).toBe("stop");
	});

	test("without the gateway nothing is started", async () => {
		gatewayUp = false;
		const { service } = make();
		await expect(service.start("host")).rejects.toThrow(
			/Set up the gateway first/,
		);
		expect(calls).toEqual([]);
	});

	test("a machine that is not usable is refused with the reason", async () => {
		machines.set("dev box", { ...VM, unusable: "dev box is not running" });
		const { service } = make();
		await expect(service.start("dev box")).rejects.toThrow(
			"dev box is not running",
		);
		expect(calls).toEqual([]);
		expect((await service.status("dev box")).state).toBe("stopped");
		expect(calls).toEqual([]);
	});

	test("a machine without terminal access is not found", async () => {
		const { service } = make();
		await expect(service.start("nowhere")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("a failed server can be started again", async () => {
		install = () => "ERR DOWNLOAD no internet";
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "failed");
		install = () => "OK /x";
		await service.start("host");
		await settled(service, "host", "running");
	});

	test("opening needs a running server", async () => {
		const { service } = make();
		expect(() => service.running("host")).toThrow(/not running/);
	});
});

describe("a machine (VM)", () => {
	test("runs as its user over the terminal's ssh, is reached through a tunnel to a host loopback port, and the route points at the tunnel", async () => {
		const { service, gateway } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		for (const call of calls) expect(call.target).toBe("dev box");
		expect(calls.find((c) => c.script === START_SCRIPT)?.args[3]).toBe(
			".config/neo/tmux.conf",
		);
		expect(tunnelOpens).toEqual([
			{
				target: "dev box",
				localSocket: LOCAL(VM.ownerId),
				remoteSocket: RS,
			},
		]);
		expect(gateway.putRoute).toHaveBeenCalledWith(
			expect.objectContaining({
				owner: { kind: "vscode", id: VM.ownerId },
				label: "code-dev-box",
				upstream: { kind: "unix", path: LOCAL(VM.ownerId), scheme: "http" },
				auth: "neo",
			}),
		);
		expect(healthChecked).toContain(LOCAL(VM.ownerId));
		expect(audits[0]).toMatchObject({
			action: "vscode.start",
			target: "dev box as devuser",
		});
	});

	test("a tunnel that drops is opened again after a growing pause, and not after a stop", async () => {
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		tunnels[0]?.drop();
		expect(scheduled.map((s) => s.ms)).toEqual([1000]);
		scheduled[0]?.fn();
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
		await new Promise((resolve) => setTimeout(resolve, 0));
		// the same ports again
		expect(tunnelOpens[1]).toEqual(tunnelOpens[0]);
		// it worked: the pause starts from the beginning again
		tunnels[1]?.drop();
		expect(scheduled.at(-1)?.ms).toBe(1000);
		await service.stop("dev box");
		// the pending reconnect was cancelled; even if it still fires, it opens nothing
		expect(scheduled.at(-1)?.cancelled).toBe(true);
		scheduled.at(-1)?.fn();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(tunnelOpens).toHaveLength(2);
	});

	test("the reconnect pause grows when the reconnect fails", async () => {
		const { service, driver } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		driver.openTunnel?.mockRejectedValue(new Error("no route"));
		tunnels[0]?.drop();
		scheduled[0]?.fn();
		await vi.waitFor(() => expect(scheduled).toHaveLength(2));
		scheduled[1]?.fn();
		await vi.waitFor(() => expect(scheduled).toHaveLength(3));
		expect(scheduled.map((s) => s.ms)).toEqual([1000, 2000, 4000]);
	});

	test("cut ends what is open through the forward and opens a new one; the server runs on", async () => {
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		const scripts = scriptsRun().length;
		service.cut(VM.ownerId);
		expect(tunnels[0]?.closed).toBe(true);
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
		expect(tunnelOpens[1]).toEqual(tunnelOpens[0]);
		expect(scriptsRun()).toHaveLength(scripts);
		expect(removed).toEqual([]);
		expect((await service.status("dev box")).state).toBe("running");
		// nothing to end for an owner without a server
		service.cut("nobody");
		expect(tunnelOpens).toHaveLength(2);
	});

	test("cutWhere cuts the servers of the owners it is told of, and no others", async () => {
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		service.cutWhere((ownerId) => ownerId !== VM.ownerId);
		expect(tunnelOpens).toHaveLength(1);
		service.cutWhere((ownerId) => ownerId === VM.ownerId);
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
	});

	test("stopping closes the tunnel, takes the route away and stops the server", async () => {
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		const result = await service.stop("dev box", { actor: "o" });
		expect(result).toMatchObject({ state: "stopped", message: null });
		expect(tunnels[0]?.closed).toBe(true);
		expect(removed).toEqual([VM.ownerId]);
		expect(scriptsRun().at(-1)).toBe("stop");
		expect((await service.status("dev box")).state).toBe("stopped");
		expect(audits.at(-1)).toMatchObject({
			actor: "o",
			action: "vscode.stop",
			target: "dev box as devuser",
		});
		expect(() => service.running("dev box")).toThrow();
	});

	test("a driver that cannot tunnel makes the start fail with a sentence", async () => {
		driverHasTunnel = false;
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "failed");
		expect((await service.status("dev box")).message).toMatch(/no tunnel/);
		expect(scriptsRun().at(-1)).toBe("stop");
	});

	test("one instance per machine: the host and a machine run side by side with their own routes", async () => {
		const { service } = make();
		await service.start("host");
		await service.start("dev box");
		await settled(service, "host", "running");
		await settled(service, "dev box", "running");
		expect(routes.map((r) => r.label).sort()).toEqual([
			"code-dev-box",
			"code-neo",
		]);
		// each has its own socket: one machine's route can never dial another's
		const paths = routes.map((r) =>
			r.upstream && "path" in r.upstream ? r.upstream.path : "",
		);
		expect(paths.sort()).toEqual([LOCAL("host"), LOCAL(VM.ownerId)].sort());
	});

	test("stop on a machine that cannot be reached still removes the route and says the server stops by itself", async () => {
		const { service, driver } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		driver.runScript.mockRejectedValue(
			new NeoError("UNAVAILABLE", "ssh to the machine failed"),
		);
		const result = await service.stop("dev box");
		expect(result.state).toBe("stopped");
		expect(result.message).toMatch(/stops itself after 32 minutes without use/);
		expect(removed).toEqual([VM.ownerId]);
	});
});

describe("stop", () => {
	test("stops a server that is still being installed", async () => {
		let sawAbort = false;
		install = (o) =>
			new Promise<string>((_, reject) => {
				o.signal?.addEventListener("abort", () => {
					sawAbort = true;
					reject(new NeoError("UNAVAILABLE", "aborted"));
				});
			});
		const { service } = make();
		await service.start("host");
		await vi.waitFor(() => expect(scriptsRun()).toContain("install"));
		const result = await service.stop("host");
		expect(sawAbort).toBe(true);
		expect(result.state).toBe("stopped");
		expect(scriptsRun()).not.toContain("start");
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("stops one that neod does not know (nothing started it here) and clears a failed one", async () => {
		const { service } = make();
		const result = await service.stop("host");
		expect(result.state).toBe("stopped");
		expect(scriptsRun()).toEqual(["stop"]);
		install = () => "ERR DOWNLOAD no internet";
		await service.start("host");
		await settled(service, "host", "failed");
		await service.stop("host");
		expect((await service.status("host")).state).toBe("stopped");
	});
});

describe("idle shutdown and servers that end", () => {
	async function running_() {
		const made = make();
		await made.service.start("host");
		await settled(made.service, "host", "running");
		calls = [];
		audits = [];
		return made;
	}

	test("stops after the idle time without use, not before", async () => {
		probe = () => `RUNNING ${RS} 4.144.0 1200 1200`;
		const { service } = await running_();
		now += 20 * 60_000;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		probe = () => `RUNNING ${RS} 4.144.0 1740 1740`;
		now += 9 * 60_000;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		probe = () => `RUNNING ${RS} 4.144.0 1860 1860`;
		now += 2 * 60_000;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
		expect(scriptsRun().at(-1)).toBe("stop");
		expect(removed).toEqual(["host"]);
		expect(audits.at(-1)).toEqual({
			action: "vscode.idle-stop",
			target: "This host as user",
		});
	});

	test("use keeps it alive: the idle time counts from the last heartbeat", async () => {
		const { service } = await running_();
		now += 25 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 30 1500`;
		await service.tick();
		now += 6 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 390 1860`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		now += 25 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 1890 3360`;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("the idle time is the setting, read at every look", async () => {
		const { service } = await running_();
		idleMinutes = 5;
		now += 6 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 360 360`;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("a heartbeat that cannot be read stops nothing (neod cannot tell use from idleness; the server's own timer is the safety net)", async () => {
		const { service } = await running_();
		now += 40 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 -1 -1`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		probe = () => `RUNNING ${RS} 4.144.0 -1 2400`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		expect(scriptsRun()).toEqual(["probe", "probe"]);
	});

	test("a heartbeat file from an earlier run does not count: the time since the start caps the idleness", async () => {
		const { service } = await running_();
		now += 10 * 60_000;
		// the file says 3 days, the server was started 10 minutes ago
		probe = () => `RUNNING ${RS} 4.144.0 ${3 * 86_400} 600`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		now += 21 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 ${3 * 86_400} 1860`;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("a server that has ended is cleaned up: route removed, tunnel closed, state stopped", async () => {
		const made = make();
		await made.service.start("dev box");
		await settled(made.service, "dev box", "running");
		calls = [];
		audits = [];
		running = false;
		await made.service.tick();
		expect((await made.service.status("dev box")).state).toBe("stopped");
		expect(removed).toEqual([VM.ownerId]);
		expect(tunnels[0]?.closed).toBe(true);
		expect(scriptsRun()).toEqual(["probe"]);
		expect(audits).toEqual([
			{ action: "vscode.ended", target: "dev box as devuser" },
		]);
	});

	test("a machine that does not answer five rounds in a row is given up, one that answers again in between is not", async () => {
		const made = make();
		await made.service.start("dev box");
		await settled(made.service, "dev box", "running");
		const fail = () =>
			made.driver.runScript.mockRejectedValueOnce(
				new NeoError("UNAVAILABLE", "ssh failed"),
			);
		for (let i = 0; i < 4; i++) {
			fail();
			await made.service.tick();
		}
		probe = () => `RUNNING ${RS} 4.144.0 5 5`;
		await made.service.tick();
		for (let i = 0; i < 4; i++) {
			fail();
			await made.service.tick();
		}
		expect((await made.service.status("dev box")).state).toBe("running");
		fail();
		await made.service.tick();
		expect((await made.service.status("dev box")).state).toBe("stopped");
		expect(audits.at(-1)).toMatchObject({ action: "vscode.lost" });
		expect(removed).toEqual([VM.ownerId]);
	});

	test("the periodic look runs by itself once begun, and end() stops it and closes the tunnels but leaves the servers", async () => {
		vi.useFakeTimers();
		try {
			const made = make();
			const timed = new VsCodeService({
				driver: () => made.driver as never,
				gateway: () => made.gateway,
				locate: (t) => machines.get(t) as VsCodeMachine,
				locateOwner: () => undefined,
				clock: () => now,
				idleMinutes: () => idleMinutes,
				audit: () => undefined,
				health: async () => true,
				sleep: async () => undefined,
				tickMs: 1000,
			});
			timed.begin();
			timed.begin();
			timed.end();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("Desktop windows hold leases on the server", () => {
	const A = "11111111-1111-4111-8111-111111111111";
	const B = "22222222-2222-4222-8222-222222222222";
	async function running_() {
		const made = make();
		await made.service.start("host");
		await settled(made.service, "host", "running");
		calls = [];
		audits = [];
		return made;
	}

	test("a lease is only for a running server; the same window renews, another window adds", async () => {
		const { service } = make();
		expect(service.lease("host", A)).toBe(false);
		await service.start("host");
		await settled(service, "host", "running");
		expect(service.lease("host", A)).toBe(true);
		expect(service.lease("host", A)).toBe(true);
		expect(service.lease("host", B)).toBe(true);
		expect(service.lease("nobody", A)).toBe(false);
	});

	test("closing with stop stops the server when it was the only window: route, tunnel, state and the audit", async () => {
		const { service } = await running_();
		service.lease("host", A);
		const result = await service.windowClosed(
			"host",
			A,
			{ stop: true },
			{ actor: "owner", ip: "10.0.0.5" },
		);
		expect(result).toEqual({ stopped: true, others: 0 });
		expect((await service.status("host")).state).toBe("stopped");
		expect(scriptsRun().at(-1)).toBe("stop");
		expect(removed).toEqual(["host"]);
		expect(tunnels[0]?.closed).toBe(true);
		expect(audits.at(-1)).toEqual({
			actor: "owner",
			ip: "10.0.0.5",
			action: "vscode.stop",
			target: "This host as user",
		});
	});

	test("another window (of another device) keeps it running: nothing is stopped, the answer says how many", async () => {
		const { service } = await running_();
		service.lease("host", A);
		service.lease("host", B);
		const first = await service.windowClosed("host", A, { stop: true });
		expect(first).toEqual({ stopped: false, others: 1 });
		expect((await service.status("host")).state).toBe("running");
		expect(scriptsRun()).not.toContain("stop");
		// the last one then stops it
		expect(await service.windowClosed("host", B, { stop: true })).toEqual({
			stopped: true,
			others: 0,
		});
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("a window whose lease lapsed (browser gone) does not keep a server alive", async () => {
		const { service } = await running_();
		service.lease("host", A);
		service.lease("host", B);
		now += WINDOW_LEASE_TTL_MS + 1000;
		service.lease("host", B);
		expect(await service.windowClosed("host", B, { stop: true })).toEqual({
			stopped: true,
			others: 0,
		});
	});

	test("closing twice, or a server that is gone, is fine", async () => {
		const { service } = await running_();
		service.lease("host", A);
		await service.windowClosed("host", A, { stop: true });
		expect(await service.windowClosed("host", A, { stop: true })).toEqual({
			stopped: true,
			others: 0,
		});
		expect(await service.windowClosed("nobody", A, { stop: true })).toEqual({
			stopped: true,
			others: 0,
		});
	});

	test("the machine is gone: the record, tunnel and route are dropped without asking it", async () => {
		const { service } = await running_();
		service.lease("host", A);
		machines.delete("host");
		const result = await service.windowClosed("host", A, { stop: true });
		expect(result).toEqual({ stopped: true, others: 0 });
		expect(scriptsRun()).not.toContain("stop");
		expect(removed).toEqual(["host"]);
		expect(tunnels[0]?.closed).toBe(true);
	});

	test("closing without stop leaves it running, and it stops NO_WINDOW_STOP_MS after the last window if nobody uses it", async () => {
		const { service } = await running_();
		service.lease("host", A);
		expect(await service.windowClosed("host", A, { stop: false })).toEqual({
			stopped: false,
			others: 0,
		});
		// 9 minutes later, no use: still there
		now += NO_WINDOW_STOP_MS - 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 ${NO_WINDOW_STOP_MS / 1000 - 60} 9999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		now += 2 * 60_000;
		probe = () => `RUNNING ${RS} 4.144.0 ${NO_WINDOW_STOP_MS / 1000 + 60} 9999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
		expect(audits.at(-1)).toEqual({
			action: "vscode.window-stop",
			target: "This host as user",
		});
	});

	test("use of the editor (a tab) keeps it running past the window rule; a new window cancels the countdown", async () => {
		const { service } = await running_();
		service.lease("host", A);
		await service.windowClosed("host", A, { stop: false });
		now += NO_WINDOW_STOP_MS + 60_000;
		// the editor was used a minute ago
		probe = () => `RUNNING ${RS} 4.144.0 60 99999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
		service.lease("host", B);
		now += NO_WINDOW_STOP_MS + 60_000;
		probe = () =>
			`RUNNING ${RS} 4.144.0 ${NO_WINDOW_STOP_MS / 1000 + 600} 99999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
	});

	test("a lapsed lease starts the same countdown from the moment it lapsed", async () => {
		const { service } = await running_();
		service.lease("host", A);
		now += WINDOW_LEASE_TTL_MS + NO_WINDOW_STOP_MS + 1000;
		probe = () =>
			`RUNNING ${RS} 4.144.0 ${(WINDOW_LEASE_TTL_MS + NO_WINDOW_STOP_MS) / 1000} 99999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("stopped");
	});

	test("a server that never had a window follows the idle time only", async () => {
		const { service } = await running_();
		now += NO_WINDOW_STOP_MS + 60_000;
		probe = () =>
			`RUNNING ${RS} 4.144.0 ${NO_WINDOW_STOP_MS / 1000 + 60} 99999`;
		await service.tick();
		expect((await service.status("host")).state).toBe("running");
	});

	test("a start again after a stop begins without leases", async () => {
		const { service } = await running_();
		service.lease("host", A);
		await service.windowClosed("host", A, { stop: true });
		await service.start("host");
		await settled(service, "host", "running");
		expect(await service.windowClosed("host", A, { stop: false })).toEqual({
			stopped: false,
			others: 0,
		});
	});
});

describe("after a restart of neod", () => {
	test("the first look at a machine asks it whether a server runs and takes it over", async () => {
		running = true;
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 5 5`;
		routes = [
			{
				id: "zzzzzzzzzzzz",
				label: "code-dev-box",
				listener: "internal",
				owner: { kind: "vscode", id: VM.ownerId },
				upstream: {
					kind: "unix",
					path: LOCAL(VM.ownerId),
					scheme: "http",
				},
				access: { kind: "any" },
				auth: "neo",
				createdAt: 1,
				updatedAt: 1,
			},
		];
		const { service } = make();
		const status = await service.status("dev box");
		expect(status.state).toBe("running");
		expect(tunnelOpens).toEqual([
			{ target: "dev box", localSocket: LOCAL(VM.ownerId), remoteSocket: RS },
		]);
		// asked once: the next look does not ask again
		calls = [];
		await service.status("dev box");
		expect(calls).toEqual([]);
		expect(audits).toEqual([]);
	});

	test("recover takes over the servers behind the routes, and drops a route whose server or machine is gone", async () => {
		running = false;
		const route = (owner: string, label: string): GatewayRoute => ({
			id: owner
				.slice(0, 12)
				.padEnd(12, "a")
				.replace(/[^a-z0-9]/g, "a"),
			label,
			listener: "internal",
			owner: { kind: "vscode", id: owner },
			upstream: {
				kind: "unix",
				path: LOCAL(owner),
				scheme: "http",
			},
			access: { kind: "any" },
			auth: "neo",
			createdAt: 1,
			updatedAt: 1,
		});
		routes = [route("host", "code-neo"), route("deadbeef-0000", "code-gone")];
		const { service } = make();
		await service.recover();
		// the host has no server any more, and the other machine does not exist
		expect(removed.sort()).toEqual(["deadbeef-0000", "host"]);
		expect(routes).toEqual([]);
	});

	test("recover keeps the route of a server that still runs", async () => {
		running = true;
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 5 5`;
		routes = [
			{
				id: "aaaaaaaaaaaa",
				label: "code-neo",
				listener: "internal",
				owner: { kind: "vscode", id: "host" },
				upstream: {
					kind: "unix",
					path: LOCAL("host"),
					scheme: "http",
				},
				access: { kind: "any" },
				auth: "neo",
				createdAt: 1,
				updatedAt: 1,
			},
		];
		const { service } = make();
		await service.recover();
		expect(removed).toEqual([]);
		expect((await service.status("host")).state).toBe("running");
	});

	test("the window title names the machine; a machine that is gone has none", () => {
		const { service } = make();
		expect(service.nameOf("host")).toBe("VS Code (This host)");
		expect(service.nameOf(VM.ownerId)).toBe("VS Code (dev box)");
		expect(service.nameOf("unknown")).toBeUndefined();
	});
});

describe("the folder of a session", () => {
	test("is the pane's current directory when it is a usable absolute path, else null", async () => {
		const { service, driver } = make();
		expect(await service.folder("abcdefghij", "host")).toBe(
			"/home/user/my project",
		);
		expect(driver.paneCwd).toHaveBeenCalledWith("abcdefghij", undefined);
		await service.folder("abcdefghij", "dev box");
		expect(driver.paneCwd).toHaveBeenLastCalledWith("abcdefghij", "dev box");
		paneCwd = async () => "relative/dir";
		expect(await service.folder("abcdefghij", "host")).toBeNull();
		paneCwd = async () => "/bad\u0007dir";
		expect(await service.folder("abcdefghij", "host")).toBeNull();
		paneCwd = async () => null;
		expect(await service.folder("abcdefghij", "host")).toBeNull();
		paneCwd = async () => {
			throw new Error("ssh failed");
		};
		expect(await service.folder("abcdefghij", "host")).toBeNull();
	});
});

describe("a saved server", () => {
	const ID = "srv-0a1b2c3d";
	const server = (
		over: Partial<NonNullable<VsCodeMachine["server"]>> = {},
		unusable: string | null = null,
	): VsCodeMachine => ({
		ownerId: ID,
		target: ID,
		label: "web-02",
		user: "user",
		vm: false,
		unusable,
		ssh: { host: "192.168.1.50", port: 22 },
		server: { signIn: "neod-key", off: false, away: false, ...over },
	});
	const set = (...args: Parameters<typeof server>) =>
		machines.set(ID, server(...args));
	const later = () => new Promise((resolve) => setTimeout(resolve, 0));

	beforeEach(() => {
		set();
	});

	const run = async () => {
		const made = make();
		await made.service.start(ID);
		await settled(made.service, ID, "running");
		return made;
	};

	test("every script and the forward say that the target is a saved server; a machine's say nothing", async () => {
		const { service } = await run();
		expect(calls.map((c) => [c.target, c.savedServer])).toEqual(
			calls.map(() => [ID, true]),
		);
		expect(tunnelOpens).toEqual([
			expect.objectContaining({ target: ID, savedServer: true }),
		]);
		expect(service.running(ID).label).toBe(`code-${ID}`);
		expect(routes[0]).toMatchObject({
			owner: { kind: "vscode", id: ID },
			label: `code-${ID}`,
			auth: "neo",
			access: { kind: "any" },
		});
		calls.length = 0;
		tunnelOpens.length = 0;
		await service.start("dev box");
		await settled(service, "dev box", "running");
		expect(calls.some((c) => "savedServer" in c)).toBe(false);
		expect("savedServer" in (tunnelOpens[0] ?? {})).toBe(false);
	});

	test.each([
		[
			"a refusal of a script",
			"ERR START the server did not come up: ${IFS}evil",
		],
		["no answer", "evil.example.com welcomes you"],
	])("%s: nothing the server said is shown", async (_, said) => {
		start = () => said;
		const { service } = make();
		await service.start(ID);
		await settled(service, ID, "failed");
		const { message } = await service.status(ID);
		expect(message).not.toContain("evil");
		expect(errors).toEqual([]);
	});

	test("a system without a release is named without the server's words", async () => {
		detect = LINUX.replace("OS Linux", "OS evil");
		const { service } = make();
		await service.start(ID);
		await settled(service, ID, "failed");
		expect((await service.status(ID)).message).toBe(
			"VS Code server runs on Linux on x86_64 or arm64 only",
		);
	});

	test.each([
		["neod-key" as const, "switch VS Code off and on again for web-02"],
		["own-key" as const, "neod does not change a key of yours"],
		["password" as const, "neod signs in there with your password"],
	])(
		"a refused forward is said plainly (%s), without ssh's words",
		async (signIn, hint) => {
			set({ signIn });
			healthy = () => false;
			const { service, driver } = make();
			driver.openTunnel?.mockImplementation(async (o) => {
				tunnelOpens.push(o);
				const tunnel = new FakeTunnel();
				tunnels.push(tunnel);
				return tunnel;
			});
			await service.start(ID);
			await settled(service, ID, "failed");
			const { message } = await service.status(ID);
			expect(message).toContain("web-02 refused the connection");
			expect(message).toContain(hint);
			expect(tunnels[0]?.closed).toBe(true);
		},
	);

	test("asleep: the server and its route stay while a window holds it, and no error is noted", async () => {
		const { service } = await run();
		service.lease(ID, "w1");
		probe = () => {
			throw new NeoError("UNAVAILABLE", "web-02 does not answer");
		};
		running = true;
		for (let i = 0; i < 12; i++) {
			now += 60_000;
			service.lease(ID, "w1");
			await service.tick();
		}
		expect(routes).toHaveLength(1);
		expect((await service.status(ID)).state).toBe("running");
		expect(errors).toEqual([]);
		// the window is gone and the idle time has passed: given up, without asking it to stop
		now += 31 * 60_000;
		calls.length = 0;
		await service.tick();
		expect(routes).toEqual([]);
		expect(audits.map((a) => a.action)).toContain("vscode.lost");
		expect(scriptsRun()).not.toContain("stop");
	});

	test("silent: nothing is asked and no forward is tried until the session list has it back", async () => {
		const { service } = await run();
		service.lease(ID, "w1");
		set({ away: true }, "web-02 does not answer at the moment.");
		calls.length = 0;
		await service.tick();
		tunnels[0]?.drop();
		for (let i = 0; i < 3; i++) scheduled.at(-1)?.fn();
		await later();
		expect(calls).toEqual([]);
		expect(tunnelOpens).toHaveLength(1);
		expect(scheduled.map((s) => s.ms)).toEqual([1000, 2000, 4000, 8000]);
		set();
		scheduled.at(-1)?.fn();
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
	});

	test("an opened forward proves nothing: the pauses start again only once the server answers", async () => {
		const { service } = await run();
		tunnels[0]?.drop();
		scheduled.at(-1)?.fn();
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
		await later();
		tunnels[1]?.drop();
		expect(scheduled.at(-1)?.ms).toBe(2000);
		scheduled.at(-1)?.fn();
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(3));
		await later();
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 10 500`;
		await service.tick();
		tunnels[2]?.drop();
		expect((await service.status(ID)).state).toBe("running");
		expect(scheduled.at(-1)?.ms).toBe(1000);
	});

	test("switched off: no forward is opened, also not by a start or a reconnect that was on its way", async () => {
		const { service } = await run();
		tunnels[0]?.drop();
		set({ off: true }, "VS Code is off for web-02.");
		scheduled.at(-1)?.fn();
		await later();
		expect(tunnelOpens).toHaveLength(1);
		await service.drop(ID);
		await expect(service.start(ID)).rejects.toThrow("VS Code is off");
		expect(tunnelOpens).toHaveLength(1);
		expect(errors).toEqual([]);
	});

	test("let go while the forward is opening: it is closed, and no route is left", async () => {
		const { service, driver } = make();
		let open: (() => void) | undefined;
		const tunnel = new FakeTunnel();
		driver.openTunnel?.mockImplementation(
			() =>
				new Promise<FakeTunnel>((resolve) => {
					open = () => resolve(tunnel);
				}),
		);
		await service.start(ID);
		await vi.waitFor(() => expect(open).toBeDefined());
		const dropped = service.drop(ID);
		open?.();
		await dropped;
		expect(tunnel.closed).toBe(true);
		expect(routes).toEqual([]);
		expect(service.has(ID)).toBe(false);
	});

	test("drop asks the server nothing", async () => {
		const { service } = await run();
		calls.length = 0;
		await service.drop(ID);
		expect(calls).toEqual([]);
		expect(tunnels[0]?.closed).toBe(true);
		expect(routes).toEqual([]);
	});

	// The shared connection of the driver, as `VsCodeService` sees it: a hold that signs in and is let go.
	function held() {
		const made = make();
		const log: string[] = [];
		const line = { refuse: null as NeoError | null };
		Object.assign(made.driver, {
			holdServer: (target: string) => ({
				connect: async () => {
					log.push(`connect ${target}`);
					if (line.refuse) throw line.refuse;
				},
				release: () => {
					log.push("release");
				},
			}),
		});
		const runScript = made.driver.runScript.getMockImplementation();
		made.driver.runScript.mockImplementation(async (o) => {
			const result = await runScript?.(o);
			log.push(scriptsRun().at(-1) ?? "");
			if (!result) throw new Error("no runScript");
			return result;
		});
		return { ...made, log, line };
	}
	const running_ = async () => {
		const made = held();
		await made.service.start(ID);
		await settled(made.service, ID, "running");
		return made;
	};

	test("a start signs in once, before anything runs, and keeps the connection until the stop", async () => {
		const { service, log } = await running_();
		expect(log).toEqual([
			`connect ${ID}`,
			"probe",
			"detect",
			"install",
			"start",
		]);
		log.length = 0;
		await service.stop(ID);
		// the stop script still goes over it
		expect(log).toEqual([`connect ${ID}`, "stop", "release"]);
	});

	test("a start that fails lets the connection go, after its clean-up", async () => {
		start = () => "ERR START the server did not come up";
		const { service, log } = held();
		await service.start(ID);
		await settled(service, ID, "failed");
		expect(log.slice(-2)).toEqual(["stop", "release"]);
	});

	test("a sign-in that fails ends the start: nothing is installed and it is not tried again", async () => {
		const { service, log, line } = held();
		line.refuse = new NeoError("UNAVAILABLE", "web-02 did not answer in time");
		await service.start(ID);
		await settled(service, ID, "failed");
		expect((await service.status(ID)).message).toBe(
			"web-02 did not answer in time",
		);
		expect(log.filter((l) => l.startsWith("connect"))).toHaveLength(1);
		expect(log).not.toContain("install");
		expect(log.at(-1)).toBe("release");
		expect(errors).toEqual([]);
	});

	test("cut, and pressed again: the forward is opened now, not at the end of the pause", async () => {
		const { service, log } = await running_();
		tunnels[0]?.drop();
		expect(scheduled).toHaveLength(1);
		log.length = 0;
		await service.start(ID);
		expect(tunnelOpens).toHaveLength(2);
		expect(log).toEqual([`connect ${ID}`]);
		expect(scheduled[0]?.cancelled).toBe(true);
		// nothing to do while it stands
		await service.start(ID);
		expect(tunnelOpens).toHaveLength(2);
	});

	test("cut, pressed, and still away: the press is told, and the pauses go on", async () => {
		const { service, line } = await running_();
		tunnels[0]?.drop();
		line.refuse = new NeoError("UNAVAILABLE", "web-02 did not answer in time");
		await expect(service.start(ID)).rejects.toThrow("did not answer in time");
		expect(scheduled).toHaveLength(2);
		expect(scheduled.at(-1)?.cancelled).toBe(false);
		expect((await service.status(ID)).state).toBe("running");
	});

	test("silent, and pressed: it is tried all the same, and the session list is told that it answers", async () => {
		const { service } = await running_();
		tunnels[0]?.drop();
		set(
			{ away: true, pressable: true },
			"web-02 does not answer at the moment.",
		);
		await service.start(ID);
		expect(tunnelOpens).toHaveLength(2);
		expect(answered).toEqual([ID]);
		// a new start on a silent one runs as well
		await service.drop(ID);
		await service.start(ID);
		await settled(service, ID, "running");
	});

	test("a sign-in that is not settled: a press is refused and the pauses try nothing", async () => {
		const { service, log } = await running_();
		tunnels[0]?.drop();
		set({}, "neod asks nothing of web-02 until its sign-in is settled.");
		log.length = 0;
		scheduled.at(-1)?.fn();
		await later();
		await expect(service.start(ID)).rejects.toThrow("asks nothing");
		expect(log).toEqual([]);
		expect(tunnelOpens).toHaveLength(1);
	});

	test("let go, and neod stopping: the connection is let go without asking the server", async () => {
		const first = await running_();
		first.log.length = 0;
		await first.service.drop(ID);
		expect(first.log).toEqual(["release"]);
		running = false;
		const second = await running_();
		second.log.length = 0;
		second.service.end();
		expect(second.log).toEqual(["release"]);
	});

	test("after a restart a server that still runs is taken over on one sign-in", async () => {
		await run();
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 10 500`;
		const { service, log } = held();
		await service.recover();
		expect(log).toEqual([`connect ${ID}`, "probe"]);
		expect((await service.status(ID)).state).toBe("running");
	});

	test.each([
		["off", { off: true }],
		["silent", { away: true }],
	])(
		"after a restart one that is %s is asked nothing and its route goes",
		async (_, over) => {
			await run();
			set(over, "not now");
			calls.length = 0;
			const { service } = make();
			await service.recover();
			expect(calls).toEqual([]);
			expect(routes).toEqual([]);
		},
	);
});

// A VS Code whose forward is gone: however the next one is asked for, there is one try at a time and one pause armed.
describe("one reconnect at a time", () => {
	const ID = "srv-0a1b2c3d";
	const SERVER: VsCodeMachine = {
		ownerId: ID,
		target: ID,
		label: "web-02",
		user: "user",
		vm: false,
		unusable: null,
		ssh: { host: "192.168.1.50", port: 22 },
		server: { signIn: "neod-key", off: false, away: false },
	};
	const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

	/**
	 * A running VS Code of a saved server: the sign-in can be left hanging, and a second forward for the same socket ends the
	 * one that stands, as the real driver does.
	 */
	async function world() {
		machines.set(ID, SERVER);
		const made = make();
		const line = {
			connect: async (): Promise<void> => {},
			connects: 0,
		};
		const forwards = { opened: 0, cut: 0 };
		let live: FakeTunnel | undefined;
		Object.assign(made.driver, {
			holdServer: () => ({
				connect: () => {
					line.connects += 1;
					return line.connect();
				},
				release: () => {},
			}),
		});
		made.driver.openTunnel?.mockImplementation(async (o) => {
			tunnelOpens.push(o);
			if (live && !live.closed) {
				forwards.cut += 1;
				live.drop();
			}
			forwards.opened += 1;
			const tunnel = new FakeTunnel();
			live = tunnel;
			tunnel.onExit(() => {
				if (live === tunnel) live = undefined;
			});
			tunnels.push(tunnel);
			return tunnel;
		});
		await made.service.start(ID);
		await settled(made.service, ID, "running");

		const fired = new Set<(typeof scheduled)[number]>();
		const armed = () => scheduled.filter((t) => !t.cancelled && !fired.has(t));
		const fire = async () => {
			const next = armed()[0];
			if (!next) return false;
			fired.add(next);
			next.fn();
			await settle();
			return true;
		};
		/** Lets every pause that gets armed end, as time would. */
		const runOut = async () => {
			for (let i = 0; i < 20 && (await fire()); i += 1);
		};
		/** Cuts the forward; the sign-in that comes next hangs until it is let through or refused. */
		const cutAndHang = () => {
			let through: () => void = () => {};
			let refuse: () => void = () => {};
			const hanging = new Promise<void>((resolve, reject) => {
				through = () => resolve();
				refuse = () =>
					reject(new NeoError("UNAVAILABLE", "web-02 did not answer in time"));
			});
			hanging.catch(() => {});
			line.connect = () => hanging;
			live?.drop();
			Object.assign(forwards, { opened: 0, cut: 0 });
			line.connects = 0;
			return {
				refuse: () => refuse(),
				through: () => through(),
			};
		};
		const back = () => {
			line.connect = async () => {};
		};
		const press = () =>
			made.service.start(ID).then(
				() => "opened",
				(e: Error) => e.message,
			);
		return {
			...made,
			line,
			forwards,
			armed,
			fire,
			runOut,
			cutAndHang,
			back,
			press,
		};
	}

	test("two windows press while the computer is away: one sign-in, one pause, and one forward once it is back", async () => {
		const w = await world();
		const hang = w.cutAndHang();
		const first = w.press();
		const second = w.press();
		await settle();
		expect(w.line.connects).toBe(1);
		hang.refuse();
		expect(await first).toBe("web-02 did not answer in time");
		expect(await second).toBe("web-02 did not answer in time");
		expect(w.armed()).toHaveLength(1);
		w.back();
		await w.runOut();
		expect(w.forwards).toEqual({ opened: 1, cut: 0 });
		expect(w.armed()).toEqual([]);
	});

	test.each([
		["fails", "web-02 did not answer in time"],
		["works", "opened"],
	])(
		"a press while the try of a pause hangs joins it, and both learn that it %s",
		async (how, told) => {
			const w = await world();
			const hang = w.cutAndHang();
			await w.fire();
			const pressed = w.press();
			await settle();
			expect(w.line.connects).toBe(1);
			expect(w.armed()).toEqual([]);
			if (how === "works") hang.through();
			else hang.refuse();
			expect(await pressed).toBe(told);
			await settle();
			expect(w.armed()).toHaveLength(how === "works" ? 0 : 1);
			w.back();
			await w.runOut();
			expect(w.forwards).toEqual({ opened: 1, cut: 0 });
		},
	);

	test("stopped during a try: no forward is opened and no pause stays", async () => {
		const w = await world();
		const hang = w.cutAndHang();
		const pressed = w.press();
		await settle();
		w.back();
		await w.service.stop(ID);
		hang.through();
		await pressed;
		await settle();
		expect(w.forwards.opened).toBe(0);
		expect(w.armed()).toEqual([]);
		expect(routes).toEqual([]);
	});

	test.each([
		["removed or switched off", "drop" as const],
		["given up while it was away", "tick" as const],
	])(
		"%s during a try: what was let go arms nothing and opens nothing",
		async (_, how) => {
			const w = await world();
			const hang = w.cutAndHang();
			const pressed = w.press();
			await settle();
			if (how === "drop") await w.service.drop(ID);
			else {
				machines.set(ID, {
					...SERVER,
					server: { signIn: "neod-key", off: false, away: true },
				});
				now += 31 * 60_000;
				await w.service.tick();
			}
			expect(w.service.has(ID)).toBe(false);
			hang.refuse();
			await pressed;
			await settle();
			expect(w.armed()).toEqual([]);
			expect(w.forwards.opened).toBe(0);
		},
	);

	test("a machine that ends while a forward is opening is left alone: no pause, so nothing replaces a newer one's socket", async () => {
		const { service, driver } = make();
		await service.start("dev box");
		await settled(service, "dev box", "running");
		let fail: (e: Error) => void = () => {};
		driver.openTunnel?.mockImplementation(
			() =>
				new Promise<FakeTunnel>((_resolve, reject) => {
					fail = reject;
				}),
		);
		tunnels[0]?.drop();
		scheduled.at(-1)?.fn();
		await settle();
		running = false;
		await service.tick();
		expect(service.has(VM.ownerId)).toBe(false);
		const armedBefore = scheduled.length;
		fail(new Error("dev box is not running"));
		await settle();
		expect(scheduled).toHaveLength(armedBefore);
	});

	test("a forward that ends while the route is being made is opened again", async () => {
		const { service, gateway } = make();
		const put = gateway.putRoute.getMockImplementation();
		let made: () => void = () => {};
		gateway.putRoute.mockImplementation(async (input) => {
			await new Promise<void>((resolve) => {
				made = resolve;
			});
			if (!put) throw new Error("no putRoute");
			return put(input);
		});
		await service.start("dev box");
		await vi.waitFor(() => expect(gateway.putRoute).toHaveBeenCalled());
		tunnels[0]?.drop();
		// the pause may end before the route is there
		for (const pause of [...scheduled]) if (!pause.cancelled) pause.fn();
		const early = scheduled.length;
		made();
		await settled(service, "dev box", "running");
		const waiting = scheduled.slice(early).filter((t) => !t.cancelled);
		expect(waiting).toHaveLength(1);
		waiting[0]?.fn();
		await vi.waitFor(() => expect(tunnelOpens).toHaveLength(2));
	});

	test("a start that fails leaves no pause armed", async () => {
		healthy = () => false;
		const { service } = make();
		await service.start("dev box");
		await settled(service, "dev box", "failed");
		expect(scheduled.filter((t) => !t.cancelled)).toEqual([]);
	});
});

// Who uses the folders of VS Code on a machine: what a saved server's removal looks at.
describe("the mark of who uses the folders", () => {
	const probes = () =>
		calls.filter((c) => c.script === PROBE_SCRIPT).map((c) => c.args);

	test("a start names the owner, a look at a running server does not", async () => {
		const { service } = make();
		await service.start("host");
		await settled(service, "host", "running");
		expect(probes()).toEqual([["host", "start"]]);
		calls.length = 0;
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 10 500`;
		await service.tick();
		expect(probes()).toEqual([[]]);
	});

	test("a server found after a restart is marked as this owner's too", async () => {
		running = true;
		probe = () => `RUNNING ${RS} ${CODE_SERVER_VERSION} 10 500`;
		const { service } = make();
		await service.status("dev box");
		expect(probes()).toEqual([[VM.ownerId]]);
	});
});
