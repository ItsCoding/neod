import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	copyTrpcWs,
	install,
	ok,
	releaseTarball,
	removeNeo,
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { Api, setEnv, waitFor } from "./vm-api.js";
import { removeContractLeftovers, rootVirsh } from "./vm-host.js";

// 2a.23: the whole phase 2a on a real host (the dev target: arm64, QEMU under TCG, no KVM, no AppArmor, no LAN bridge),
// as an Alpine VM through the RUNNING neo.service and its HTTP API, one ordered scenario. `vm-e2e-client.mjs` (run in
// the container with the release's Node) stands in for the browser: the chunked ISO upload and the tRPC subscriptions;
// `console-ws-client.mjs` does the noVNC handshake. Not verified here, only on the NUC: KVM, AppArmor, a real bridge,
// x86 guests, anything about a guest OS beyond "the CPU is busy and the framebuffer answers" (Alpine ignores ACPI
// shutdown under TCG until it has booted, spike section 7, so only forceOff is tested).

const remote = `/var/tmp/neo-vm-e2e-${process.pid}`;
const CLIENT = `${remote}/vm-e2e-client.mjs`;
const CONSOLE_CLIENT = `${remote}/console-ws-client.mjs`;
const ISO_FILE = `${remote}/alpine.iso`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const STATE_DIR = join(root, "install", "dev-target", ".state");
const CACHED_ISO = join(STATE_DIR, "alpine-virt-aarch64.iso");
const ALPINE_URL =
	"https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-virt-3.24.2-aarch64.iso";
const LIB_ISO = "alpine-virt-3.24.2-aarch64.iso";
const ALPINE = "e2e-alpine";
const TWO = "e2e-two";
const LIVE = "e2e-live";
const GIB = 2 ** 30;
const NEO_VMS = "/var/lib/libvirt/images/neo-vms";

interface MachineView {
	name: string;
	state: string;
	firmware?: string;
	disks?: { target: string; capacityBytes: number; path: string }[];
	cdroms?: { target: string; image: { volume: string } | null }[];
}
interface WatchLine {
	at: number;
	event: { kind: string; machine?: MachineView; machines?: MachineView[] };
}

/** The pinned checksum of the Alpine ISO (fixtures/alpine.sha256, "<sha256>  <file name>"). */
const pinnedSha = (): string =>
	readFileSync(
		join(root, "tests", "integration-real", "fixtures", "alpine.sha256"),
		"utf8",
	)
		.trim()
		.split(/\s+/)[0] ?? "";

const sha256Of = (file: string): string =>
	createHash("sha256").update(readFileSync(file)).digest("hex");

/** The ISO is cached on the Mac, downloaded once with curl and checked against the pinned checksum. */
function ensureAlpineIso(): void {
	if (existsSync(CACHED_ISO) && sha256Of(CACHED_ISO) === pinnedSha()) return;
	mkdirSync(STATE_DIR, { recursive: true });
	execFileSync("curl", ["-fsSL", "-o", CACHED_ISO, ALPINE_URL], {
		timeout: 600_000,
	});
	if (sha256Of(CACHED_ISO) !== pinnedSha()) {
		rmSync(CACHED_ISO, { force: true });
		throw new Error(
			"the downloaded Alpine ISO does not match fixtures/alpine.sha256",
		);
	}
}

