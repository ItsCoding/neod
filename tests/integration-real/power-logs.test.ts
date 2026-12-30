import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createRealHelper } from "../../packages/host/src/helper-client.js";
import type { HelperClient } from "../../packages/host/src/ports.js";
import {
	container,
	install,
	ok,
	releaseTarball,
	sh,
	skipRealHost,
} from "./helpers.js";

// Settings > Power & services and Logs on the dev target: the root helper, asked as the neo user through its socket, with the real
// systemd and the real journal of the container. Nothing here restarts the host or switches it off; that the look before it works with
// real unit names is shown on `service.restart`, which asks the same look.
const remote = `/var/tmp/neo-power-test-${process.pid}`;
const NODE = "/opt/neo/node/bin/node";
const SOCKET = "/run/neo-helper/helper.sock";
const RELAY = `const s=require("net").connect(process.argv[1]);s.on("error",()=>process.exit(3));process.stdin.pipe(s);s.pipe(process.stdout);s.on("close",()=>process.exit(0));`;
const TAG = `neo-log-test-${process.pid}`;

const helper = (): HelperClient =>
	createRealHelper({
		connect: () => {
			const child = spawn(
				"docker",
				["exec", "-i", "-u", "neo", container, NODE, "-e", RELAY, SOCKET],
				{ stdio: ["pipe", "pipe", "ignore"] },
			);
			const stream = Duplex.from({
				readable: child.stdout,
				writable: child.stdin,
			});
			stream.on("close", () => child.kill());
			return stream;
		},
		timeoutMs: 60_000,
	});

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
const invocation = (unit: string) =>
	sh(`systemctl show -p InvocationID --value ${unit}`).trim();

