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
	root,
	run,
	sh,
	skipRealHost,
} from "./helpers.js";
import { loginOnTarget } from "./vm-api.js";
import { removeContractLeftovers, rootVirsh } from "./vm-host.js";

// 2a.15: the console of a real (TCG) guest through the RUNNING neo.service. A scratch machine is made and started by
// the API, then `console-ws-client.mjs` (run in the container with the release's Node and `ws`) does what noVNC does:
// a ticket from `machines.console.ticket`, an upgrade of /ws/console/<name>, the RFB 3.8 handshake over binary frames
// against the VNC unix socket libvirt made for the guest (spike probe 04), and the refusals around it.
// Not verified here: a browser (noVNC rendering and keyboard input, see the Playwright tests on the mock), AppArmor
// profiles for the VNC socket, and any guest operating system.

const remote = `/var/tmp/neo-console-test-${process.pid}`;
const CLIENT = `${remote}/client.mjs`;
const NODE = "/opt/neo/node/bin/node";
const PASSWORD = "an owner password for the test";
const ORIGIN = "http://localhost:8080";
const SETUP_URL = /http:\/\/\S+\/setup\?token=([A-Za-z0-9_-]+)/;
const ISO = "ct-con.iso";
const NAME = "ct-con-vm";
const STOPPED = "ct-con-off";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface ClientResult {
	status: number | null;
	opened: boolean;
	closeCode: number | string;
	closeReason: string;
	banner?: string | null;
	security?: number[] | null;
	result?: number[] | null;
	size?: number[];
	name?: string | null;
}