describe.skipIf(skipRealHost)("phase 2a end to end on the dev target", () => {
	const api = new Api();
	let work = "";
	let watchSeq = 0;
	let watchFile = "";

	const client = (over: Record<string, unknown>, timeoutMs = 600_000) => {
		const r = run(
			[
				NODE,
				CLIENT,
				JSON.stringify({
					origin: ORIGIN,
					cookie: api.cookie,
					csrf: api.csrf,
					...over,
				}),
			],
			undefined,
			timeoutMs,
		);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}");
	};
	const consoleClient = (over: Record<string, unknown>) => {
		const r = run([
			NODE,
			CONSOLE_CLIENT,
			JSON.stringify({ origin: ORIGIN, cookie: api.cookie, ...over }),
		]);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as {
			opened: boolean;
			closeCode: number | string;
			banner?: string | null;
			size?: number[];
			name?: string | null;
		};
	};
	/** Starts machines.watch in the background of the container; every event lands in a file. */
	function startWatch(): string {
		watchSeq += 1;
		const out = `${remote}/watch-${watchSeq}.jsonl`;
		const arg = JSON.stringify({
			cmd: "watch",
			out,
			seconds: 3000,
			origin: ORIGIN,
			cookie: api.cookie,
		});
		run([
			"bash",
			"-c",
			`nohup ${NODE} ${CLIENT} '${arg}' >/dev/null 2>&1 </dev/null &`,
		]);
		return out;
	}
	const watched = (file: string): WatchLine[] => {
		const r = run(["cat", file]);
		if (r.status !== 0) return [];
		return r.out
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as WatchLine);
	};
	/** The states one machine was reported in, in order, without repeats. */
	const statesOf = (lines: WatchLine[], name: string): string[] => {
		const states: string[] = [];
		for (const { event } of lines) {
			const m =
				event.kind === "upsert"
					? event.machine
					: event.machines?.find((x) => x.name === name);
			if (m?.name === name && states.at(-1) !== m.state) states.push(m.state);
		}
		return states;
	};
	const machine = (name: string) =>
		api.query<MachineView[]>("machines.list").find((m) => m.name === name);
	const detail = (name: string) =>
		api.query<MachineView>("machines.get", { name });
	const waitState = (name: string, state: string, ms = 120_000) =>
		waitFor(`${name} to be ${state}`, () => machine(name)?.state === state, ms);
	const power = (name: string, action: string) =>
		api.do("machines.power", { name, action, opId: api.opId() });
	const domstate = (name: string) =>
		rootVirsh(["domstate", "--domain", name]).out.trim();
	const ticketOf = (name: string) =>
		String(api.do("machines.console.ticket", { name }).ticket);
	const wsUrl = (name: string, ticket: string) =>
		`ws://127.0.0.1:8080/ws/console/${encodeURIComponent(name)}?ticket=${ticket}`;
	const create = (
		name: string,
		source: unknown,
		startAfter: boolean,
		preset = "linux",
	) =>
		String(
			api.do("machines.create", {
				opId: api.opId(),
				name,
				preset,
				source,
				vcpus: 1,
				memoryMiB: 512,
				diskGiB: 1,
				diskBus: "virtio",
				network: { kind: "nat" },
				startAfter,
			}).jobId,
		);

	beforeAll(() => {
		ensureAlpineIso();
		work = mkdtempSync(join(tmpdir(), "neo-vm-e2e-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		for (const [from, to] of [
			["vm-e2e-client.mjs", CLIENT],
			["console-ws-client.mjs", CONSOLE_CLIENT],
		] as const)
			execFileSync("docker", [
				"cp",
				join(root, "tests", "integration-real", from),
				`${container}:${to}`,
			]);
		copyTrpcWs(remote);
		execFileSync("docker", ["cp", CACHED_ISO, `${container}:${ISO_FILE}`]);
	}, 60 * 60_000);

	afterAll(() => {
		run(["pkill", "-f", "vm-e2e-client.mjs"]);
		for (const name of [ALPINE, TWO, LIVE]) {
			rootVirsh(["destroy", "--domain", name]);
			rootVirsh([
				"undefine",
				"--domain",
				name,
				"--nvram",
				"--tpm",
				"--snapshots-metadata",
				"--checkpoints-metadata",
				"--managed-save",
			]);
		}
		sh(
			`rm -f ${NEO_VMS}/e2e-* ${NEO_VMS}/*.17[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]`,
		);
		removeContractLeftovers();
		rootVirsh(["vol-delete", "--pool", "neo-iso", "--vol", LIB_ISO]);
		run([
			"bash",
			`${remote}/a/neo/install/uninstall.sh`,
			"--purge-data",
			"--yes",
		]);
		removeNeo();
		run(["rm", "-rf", remote, "/etc/polkit-1/rules.d/50-neo-jobs.rules"]);
		run(["systemctl", "restart", "polkit.service"]);
		rmSync(work, { recursive: true, force: true });
	}, 600_000);

	it(
		"1. installs the arm64 release; verify.sh passes with the TCG warning",
		async () => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			api.signIn(r.out, PASSWORD);
			const verify = run(["bash", `${remote}/a/neo/install/verify.sh`]);
			expect(verify.status, verify.out).toBe(0);
			expect(verify.out).toContain("WARN  no KVM: VMs run under TCG");
			setEnv("NEO_FEATURES", "home,machines,terminal,settings");
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			const features = api.query<string[]>("features.list");
			expect(features).toContain("machines");
			removeContractLeftovers();
			rootVirsh(["vol-delete", "--pool", "neo-iso", "--vol", LIB_ISO]);
			watchFile = startWatch();
		},
		30 * 60_000,
	);

	it(
		"2. uploads the Alpine ISO in chunks (with one lost request); the job succeeds and the library lists it",
		async () => {
			const sent = client({
				cmd: "upload",
				file: ISO_FILE,
				name: LIB_ISO,
				resume: true,
			});
			expect(sent.conflictSeen).toBe(true);
			expect(sent.chunks).toBeGreaterThan(5);
			expect(sent.sha256).toBe(pinnedSha());
			const job = await api.job(String(sent.jobId), 10 * 60_000);
			expect(job.state, job.message).toBe("succeeded");
			const listed = api
				.query<{ name: string; pool: string; sizeBytes: number }[]>("iso.list")
				.find((i) => i.name === LIB_ISO);
			expect(listed?.pool).toBe("neo-iso");
			expect(listed?.sizeBytes).toBe(
				Number(sh(`stat -c %s ${ISO_FILE}`).trim()),
			);
			expect(rootVirsh(["vol-list", "--pool", "neo-iso"]).out).toContain(
				LIB_ISO,
			);
		},
		15 * 60_000,
	);

	it(
		"3. creates e2e-alpine from the ISO and starts it: steps done, UEFI, a qcow2 NVRAM file",
		async () => {
			const jobId = create(
				ALPINE,
				{ kind: "iso", image: { pool: "neo-iso", volume: LIB_ISO } },
				true,
			);
			const job = await api.job(jobId, 20 * 60_000);
			expect(job.state, job.message).toBe("succeeded");
			expect(job.steps.length).toBeGreaterThan(2);
			expect(job.steps.map((s) => s.state)).toEqual(
				job.steps.map(() => "done"),
			);
			await waitState(ALPINE, "running", 5 * 60_000);
			const m = detail(ALPINE);
			expect(m.firmware).toBe("uefi");
			const nvram = `/var/lib/libvirt/qemu/nvram/${ALPINE}_VARS.qcow2`;
			expect(rootVirsh(["dumpxml", "--domain", ALPINE]).out).toContain(nvram);
			expect(sh(`qemu-img info -U ${nvram}`)).toMatch(/file format: qcow2/);
		},
		30 * 60_000,
	);

	it(
		"4. the guest runs: domstate stays running, statsLive shows CPU above 0, the screenshot is a PNG",
		() => {
			const point = client(
				{ cmd: "stats", name: ALPINE, timeoutMs: 120_000 },
				180_000,
			);
			expect(point.cpuPercent).toBeGreaterThan(0);
			expect(domstate(ALPINE)).toBe("running");
			const shot = "/var/tmp/e2e-shot.png";
			const hit = api.curl([
				"-o",
				shot,
				"-w",
				"%{http_code} %{content_type}",
				"-H",
				`cookie: ${api.cookie}`,
				`http://127.0.0.1:8080/api/machines/${ALPINE}/screenshot.png`,
			]);
			expect(hit.out).toBe("200 image/png");
			expect(sh(`head -c 8 ${shot} | od -An -tx1`).trim()).toBe(
				"89 50 4e 47 0d 0a 1a 0a",
			);
			run(["rm", "-f", shot]);
			expect(domstate(ALPINE)).toBe("running");
		},
		6 * 60_000,
	);

	it(
		"5. console: ticket, upgrade from loopback, RFB banner and ServerInit; a reused ticket is refused with 4403",
		() => {
			const ticket = ticketOf(ALPINE);
			const first = consoleClient({ url: wsUrl(ALPINE, ticket), rfb: true });
			expect(first.opened).toBe(true);
			expect(first.banner).toBe("RFB 003.008\n");
			expect(first.size?.[0]).toBeGreaterThan(0);
			expect(first.name).toMatch(/QEMU/i);
			const reused = consoleClient({ url: wsUrl(ALPINE, ticket) });
			expect(reused.closeCode).toBe(4403);
		},
		5 * 60_000,
	);

	it(
		"6. power: pause, resume, forceOff; machines.watch delivered every change",
		async () => {
			power(ALPINE, "pause");
			await waitState(ALPINE, "paused");
			power(ALPINE, "resume");
			await waitState(ALPINE, "running");
			power(ALPINE, "forceOff");
			await waitState(ALPINE, "stopped");
			// the events are hints and arrive a moment after the change
			await waitFor(
				"watch to report pause, resume and stop",
				() => {
					const states = statesOf(watched(watchFile), ALPINE);
					const tail = states.join(">");
					return /paused.*running.*stopped$/.test(tail) ? states : null;
				},
				30_000,
			);
		},
		10 * 60_000,
	);

	it(
		"7. snapshots: a stopped one on the Linux machine (a live one is refused with the clipboard reason); on a machine without the clipboard channel a stopped one, a live one with memory, revert both ways, delete both",
		async () => {
			const snapOn = (name: string, snapshot: string, memory: boolean) =>
				api.do(
					"machines.snapshots.create",
					{ name, snapshot, description: "", memory, opId: api.opId() },
					1500,
				) as { name: string; includesMemory: boolean };
			const revertOn = (name: string, snapshot: string) =>
				api.do(
					"machines.snapshots.revert",
					{ name, snapshot, opId: api.opId() },
					1500,
				);
			const deleteOn = (name: string, snapshot: string) =>
				api.do(
					"machines.snapshots.delete",
					{ name, snapshot, opId: api.opId() },
					1500,
				);
			const snapshotsOf = (name: string) =>
				api.query<{ name: string }[]>("machines.snapshots.list", { name });

			// The Linux preset has the clipboard channel (qemu-vdagent). QEMU cannot save the running state of such a
			// machine ("The vdagent chardev doesn't yet support migration"), so a live snapshot is refused up front with
			// the reason, and a snapshot of the stopped machine works (found by this very test, see the 2a.13 card).
			expect(snapOn(ALPINE, "s-off", false)).toMatchObject({
				name: "s-off",
				includesMemory: false,
			});
			power(ALPINE, "start");
			await waitState(ALPINE, "running", 5 * 60_000);
			const support = detail(ALPINE).snapshots;
			expect(support?.live.allowed).toBe(false);
			expect(support?.live.reason).toContain("clipboard channel");
			const refused = api.mutate("machines.snapshots.create", {
				name: ALPINE,
				snapshot: "s-live",
				description: "",
				memory: true,
				opId: api.opId(),
			});
			expect(refused.error?.data?.neoCode).toBe("CONFLICT");
			expect(refused.error?.message).toContain("clipboard channel");
			power(ALPINE, "forceOff");
			await waitState(ALPINE, "stopped");
			revertOn(ALPINE, "s-off");
			expect(machine(ALPINE)?.state).toBe("stopped");
			deleteOn(ALPINE, "s-off");
			expect(snapshotsOf(ALPINE)).toEqual([]);

			// A machine of the "other" preset has no clipboard channel: the whole round trip with memory.
			const jobId = create(
				LIVE,
				{ kind: "iso", image: { pool: "neo-iso", volume: LIB_ISO } },
				false,
				"other",
			);
			const job = await api.job(jobId, 20 * 60_000);
			expect(job.state, job.message).toBe("succeeded");
			expect(snapOn(LIVE, "s-off", false)).toMatchObject({
				name: "s-off",
				includesMemory: false,
			});
			power(LIVE, "start");
			await waitState(LIVE, "running", 5 * 60_000);
			expect(detail(LIVE).snapshots?.live.allowed).toBe(true);
			expect(snapOn(LIVE, "s-live", true)).toMatchObject({
				name: "s-live",
				includesMemory: true,
			});
			revertOn(LIVE, "s-off");
			await waitState(LIVE, "stopped", 5 * 60_000);
			revertOn(LIVE, "s-live");
			await waitState(LIVE, "running", 10 * 60_000);
			deleteOn(LIVE, "s-live");
			deleteOn(LIVE, "s-off");
			expect(snapshotsOf(LIVE)).toEqual([]);
			power(LIVE, "forceOff");
			await waitState(LIVE, "stopped");
			api.do(
				"machines.delete",
				{ name: LIVE, deleteDisks: true, opId: api.opId() },
				300,
			);
			// the Linux machine runs again for the hardware step
			power(ALPINE, "start");
			await waitState(ALPINE, "running", 5 * 60_000);
		},
		60 * 60_000,
	);

	it(
		"8. hardware: the disk of the running machine grows to 2 GiB, a smaller size is INVALID, the CD ejects and inserts",
		async () => {
			const disk = detail(ALPINE).disks?.[0];
			expect(disk?.target).toBe("vda");
			const grown = api.do<{ capacityBytes: number }>("machines.disks.expand", {
				name: ALPINE,
				target: "vda",
				newSizeGiB: 2,
				opId: api.opId(),
			});
			expect(grown.capacityBytes).toBe(2 * GIB);
			expect(detail(ALPINE).disks?.[0]?.capacityBytes).toBe(2 * GIB);
			const smaller = api.mutate("machines.disks.expand", {
				name: ALPINE,
				target: "vda",
				newSizeGiB: 1,
				opId: api.opId(),
			});
			expect(smaller.error?.data?.neoCode).toBe("INVALID");
			expect(detail(ALPINE).disks?.[0]?.capacityBytes).toBe(2 * GIB);
			const cd = detail(ALPINE).cdroms?.[0];
			expect(cd?.image?.volume).toBe(LIB_ISO);
			api.do("machines.cdrom.set", {
				name: ALPINE,
				target: cd?.target,
				image: null,
				opId: api.opId(),
			});
			expect(detail(ALPINE).cdroms?.[0]?.image).toBeNull();
			api.do("machines.cdrom.set", {
				name: ALPINE,
				target: cd?.target,
				image: { pool: "neo-iso", volume: LIB_ISO },
				opId: api.opId(),
			});
			expect(detail(ALPINE).cdroms?.[0]?.image?.volume).toBe(LIB_ISO);
		},
		20 * 60_000,
	);

	it(
		"9. neo restarts during a create job and the job still succeeds; machines.watch survives libvirtd restarting",
		async () => {
			// slow the job down so that the restart really lands in the middle of it
			setEnv("NEO_JOB_STEP_DELAY_MS", "8000");
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			const jobId = create(TWO, { kind: "blank" }, false);
			await waitFor(
				"the job to be running",
				() =>
					api.query<{ state: string }>("jobs.get", { id: jobId }).state ===
					"running",
				60_000,
				250,
			);
			sh("systemctl restart neo.service");
			await api.waitHealthy();
			const job = await api.job(jobId, 10 * 60_000);
			expect(job.state, job.message).toBe("succeeded");
			expect(machine(TWO)?.state).toBe("stopped");
			// back to normal speed, a fresh watch (the old one ended with neo)
			sh(
				"sed -i '/^NEO_JOB_STEP_DELAY_MS=/d' /etc/neo/neo.env && systemctl restart neo.service",
			);
			await api.waitHealthy();
			const file = startWatch();
			await waitFor(
				"the first snapshot event",
				() => watched(file).length > 0,
				30_000,
			);
			const beforeRestart = watched(file).length;
			sh("systemctl restart libvirtd");
			await waitFor(
				"libvirtd to answer",
				() => rootVirsh(["list", "--all", "--name"]).status === 0,
				60_000,
			);
			// neo reconnects its event stream and then sends the machines again as a fresh snapshot (the resync); that is the
			// moment from which a change has to reach the watch. (A blind sleep stood here before.)
			await waitFor(
				"the watch to resync after libvirtd restarted",
				() =>
					watched(file)
						.slice(beforeRestart)
						.some((line) => line.event.kind === "snapshot"),
				90_000,
			);
			const before = watched(file).length;
			power(ALPINE, "pause");
			await waitState(ALPINE, "paused");
			power(ALPINE, "resume");
			await waitState(ALPINE, "running");
			try {
				await waitFor(
					"watch to report the changes after libvirtd restarted",
					() => {
						const after = watched(file).slice(before);
						const states = statesOf(after, ALPINE);
						return states.includes("paused") && states.at(-1) === "running";
					},
					60_000,
				);
			} catch (error) {
				// What a failure needs to be read from: did the client outlive the restart, and what did it hear.
				const alive = run(["pgrep", "-f", "vm-e2e-client.mjs"]).status === 0;
				const heard = watched(file)
					.slice(before)
					.map(
						(line) => `${line.event.kind}:${statesOf([line], ALPINE).at(0)}`,
					);
				throw new Error(
					`${error instanceof Error ? error.message : String(error)} (watch client ${alive ? "alive" : "gone"}; events after the resync: ${heard.join(" ") || "none"})`,
				);
			}
		},
		40 * 60_000,
	);

	it(
		"10. deleting both machines with their disks leaves no volumes, overlays or NVRAM; uninstall keeps libvirt",
		async () => {
			for (const name of [ALPINE, TWO])
				api.do(
					"machines.delete",
					{ name, deleteDisks: true, opId: api.opId() },
					300,
				);
			await waitFor(
				"both machines to be gone",
				() =>
					api
						.query<MachineView[]>("machines.list")
						.every((m) => !m.name.startsWith("e2e-")),
				60_000,
			);
			const volumes = rootVirsh(["vol-list", "--pool", "neo-vms"]).out;
			expect(volumes).not.toMatch(/e2e-/);
			expect(volumes).not.toMatch(/\.\d{10}\b/);
			expect(sh(`ls ${NEO_VMS}`)).not.toMatch(/e2e-|\.\d{10}$/m);
			expect(sh("ls /var/lib/libvirt/qemu/nvram/ || true")).not.toMatch(/e2e-/);
			expect(rootVirsh(["list", "--all", "--name"]).out).not.toMatch(/e2e-/);
			run(["pkill", "-f", "vm-e2e-client.mjs"]);
			const bye = run([
				"bash",
				`${remote}/a/neo/install/uninstall.sh`,
				"--purge-data",
				"--yes",
			]);
			expect(bye.status, bye.err + bye.out).toBe(0);
			expect(run(["systemctl", "is-active", "libvirtd"]).out.trim()).toBe(
				"active",
			);
			expect(rootVirsh(["pool-info", "--pool", "neo-vms"]).status).toBe(0);
		},
		15 * 60_000,
	);
});