describe.skipIf(skipRealHost)("power, services and the log", () => {
	let work = "";
	beforeAll(() => {
		work = mkdtempSync(join(tmpdir(), "neo-power-test-"));
		execFileSync("tar", ["-xzf", releaseTarball(), "-C", work]);
		ok(["rm", "-rf", remote]);
		ok(["mkdir", "-p", remote]);
		execFileSync("docker", ["cp", `${work}/.`, `${container}:${remote}/`]);
		const result = install(remote, "--no-netflows");
		if (result.status !== 0)
			throw new Error(
				`install.sh failed (${result.status}): ${result.err}\n${result.out}`,
			);
	}, 20 * 60_000);

	afterAll(() => {
		sh(
			`systemctl stop neo-drive-looktest.service neo-looktest-dpkg.service neo-looktest-open.service 2>/dev/null; rm -rf ${remote}; true`,
		);
		if (work) rmSync(work, { recursive: true, force: true });
	});

	it("the helper restarts itself: the answer comes first, then a new process answers", async () => {
		const before = await helper().call("helper.ping", {});
		const answer = await helper().call("service.restart", {
			service: "helper",
		});
		expect(answer.ok).toBe(true);
		await pause(5000);
		const after = await helper().call("helper.ping", {});
		expect(after.startedAt).toBeGreaterThan(before.startedAt ?? 0);
	});

	it("a service of neod gets a new start, and only it", async () => {
		const active = sh("systemctl is-active neo-caddy.service || true").trim();
		if (active !== "active") {
			// what is switched off is not started this way
			await expect(
				helper().call("service.restart", { service: "caddy" }),
			).rejects.toMatchObject({ code: expect.any(String) });
			return;
		}
		// installed just now, and a service that started less than half a minute ago is not started again
		await pause(31_000);
		const caddy = invocation("neo-caddy.service");
		const neo = invocation("neo.service");
		await helper().call("service.restart", { service: "caddy" });
		await pause(8000);
		expect(invocation("neo-caddy.service")).not.toBe(caddy);
		expect(invocation("neo.service")).toBe(neo);
	});

	it("root work under a name that is only known by its beginning holds a restart back", async () => {
		sh("systemd-run --quiet --unit=neo-drive-looktest sleep 60");
		// the same service again only after half a minute
		await pause(31_000);
		await expect(
			helper().call("service.restart", { service: "helper" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		sh("systemctl stop neo-drive-looktest.service");
	});

	it("so do Debian's own upgrade and a package run by hand", async () => {
		const refused = () =>
			expect(
				helper().call("service.restart", { service: "helper" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
		// the unit of Debian under its own name, with nothing in it to install
		const dropIn = "/run/systemd/system/apt-daily-upgrade.service.d";
		sh(
			`mkdir -p ${dropIn} && printf '[Service]\\nExecStartPre=\\nExecStart=\\nExecStart=/bin/sleep 60\\n' > ${dropIn}/look.conf && systemctl daemon-reload && systemctl start --no-block apt-daily-upgrade.service && sleep 1`,
		);
		try {
			await refused();
		} finally {
			sh(
				`systemctl stop apt-daily-upgrade.service; rm -r ${dropIn}; systemctl daemon-reload`,
			);
		}
		// the lock dpkg and apt take, held the way they do
		sh(
			`systemd-run --quiet --unit=neo-looktest-dpkg perl -e 'use Fcntl; open(F, "+>>", "/var/lib/dpkg/lock-frontend") or die; my $l = pack("s s x![l!] l! l! i x![l!]", F_WRLCK, 0, 0, 0, 0); fcntl(F, F_SETLK, $l) or die; sleep 60' && sleep 1`,
		);
		// without the lock there is nothing to refuse
		expect(sh("systemctl is-active neo-looktest-dpkg.service").trim()).toBe(
			"active",
		);
		try {
			await refused();
		} finally {
			sh("systemctl stop neo-looktest-dpkg.service");
		}
	});

	it("a service with a socket starts again while somebody is connected to it", async () => {
		if (sh("systemctl is-active neo-memory.socket || true").trim() !== "active")
			return;
		const before = invocation("neo-memory.socket");
		sh(
			`systemd-run --quiet --unit=neo-looktest-open ${NODE} -e 'require("net").connect(process.argv[1]).on("error",()=>{});setTimeout(()=>{},30000)' "$(systemctl show -p Listen --value neo-memory.socket | cut -d' ' -f1)" && sleep 1`,
		);
		await helper().call("service.restart", { service: "memory" });
		await pause(8000);
		sh("systemctl stop neo-looktest-open.service 2>/dev/null; true");
		expect(invocation("neo-memory.socket")).not.toBe(before);
		expect(sh("systemctl is-active neo-memory.socket").trim()).toBe("active");
	});

	it("the log: newest first, a page back, what came since, and no secret in it", async () => {
		sh(
			`for i in 1 2 3 4 5 6; do echo "row $i password=Maple7River$i"; done | systemd-cat -t ${TAG}; journalctl --sync`,
		);
		const since = Math.floor(Date.now() / 1000) - 600;
		const ask = {
			source: "all",
			priority: 7,
			limit: 4,
			grep: "row ",
			since,
		} as const;
		const mine = (page: {
			entries: { identifier: string | null; message: string }[];
		}) =>
			page.entries
				.filter((entry) => entry.identifier === TAG)
				.map((entry) => entry.message);

		const first = await helper().call("journal.read", ask);
		expect(mine(first)).toEqual(
			[6, 5, 4, 3].map((i) => `row ${i} password=[hidden]`),
		);
		expect(first.more).toBe(true);
		const back = await helper().call("journal.read", {
			...ask,
			beforeCursor: first.older ?? undefined,
		});
		expect(mine(back)).toEqual([2, 1].map((i) => `row ${i} password=[hidden]`));
		// the search does not tell what is hidden
		await pause(1100);
		const guessed = await helper().call("journal.read", {
			...ask,
			grep: "Maple7River3",
		});
		expect(mine(guessed)).toEqual([]);

		sh(`echo "row 7" | systemd-cat -t ${TAG}; journalctl --sync`);
		const next = await helper().call("journal.read", {
			...ask,
			afterCursor: first.newer ?? undefined,
		});
		expect(mine(next)).toEqual(["row 7"]);
	});

	it("reading the helper's log adds nothing to it", async () => {
		const ask = { source: "helper", priority: 7, limit: 50 } as const;
		await helper().call("journal.read", ask);
		await pause(1500);
		const before = await helper().call("journal.read", ask);
		for (let i = 0; i < 3; i++) {
			await helper().call("journal.read", ask);
			await pause(500);
		}
		const after = await helper().call("journal.read", {
			...ask,
			afterCursor: before.newer ?? undefined,
		});
		expect(after.entries.map((entry) => entry.message)).toEqual([]);
	});

	it("a start of the host that is not kept is said to be missing", async () => {
		const { boots } = await helper().call("journal.boots", {});
		expect(boots[0]?.offset).toBe(0);
		await pause(1100);
		await expect(
			helper().call("journal.read", {
				source: "all",
				priority: 7,
				limit: 1,
				boot: -9,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});
});
