import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	container,
	install,
	ok,
	releaseTarball,
	removeNeo,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { loginOnTarget } from "./vm-api.js";
import { removeContractLeftovers, rootVirsh } from "./vm-host.js";

// `machine.create` as the product runs it (M1 finding M-15): started and cancelled through the API of the installed
// neo.service, in a transient neo-job-<id> unit made by the SystemdRunner (user neo, sandboxed, no network, no
// secrets), against real libvirt. Every step pauses 8 s (NEO_JOB_STEP_DELAY_MS), so a test can look at the unit while
// it runs and cancel it between two steps. What it cannot do: cancel in the middle of a long `vol-clone` (the disks of
// a test are far too small for that); that path is covered by the unit tests with a fake driver.

const remote = `/var/tmp/neo-svc-test-${process.pid}`;
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;
const ISO = "ct-svc.iso";
const IMPORT_DIR = "/var/tmp/ct-svc-import";
const POOL_VMS = "/var/lib/libvirt/images/neo-vms";
const NVRAM = (name: string) =>
	`/var/lib/libvirt/qemu/nvram/${name}_VARS.qcow2`;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface JobBody {
	state: string;
	message: string;
	steps: { label: string; state: string }[];
	result: Record<string, unknown> | null;
}

describe.skipIf(skipRealHost)("machine.create through neo.service", () => {
	let work = "";
	let cookie = "";
	let csrf = "";

	function curl(args: string[]) {
		return run(["curl", "-sS", "--max-time", "60", ...args]);
	}
	function mutate(path: string, body: unknown) {
		const r = curl([
			"-X",
			"POST",
			"-H",
			"content-type: application/json",
			"-H",
			`origin: ${ORIGIN}`,
			"-H",
			`cookie: ${cookie}`,
			"-H",
			`x-neo-csrf: ${csrf}`,
			"-d",
			JSON.stringify(body),
			`http://127.0.0.1:8080/trpc/${path}`,
		]);
		return JSON.parse(r.out) as {
			result?: { data: Record<string, unknown> };
			error?: { message: string; data?: { code?: string } };
		};
	}
	function query<T>(path: string, input?: unknown): T {
		const r = curl([
			"-G",
			"-H",
			`cookie: ${cookie}`,
			...(input === undefined
				? []
				: ["--data-urlencode", `input=${JSON.stringify(input)}`]),
			`http://127.0.0.1:8080/trpc/${path}`,
		]);
		return JSON.parse(r.out).result.data as T;
	}
	const getJob = (id: string) => query<JobBody>("jobs.get", { id });
	const machines = () =>
		query<{ name: string; state: string; busy: { op: string } | null }[]>(
			"machines.list",
		);
	const machine = (name: string) => machines().find((m) => m.name === name);
	const unitActive = (id: string) =>
		run(["systemctl", "is-active", `neo-job-${id}.service`]).out.trim() ===
		"active";
	async function waitFor<T>(
		what: string,
		probe: () => T | null | false | undefined,
		timeoutMs: number,
	): Promise<T> {
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const value = probe();
			if (value) return value;
			if (Date.now() > deadline)
				throw new Error(`timed out waiting for ${what}`);
			await sleep(500);
		}
	}
	const waitFinal = (id: string, timeoutMs = 180_000) =>
		waitFor(
			`job ${id} to end`,
			() => {
				const job = getJob(id);
				return job.state === "running" || job.state === "queued" ? null : job;
			},
			timeoutMs,
		);
	const waitHealthy = () =>
		waitFor(
			"neo to answer",
			() =>
				run([
					"curl",
					"-fsS",
					"-o",
					"/dev/null",
					"http://127.0.0.1:8080/healthz",
				]).status === 0,
			60_000,
		);

	let opCounter = 0;
	const opId = () =>
		`00000000-0000-4000-8000-${String(++opCounter).padStart(12, "0")}`;
	const createInput = (
		name: string,
		source: Record<string, unknown>,
		over: Record<string, unknown> = {},
	) => ({
		opId: opId(),
		name,
		preset: "linux",
		source,
		vcpus: 1,
		memoryMiB: 256,
		diskGiB: 1,
		diskBus: "virtio",
		network: { kind: "nat" },
		startAfter: false,
		...over,
	});
	const startCreate = (
		name: string,
		source: Record<string, unknown>,
		over: Record<string, unknown> = {},
	) => {
		const answer = mutate("machines.create", createInput(name, source, over));
		expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
		return String(answer.result?.data.jobId);
	};
	const power = (name: string, action: string) =>
		mutate("machines.power", { name, action, opId: opId() });
	const volumes = () => rootVirsh(["vol-list", "--pool", "neo-vms"]).out;
	const inContainer = (path: string) => run(["test", "-e", path]).status === 0;

	/** A library image: a file made inside the container and uploaded into neo-iso. */
	function libraryImage(volume: string, file: string) {
		const bytes = Number(sh(`stat -c %s ${file}`).trim());
		expect(
			rootVirsh([
				"vol-create-as",
				"--pool",
				"neo-iso",
				"--name",
				volume,
				"--capacity",
				`${bytes}b`,
				"--format",
				"raw",
			]).status,
		).toBe(0);
		const up = rootVirsh([
			"vol-upload",
			"--pool",
			"neo-iso",
			"--vol",
			volume,
			"--file",
			file,
		]);
		expect(up.status, up.out).toBe(0);
	}

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-svc-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
	}, 60 * 60_000);

	afterAll(() => {
		run(["bash", "-c", "systemctl stop 'neo-job-*' 2>/dev/null; true"]);
		removeContractLeftovers();
		run(["rm", "-rf", IMPORT_DIR]);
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
	}, 300_000);

	it(
		"installs the release, switches machines on and signs in",
		async () => {
			const r = install(`${remote}/a`);
			expect(r.status, r.err + r.out).toBe(0);
			const token = SETUP_URL.exec(r.out)?.[1] ?? "";
			expect(token).not.toBe("");
			const post = (path: string, body: unknown) =>
				curl([
					"-i",
					"-X",
					"POST",
					"-H",
					"content-type: application/json",
					"-H",
					`origin: ${ORIGIN}`,
					"-d",
					JSON.stringify(body),
					`http://127.0.0.1:8080/trpc/${path}`,
				]).out;
			expect(post("auth.setup", { token, password: PASSWORD })).toContain(
				'"ok":true',
			);
			({ cookie, csrf } = loginOnTarget(PASSWORD));
			expect(cookie).not.toBe("");
			expect(csrf).not.toBe("");
			sh(
				"sed -i 's/^NEO_FEATURES=.*/NEO_FEATURES=home,terminal,settings,machines/' /etc/neo/neo.env && echo NEO_JOB_STEP_DELAY_MS=8000 >> /etc/neo/neo.env && systemctl restart neo.service",
			);
			await waitHealthy();
			removeContractLeftovers();
			// the library: an empty ISO
			expect(
				rootVirsh([
					"vol-create-as",
					"--pool",
					"neo-iso",
					"--name",
					ISO,
					"--capacity",
					`${2 ** 20}b`,
					"--format",
					"raw",
				]).status,
			).toBe(0);
			expect(Array.isArray(machines())).toBe(true);
		},
		30 * 60_000,
	);

	it(
		"makes and starts a machine from an ISO in a confined unit that cannot read neo's secrets",
		async () => {
			const jobId = startCreate(
				"ct-svc-iso",
				{ kind: "iso", image: { pool: "neo-iso", volume: ISO } },
				{ startAfter: true },
			);
			await waitFor("the job unit", () => unitActive(jobId), 30_000);

			// the unit is what the SystemdRunner asked for
			const show = sh(
				`systemctl show neo-job-${jobId}.service -p User -p PrivateNetwork -p NoNewPrivileges -p ProtectSystem -p RestrictAddressFamilies -p ProtectProc -p TimeoutStopUSec -p MainPID`,
			);
			expect(show).toContain("User=neo");
			expect(show).toContain("PrivateNetwork=yes");
			expect(show).toContain("NoNewPrivileges=yes");
			expect(show).toContain("ProtectSystem=strict");
			expect(show).toContain("ProtectProc=invisible");
			expect(show).toMatch(/TimeoutStopUSec=10min/);
			const pid = /MainPID=(\d+)/.exec(show)?.[1] ?? "";
			expect(Number(pid)).toBeGreaterThan(0);

			// Inside the mount namespace of the unit, as user neo: the vault key, the database and neo.env are not there to
			// read. (Outside the unit the same user reads the key.)
			const neoUid = sh("id -u neo").trim();
			const neoGid = sh("id -g neo").trim();
			expect(
				run(["cat", "/var/lib/neo/secret.key"], "neo").out.length,
				"the key is readable by neo outside the unit",
			).toBeGreaterThan(0);
			for (const path of [
				"/var/lib/neo/secret.key",
				"/var/lib/neo/neo.db",
				"/etc/neo/neo.env",
			]) {
				const inside = run([
					"nsenter",
					"--target",
					pid,
					"--mount",
					"-S",
					neoUid,
					"-G",
					neoGid,
					"cat",
					path,
				]);
				expect(inside.out, `${path} must not be readable inside the unit`).toBe(
					"",
				);
				expect(inside.status, path).not.toBe(0);
			}
			// ... and the network is only loopback
			const links = run([
				"nsenter",
				"--target",
				pid,
				"--net",
				"cat",
				"/proc/net/dev",
			]);
			expect(links.out).toMatch(/lo:/);
			expect(links.out).not.toMatch(/eth0|ens|br0|virbr/);

			const job = await waitFinal(jobId);
			expect(job.state, job.message).toBe("succeeded");
			expect(job.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
			await waitFor(
				"the machine to run",
				() => machine("ct-svc-iso")?.state === "running",
				60_000,
			);
			expect(inContainer(NVRAM("ct-svc-iso"))).toBe(true);
			// the unit ended with its job
			expect(unitActive(jobId)).toBe(false);
			// staging is gone
			expect(sh(`ls /var/lib/neo/staging 2>/dev/null | wc -l`).trim()).toBe(
				"0",
			);
		},
		10 * 60_000,
	);

	it(
		"imports a compact qcow2 (.xz) into a clean volume (I-4), and refuses images that point at other files (C-1)",
		async () => {
			ok(["mkdir", "-p", IMPORT_DIR]);
			sh(`chmod 755 ${IMPORT_DIR}`);
			// a good image: data at the start and at 40 MiB
			sh(
				`cd ${IMPORT_DIR} && qemu-img create -q -f qcow2 good.qcow2 64M && qemu-io -c 'write -P 0x5a 0 1M' -c 'write -P 0xa5 40M 1M' good.qcow2 >/dev/null && xz -k good.qcow2`,
			);
			libraryImage("ct-svc-good.qcow2.xz", `${IMPORT_DIR}/good.qcow2.xz`);
			// a qcow2 with the vault key as its backing file (reading it creates nothing)
			sh(
				`cd ${IMPORT_DIR} && qemu-img create -q -f qcow2 -b /var/lib/neo/secret.key -F raw backed.qcow2 1M`,
			);
			libraryImage("ct-svc-backed.qcow2", `${IMPORT_DIR}/backed.qcow2`);
			// a VMDK descriptor whose flat extent is the vault key
			sh(
				`cd ${IMPORT_DIR} && qemu-img create -q -f vmdk -o subformat=monolithicFlat flat.vmdk 1M && sed -i 's#"flat-flat.vmdk"#"/var/lib/neo/secret.key"#' flat.vmdk && grep -q secret.key flat.vmdk`,
			);
			libraryImage("ct-svc-flat.vmdk", `${IMPORT_DIR}/flat.vmdk`);
			const keyBefore = sh("sha256sum /var/lib/neo/secret.key");

			const good = startCreate(
				"ct-svc-imp",
				{
					kind: "import",
					image: { pool: "neo-iso", volume: "ct-svc-good.qcow2.xz" },
				},
				{ diskGiB: 1 },
			);
			const goodJob = await waitFinal(good);
			expect(goodJob.state, goodJob.message).toBe("succeeded");
			const file = `${POOL_VMS}/ct-svc-imp-disk0.qcow2`;
			const check = run(["qemu-img", "check", "-f", "qcow2", file]);
			expect(check.status, check.out + check.err).toBe(0);
			const info = JSON.parse(
				run(["qemu-img", "info", "--output=json", "-f", "qcow2", file]).out,
			) as {
				format: string;
				"virtual-size": number;
				"backing-filename"?: string;
			};
			expect(info.format).toBe("qcow2");
			expect(info["virtual-size"]).toBe(2 ** 30);
			expect(info["backing-filename"]).toBeUndefined();
			for (const [offset, byte] of [
				["0", "0x5a"],
				["40M", "0xa5"],
			] as const) {
				const read = run([
					"qemu-io",
					"-r",
					"-f",
					"qcow2",
					"-c",
					`read -P ${byte} ${offset} 1M`,
					file,
				]);
				expect(read.status, read.out + read.err).toBe(0);
			}
			// libvirt knows the volume as qcow2 of the right size, and QEMU accepts it
			const dump = rootVirsh([
				"vol-dumpxml",
				"--pool",
				"neo-vms",
				"--vol",
				"ct-svc-imp-disk0.qcow2",
			]);
			expect(dump.out).toContain("<format type='qcow2'/>");
			expect(dump.out).toContain(
				`<capacity unit='bytes'>${2 ** 30}</capacity>`,
			);
			const paused = rootVirsh(["start", "--domain", "ct-svc-imp", "--paused"]);
			expect(paused.status, paused.out).toBe(0);
			expect(rootVirsh(["destroy", "--domain", "ct-svc-imp"]).status).toBe(0);

			for (const [volume, name, why] of [
				["ct-svc-backed.qcow2", "ct-svc-bad1", /backing file/],
				["ct-svc-flat.vmdk", "ct-svc-bad2", /./],
			] as const) {
				const id = startCreate(name, {
					kind: "import",
					image: { pool: "neo-iso", volume },
				});
				const job = await waitFinal(id);
				expect(job.state, job.message).toBe("failed");
				expect(job.message).toMatch(why);
				expect(machine(name)).toBeUndefined();
				expect(volumes()).not.toContain(name);
				expect(sh(`ls /var/lib/neo/staging 2>/dev/null | wc -l`).trim()).toBe(
					"0",
				);
			}
			expect(sh("sha256sum /var/lib/neo/secret.key")).toBe(keyBefore);
		},
		15 * 60_000,
	);

	it(
		"cancel stops the unit, undoes the disk, and frees the name",
		async () => {
			const jobId = startCreate("ct-svc-cancel", { kind: "blank" });
			await waitFor("the job unit", () => unitActive(jobId), 30_000);
			// step 1 makes the disk at once and then pauses
			await waitFor(
				"the disk",
				() => volumes().includes("ct-svc-cancel-disk0.qcow2"),
				30_000,
			);
			const started = Date.now();
			const answer = mutate("jobs.cancel", { id: jobId });
			expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
			// well inside the stop timeout: SIGTERM, undo, exit
			expect(Date.now() - started).toBeLessThan(60_000);
			expect(getJob(jobId).state).toBe("cancelled");
			expect(unitActive(jobId)).toBe(false);
			expect(volumes()).not.toContain("ct-svc-cancel-disk0.qcow2");
			expect(machine("ct-svc-cancel")).toBeUndefined();
			// the name is free again
			const again = startCreate("ct-svc-cancel", { kind: "blank" });
			mutate("jobs.cancel", { id: again });
			expect(getJob(again).state).toBe("cancelled");
		},
		5 * 60_000,
	);

	it(
		"a clone holds its source across a restart of neo, owns its NVRAM, and outlives the source (I-5, I-6)",
		async () => {
			// the source stops, and a marker in its UEFI variables stands for a boot entry
			expect(power("ct-svc-iso", "forceOff").error).toBeUndefined();
			await waitFor(
				"the source to stop",
				() => machine("ct-svc-iso")?.state === "stopped",
				60_000,
			);
			const written = run([
				"qemu-io",
				"-f",
				"qcow2",
				"-c",
				"write -P 0xab 1M 4096",
				NVRAM("ct-svc-iso"),
			]);
			expect(written.status, written.err + written.out).toBe(0);

			const jobId = startCreate("ct-svc-clone", {
				kind: "clone",
				from: "ct-svc-iso",
			});
			await waitFor("the job unit", () => unitActive(jobId), 30_000);
			const refused = power("ct-svc-iso", "start");
			expect(refused.error?.data?.code).toBe("CONFLICT");

			// neo restarts while the unit keeps running: the claims come back
			sh("systemctl restart neo.service");
			expect(
				unitActive(jobId) || getJobSafe(jobId)?.state === "succeeded",
			).toBe(true);
			await waitHealthy();
			const after = power("ct-svc-iso", "start");
			expect(after.error?.data?.code, JSON.stringify(after)).toBe("CONFLICT");
			expect(
				mutate(
					"machines.create",
					createInput("ct-svc-clone", { kind: "blank" }),
				).error?.data?.code,
			).toBe("CONFLICT");

			const job = await waitFinal(jobId);
			expect(job.state, job.message).toBe("succeeded");
			// the claims are released once the unit has ended
			await waitFor(
				"the source to be free",
				() => machine("ct-svc-iso")?.busy === null,
				30_000,
			);

			// the clone has its own NVRAM file, with the marker, and the stock firmware file as its template
			expect(inContainer(NVRAM("ct-svc-clone"))).toBe(true);
			const read = run([
				"qemu-io",
				"-r",
				"-f",
				"qcow2",
				"-c",
				"read -P 0xab 1M 4096",
				NVRAM("ct-svc-clone"),
			]);
			expect(read.status, read.err + read.out).toBe(0);
			const xml = rootVirsh([
				"dumpxml",
				"--domain",
				"ct-svc-clone",
				"--inactive",
			]).out;
			expect(xml).toMatch(
				/<nvram template='\/usr\/share\/(AAVMF|OVMF)\/[^']+'/,
			);
			expect(xml).not.toContain("ct-svc-iso_VARS");
			expect(machine("ct-svc-clone")?.state).toBe("stopped");

			// the source goes, the clone still starts
			const gone = mutate("machines.delete", {
				name: "ct-svc-iso",
				deleteDisks: true,
				opId: opId(),
			});
			expect(gone.error, JSON.stringify(gone.error)).toBeUndefined();
			await waitFor(
				"the source to be gone",
				() => !machine("ct-svc-iso"),
				60_000,
			);
			expect(inContainer(NVRAM("ct-svc-iso"))).toBe(false);
			expect(power("ct-svc-clone", "start").error).toBeUndefined();
			await waitFor(
				"the clone to run",
				() => machine("ct-svc-clone")?.state === "running",
				60_000,
			);
		},
		15 * 60_000,
	);

	const getJobSafe = (id: string): JobBody | null => {
		try {
			return getJob(id);
		} catch {
			return null;
		}
	};
});