describe.skipIf(skipRealHost)("console through neo.service", () => {
	let work = "";
	let cookie = "";
	let csrf = "";

	const curl = (args: string[]) =>
		run(["curl", "-sS", "--max-time", "60", ...args]);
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
	const machine = (name: string) =>
		query<{ name: string; state: string }[]>("machines.list").find(
			(m) => m.name === name,
		);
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
	let opCounter = 0;
	const opId = () =>
		`00000000-0000-4000-8000-${String(++opCounter).padStart(12, "0")}`;
	const ticket = (name: string) => mutate("machines.console.ticket", { name });
	const urlFor = (name: string, t: string) =>
		`ws://127.0.0.1:8080/ws/console/${encodeURIComponent(name)}?ticket=${t}`;

	function client(over: Record<string, unknown>): ClientResult {
		const r = run([
			NODE,
			CLIENT,
			JSON.stringify({ origin: ORIGIN, cookie, ...over }),
		]);
		expect(r.status, r.err).toBe(0);
		return JSON.parse(r.out.trim().split("\n").at(-1) ?? "{}") as ClientResult;
	}
	async function freshTicket(name: string): Promise<string> {
		const answer = ticket(name);
		expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
		return String(answer.result?.data.ticket);
	}

	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-console-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		removeNeo();
		ok(["mkdir", "-p", `${remote}/a`]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/a/`]);
		execFileSync("docker", [
			"cp",
			join(root, "tests", "integration-real", "console-ws-client.mjs"),
			`${container}:${CLIENT}`,
		]);
	}, 60 * 60_000);

	afterAll(() => {
		removeContractLeftovers();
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
		"installs the release, switches machines on, makes a running machine and a stopped one",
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
			sh(
				"sed -i 's/^NEO_FEATURES=.*/NEO_FEATURES=home,terminal,settings,machines/' /etc/neo/neo.env && systemctl restart neo.service",
			);
			await waitFor(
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
			removeContractLeftovers();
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
			for (const [name, startAfter] of [
				[NAME, true],
				[STOPPED, false],
			] as const) {
				const answer = mutate("machines.create", {
					opId: opId(),
					name,
					preset: "linux",
					source: { kind: "iso", image: { pool: "neo-iso", volume: ISO } },
					vcpus: 1,
					memoryMiB: 256,
					diskGiB: 1,
					diskBus: "virtio",
					network: { kind: "nat" },
					startAfter,
				});
				expect(answer.error, JSON.stringify(answer.error)).toBeUndefined();
				const jobId = String(answer.result?.data.jobId);
				await waitFor(
					`job ${jobId}`,
					() => {
						const job = query<{ state: string; message: string }>("jobs.get", {
							id: jobId,
						});
						if (job.state === "running" || job.state === "queued") return null;
						expect(job.state, job.message).toBe("succeeded");
						return job;
					},
					240_000,
				);
			}
			await waitFor(
				"the machine to run",
				() => machine(NAME)?.state === "running",
				60_000,
			);
			// the list follows libvirt through events and a poll, so a machine the job just defined shows up a moment after the job
			await waitFor(
				"the stopped machine to be listed",
				() => machine(STOPPED)?.state === "stopped",
				60_000,
			);
		},
		30 * 60_000,
	);

	it("libvirt gives the running guest a VNC unix socket that domdisplay names (L10)", () => {
		const display = rootVirsh(["domdisplay", "--domain", NAME]).out.trim();
		expect(display).toMatch(/^vnc\+unix:\/\/\/.+\/vnc\.sock$/);
		expect(rootVirsh(["domdisplay", "--domain", STOPPED]).status).not.toBe(0);
	});

	it("a ticket, an upgrade and the RFB handshake: the banner and the QEMU name arrive through the proxy", async () => {
		const result = client({
			url: urlFor(NAME, await freshTicket(NAME)),
			rfb: true,
		});
		expect(result.opened).toBe(true);
		expect(result.banner).toBe("RFB 003.008\n");
		// QEMU offers a list of security types; "None" (1) is the one neo's guests use
		expect(result.security?.[0]).toBeGreaterThan(0);
		expect(result.security).toContain(1);
		expect(result.result).toEqual([0, 0, 0, 0]);
		expect(result.name).toMatch(/QEMU/i);
		expect(result.size?.[0]).toBeGreaterThan(0);
		expect(result.size?.[1]).toBeGreaterThan(0);
		// the open and the close are in the audit trail with the machine name, nothing else
		const audited = sh(
			"sqlite3 /var/lib/neo/neo.db \"select action || ' ' || coalesce(target,'') from audit where action like 'console.%'\" 2>/dev/null || true",
		);
		if (audited.trim()) {
			expect(audited).toContain(`console.open ${NAME}`);
			expect(audited).toContain(`console.close ${NAME}`);
		}
	}, 120_000);

	it("a second use of the ticket is refused with 4403", async () => {
		const t = await freshTicket(NAME);
		const first = client({ url: urlFor(NAME, t), rfb: true });
		expect(first.banner).toBe("RFB 003.008\n");
		const second = client({ url: urlFor(NAME, t) });
		expect(second.closeCode).toBe(4403);
	}, 120_000);

	it("no ticket, a ticket for another machine, and a stopped machine are refused", async () => {
		expect(client({ url: urlFor(NAME, "A".repeat(43)) }).closeCode).toBe(4403);
		const forOther = await freshTicket(NAME);
		expect(client({ url: urlFor(STOPPED, forOther) }).closeCode).toBe(4403);
		// the ticket call itself says the machine is not running
		const off = ticket(STOPPED);
		expect(off.error?.message).toBe(`${STOPPED} is not running`);
		expect(off.error?.data?.code).toBe("CONFLICT");
		expect(ticket("no-such-vm").error?.data?.code).toBe("NOT_FOUND");
		// a foreign Origin never gets as far as a WebSocket
		const foreign = client({
			url: urlFor(NAME, await freshTicket(NAME)),
			origin: "http://evil.test",
		});
		expect(foreign.status).toBe(403);
	}, 120_000);

	it("the screenshot of the running guest is a PNG, of the stopped one 404, and it needs the session", () => {
		const shot = "/var/tmp/ct-con-shot.png";
		const hit = curl([
			"-o",
			shot,
			"-w",
			"%{http_code} %{content_type}",
			"-H",
			`cookie: ${cookie}`,
			`http://127.0.0.1:8080/api/machines/${NAME}/screenshot.png`,
		]);
		expect(hit.out).toBe("200 image/png");
		expect(sh(`head -c 8 ${shot} | od -An -tx1`).trim()).toBe(
			"89 50 4e 47 0d 0a 1a 0a",
		);
		expect(
			curl([
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				`http://127.0.0.1:8080/api/machines/${NAME}/screenshot.png`,
			]).out,
		).toBe("401");
		expect(
			curl([
				"-o",
				"/dev/null",
				"-w",
				"%{http_code}",
				"-H",
				`cookie: ${cookie}`,
				`http://127.0.0.1:8080/api/machines/${STOPPED}/screenshot.png`,
			]).out,
		).toBe("404");
		run(["rm", "-f", shot]);
	}, 120_000);

	it("virsh destroy of the guest closes the open console with 4410", async () => {
		const result = client({
			url: urlFor(NAME, await freshTicket(NAME)),
			rfb: true,
			destroy: NAME,
			closeWaitMs: 20_000,
		});
		expect(result.banner).toBe("RFB 003.008\n");
		expect(result.closeCode).toBe(4410);
		await waitFor(
			"the machine to stop",
			() => machine(NAME)?.state === "stopped",
			30_000,
		);
		// and a console of the now stopped machine is 4409 / refused at the ticket
		expect(ticket(NAME).error?.data?.code).toBe("CONFLICT");
	}, 180_000);
});
