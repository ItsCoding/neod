import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostExec } from "@neo/host";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { readStatus, writeProgress, writeStatus } from "./files.js";
import { jobUnitProperties, SystemdRunner } from "./systemd-runner.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-sysd-"));
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const ID = "abcdef012345";

function fakeExec(
	reply: (
		file: string,
		args: string[],
	) => { code: number; stdout: string; stderr: string } = () => ({
		code: 0,
		stdout: "",
		stderr: "",
	}),
) {
	const calls: Array<{ file: string; args: string[] }> = [];
	const exec: HostExec = async (file, args) => {
		calls.push({ file, args });
		return reply(file, args);
	};
	return { exec, calls };
}

describe("SystemdRunner.start", () => {
	// m-e: the real-host test that starts a unit on the dev target takes the sandbox from the same function
	test("the sandbox of the unit is what jobUnitProperties gives, in one piece", async () => {
		const { exec, calls } = fakeExec();
		await new SystemdRunner({ root, exec }).start({
			id: ID,
			argv: ["true"],
			readWritePaths: ["/srv/exports"],
			stopTimeoutSec: 600,
		});
		const args = calls[0]?.args ?? [];
		const wanted = jobUnitProperties(
			ID,
			["/var/lib/neo", root, "/srv/exports"],
			600,
		);
		const at = args.indexOf(wanted[0] as string);
		expect(at).toBeGreaterThan(0);
		expect(args.slice(at, at + wanted.length)).toEqual(wanted);
		expect(wanted).toContain(`--property=RuntimeDirectory=neo-job-${ID}`);
		expect(wanted).toContain("--property=ProtectSystem=strict");
	});

	test("start passes the exact argv", async () => {
		const { exec, calls } = fakeExec();
		const runner = new SystemdRunner({ root, exec });
		await runner.start({
			id: ID,
			argv: [
				"/usr/bin/node",
				"/opt/neo/current/app/dist/jobs/entry.js",
				"iso.download",
				ID,
			],
			env: { NEO_HOST: "real", NEO_JOBS_DIR: root },
			readWritePaths: ["/var/lib/libvirt/images/neo-iso", "/srv/exports"],
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.file).toBe("systemd-run");
		expect(calls[0]?.args).toEqual([
			"--system",
			"--no-ask-password",
			"--quiet",
			"--collect",
			`--unit=neo-job-${ID}`,
			"--uid=neo",
			"--gid=neo",
			"--working-directory=/var/lib/neo",
			"--property=UMask=0077",
			"--property=NoNewPrivileges=yes",
			"--property=ProtectSystem=strict",
			"--property=ProtectHome=yes",
			"--property=PrivateTmp=yes",
			// the key of the job's boxes is kept in memory and goes with the unit, SIGKILL included
			`--property=RuntimeDirectory=neo-job-${ID}`,
			"--property=RuntimeDirectoryMode=0700",
			// The test root is outside /var/lib/neo, so it is writable too (M-12); under /var/lib/neo it is not repeated.
			`--property=ReadWritePaths=/var/lib/neo ${root} /var/lib/libvirt/images/neo-iso /srv/exports`,
			"--property=ProtectKernelTunables=yes",
			"--property=ProtectControlGroups=yes",
			"--property=RestrictSUIDSGID=yes",
			"--property=LockPersonality=yes",
			`--property=StandardOutput=append:${root}/${ID}/log`,
			`--property=StandardError=append:${root}/${ID}/log`,
			"--setenv=NEO_HOST=real",
			`--setenv=NEO_JOBS_DIR=${root}`,
			"--",
			"/usr/bin/node",
			"/opt/neo/current/app/dist/jobs/entry.js",
			"iso.download",
			ID,
		]);
	});

	// the unit that holds a backup layer on a second box: it needs its own folder and the lock folder, nothing else of the state
	test("a job can be given the state folder read-only: then only the paths it names are writable", async () => {
		const { exec, calls } = fakeExec();
		await new SystemdRunner({ root, exec }).start({
			id: ID,
			argv: ["true"],
			readWritePaths: [`${root}/${ID}`, "/var/lib/neo/locks"],
			stateReadOnly: true,
		});
		expect(calls[0]?.args).toContain(
			`--property=ReadWritePaths=${root}/${ID} /var/lib/neo/locks`,
		);
		expect(calls[0]?.args).toContain("--property=ProtectSystem=strict");
	});

	test("an offline job gets no network, any other job keeps it (M-14)", async () => {
		const offline = fakeExec();
		await new SystemdRunner({ root, exec: offline.exec }).start({
			id: ID,
			argv: ["true"],
			offline: true,
		});
		expect(offline.calls[0]?.args).toContain("--property=PrivateNetwork=yes");
		const online = fakeExec();
		await new SystemdRunner({ root, exec: online.exec }).start({
			id: ID,
			argv: ["true"],
		});
		expect(
			online.calls[0]?.args.some((a) => a.includes("PrivateNetwork")),
		).toBe(false);
	});

	test("an offline job is also confined: no capability, few system calls, no secrets (M-9, C-1)", async () => {
		const offline = fakeExec();
		await new SystemdRunner({
			root,
			exec: offline.exec,
			inaccessiblePaths: [
				"/var/lib/neo/secret.key",
				"/var/lib/neo/neo.db",
				"/etc/neo",
			],
		}).start({ id: ID, argv: ["true"], offline: true });
		const args = offline.calls[0]?.args ?? [];
		for (const property of [
			"RestrictAddressFamilies=AF_UNIX",
			"CapabilityBoundingSet=",
			"SystemCallFilter=@system-service",
			"SystemCallErrorNumber=EPERM",
			"ProtectProc=invisible",
			"ProtectKernelModules=yes",
			"ProtectKernelLogs=yes",
			"ProtectClock=yes",
			"RestrictNamespaces=yes",
			"InaccessiblePaths=-/var/lib/neo/secret.key -/var/lib/neo/neo.db -/etc/neo",
		])
			expect(args, property).toContain(`--property=${property}`);
		// /dev stays (KVM, later): the probe of M-8 is not fixed yet
		expect(args.some((a) => a.includes("PrivateDevices"))).toBe(false);

		const online = fakeExec();
		await new SystemdRunner({
			root,
			exec: online.exec,
			inaccessiblePaths: ["/var/lib/neo/secret.key"],
		}).start({ id: ID, argv: ["true"] });
		expect(
			online.calls[0]?.args.some(
				(a) =>
					a.includes("InaccessiblePaths") || a.includes("SystemCallFilter"),
			),
		).toBe(false);
	});

	test("inaccessible paths that systemd would read differently are refused", () => {
		const { exec } = fakeExec();
		for (const bad of ["relative", "/has space", '/q"uote', "/a/../b", "/"]) {
			expect(
				() => new SystemdRunner({ root, exec, inaccessiblePaths: [bad] }),
				bad,
			).toThrow(/read-write path/);
		}
	});

	test("a job whose children must not be signalled is stopped at its own process only", async () => {
		const { exec, calls } = fakeExec();
		const runner = new SystemdRunner({ root, exec });
		await runner.start({ id: ID, argv: ["true"], signalMainOnly: true });
		expect(calls[0]?.args).toContain("--property=KillMode=mixed");
		await runner.start({ id: ID, argv: ["true"] });
		expect(calls[1]?.args.join(" ")).not.toContain("KillMode");
	});

	// a unit ordered after a service is stopped before it: at a shutdown it still has it
	test("a unit can be ordered after a service", async () => {
		const { exec, calls } = fakeExec();
		const runner = new SystemdRunner({ root, exec });
		await runner.start({
			id: ID,
			argv: ["true"],
			after: ["libvirtd.service"],
		});
		expect(calls[0]?.args).toContain("--property=After=libvirtd.service");
		await runner.start({ id: ID, argv: ["true"] });
		expect(calls[1]?.args.join(" ")).not.toContain("After=");
	});

	test("a stop timeout is passed on, and a hostile one is refused", async () => {
		const { exec, calls } = fakeExec();
		const runner = new SystemdRunner({ root, exec });
		await runner.start({ id: ID, argv: ["true"], stopTimeoutSec: 600 });
		expect(calls[0]?.args).toContain("--property=TimeoutStopSec=600");
		for (const bad of [0, -1, 1.5, 3601, Number.NaN]) {
			await expect(
				runner.start({ id: ID, argv: ["true"], stopTimeoutSec: bad }),
				String(bad),
			).rejects.toMatchObject({ code: "INVALID" });
		}
		expect(calls).toHaveLength(1);
	});

	test("the job directory and an empty private log exist before the unit appends to it", async () => {
		const { exec } = fakeExec();
		await new SystemdRunner({ root, exec }).start({ id: ID, argv: ["true"] });
		expect(statSync(join(root, ID)).mode & 0o777).toBe(0o700);
		expect(statSync(join(root, ID, "log")).mode & 0o777).toBe(0o600);
	});

	test("a jobs root that systemd would read differently is refused", () => {
		const { exec } = fakeExec();
		for (const bad of ["relative", "/has space", '/q"uote', "/a/../b", "/"]) {
			expect(() => new SystemdRunner({ root: bad, exec }), bad).toThrow(
				/read-write path/,
			);
		}
		expect(
			() => new SystemdRunner({ root: "/var/lib/neo/jobs", exec }),
		).not.toThrow();
	});

	test.each([
		"short",
		"ABCDEF012345",
		"abcdef0123456",
		"abcdef01234/",
		"../abcdef01234",
		"abcdef 12345",
		"",
	])(
		"an id that is not 12 [a-z0-9] chars (%j) is refused before exec",
		async (id) => {
			const { exec, calls } = fakeExec();
			const runner = new SystemdRunner({ root, exec });
			await expect(runner.start({ id, argv: ["true"] })).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(runner.attach(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(runner.cancel(id)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(calls).toEqual([]);
		},
	);

	test.each([
		"relative/path",
		"/",
		"/var/lib//x",
		"/var/lib/x/",
		"/var/lib/../etc",
		"/var/./lib",
		"/has space",
		"/tab\there",
		"/new\nline",
		"-/dash",
		"+/plus",
		"/with\0nul",
		'/q"uote',
		"/s'ingle",
		"/back\\slash",
		"/ünï",
		"/$HOME",
		"",
	])(
		"a readWritePath %j that is relative or not normalised is refused before exec",
		async (path) => {
			const { exec, calls } = fakeExec();
			await expect(
				new SystemdRunner({ root, exec }).start({
					id: ID,
					argv: ["true"],
					readWritePaths: [path],
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(calls).toEqual([]);
		},
	);

	test("hostile environment names and values are refused", async () => {
		const { exec, calls } = fakeExec();
		const runner = new SystemdRunner({ root, exec });
		for (const env of <Record<string, string>[]>[
			{ "A=B": "x" },
			{ "A B": "x" },
			{ "": "x" },
			{ A: "x\ny" },
			{ A: "x\0y" },
		]) {
			await expect(
				runner.start({ id: ID, argv: ["true"], env }),
			).rejects.toMatchObject({
				code: "INVALID",
			});
		}
		await expect(runner.start({ id: ID, argv: [] })).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			runner.start({ id: ID, argv: ["a\0b"] }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
	});

	test("argv elements stay separate even when hostile", async () => {
		const { exec, calls } = fakeExec();
		const hostile = ["$(reboot)", "`id`", "a b;c", "--uid=0", "x\ny"];
		await new SystemdRunner({ root, exec }).start({
			id: ID,
			argv: ["/bin/true", ...hostile],
		});
		const args = calls[0]?.args ?? [];
		expect(args.slice(args.indexOf("--") + 1)).toEqual([
			"/bin/true",
			...hostile,
		]);
		expect(args.indexOf("--uid=0")).toBe(args.lastIndexOf("--uid=0"));
	});

	test("a failed systemd-run is UNAVAILABLE with its first line", async () => {
		const { exec } = fakeExec(() => ({
			code: 1,
			stdout: "",
			stderr:
				"Failed to start transient service unit: Interactive authentication required.\nsecond line",
		}));
		await expect(
			new SystemdRunner({ root, exec }).start({ id: ID, argv: ["true"] }),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("Interactive authentication required"),
		});
	});
});

describe("SystemdRunner.attach", () => {
	const show = (state: string, load = "loaded") => ({
		code: 0,
		stdout: `LoadState=${load}\nActiveState=${state}\nResult=success\n`,
		stderr: "",
	});

	test("attach reads the status file before systemctl", async () => {
		writeStatus(root, ID, {
			state: "succeeded",
			message: "done",
			result: { a: 1 },
		});
		const { exec, calls } = fakeExec(() => show("active"));
		const snap = await new SystemdRunner({ root, exec }).attach(ID);
		expect(snap).toEqual({
			id: ID,
			state: "succeeded",
			progress: 100,
			message: "done",
		});
		expect(calls).toEqual([]);
	});

	// the cancel writes its status before it stops the unit: the job is still undoing what it did (a merge of a machine's disks)
	test.each([
		["active", "running"],
		["deactivating", "running"],
		["inactive", "failed"],
		["failed", "failed"],
	])("a cancelled status with the unit %s is %s", async (active, expected) => {
		writeStatus(root, ID, {
			state: "failed",
			message: "cancelled",
			result: null,
		});
		const { exec } = fakeExec((_file, args) =>
			args.includes("--property=ActiveState")
				? { code: 0, stdout: `ActiveState=${active}\n`, stderr: "" }
				: show(active),
		);
		expect((await new SystemdRunner({ root, exec }).attach(ID))?.state).toBe(
			expected,
		);
	});

	test("a failed status is failed with its message", async () => {
		writeStatus(root, ID, { state: "failed", message: "boom", result: null });
		const { exec } = fakeExec();
		expect(await new SystemdRunner({ root, exec }).attach(ID)).toMatchObject({
			state: "failed",
			message: "boom",
		});
	});

	test.each(["active", "activating", "deactivating"])(
		"%s without status is running with the progress file",
		async (state) => {
			writeProgress(root, ID, { progress: 30, message: "Fetching", steps: [] });
			const { exec, calls } = fakeExec(() => show(state));
			const snap = await new SystemdRunner({ root, exec }).attach(ID);
			expect(snap).toEqual({
				id: ID,
				state: "running",
				progress: 30,
				message: "Fetching",
			});
			expect(calls[0]).toEqual({
				file: "systemctl",
				args: [
					"show",
					"--property=LoadState,ActiveState,Result",
					`neo-job-${ID}.service`,
				],
			});
		},
	);

	test("attach maps not-found without status to interrupted", async () => {
		const { exec } = fakeExec(() => show("inactive", "not-found"));
		expect(await new SystemdRunner({ root, exec }).attach(ID)).toMatchObject({
			id: ID,
			state: "interrupted",
		});
	});

	test.each(["inactive", "failed"])(
		"%s without status is interrupted",
		async (state) => {
			const { exec } = fakeExec(() => show(state));
			expect((await new SystemdRunner({ root, exec }).attach(ID))?.state).toBe(
				"interrupted",
			);
		},
	);

	test("an active-looking state of a unit that is not found is not running", async () => {
		const { exec } = fakeExec(() => show("active", "not-found"));
		expect((await new SystemdRunner({ root, exec }).attach(ID))?.state).toBe(
			"interrupted",
		);
	});

	test("a systemctl that fails is UNAVAILABLE, not a guess", async () => {
		const { exec } = fakeExec(() => ({
			code: 1,
			stdout: "",
			stderr: "Failed to connect to bus",
		}));
		await expect(
			new SystemdRunner({ root, exec }).attach(ID),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("SystemdRunner.cancel", () => {
	test("cancel claims the status first, then stops the unit", async () => {
		const { exec, calls } = fakeExec();
		await new SystemdRunner({ root, exec }).cancel(ID);
		expect(readStatus(root, ID)).toEqual({
			state: "failed",
			message: "cancelled",
			result: null,
		});
		expect(calls).toEqual([
			{
				file: "systemctl",
				args: ["stop", "--no-ask-password", `neo-job-${ID}.service`],
			},
		]);
	});

	test("a stop is given time to finish the undo of the job, not the 60 s of an ordinary call", async () => {
		const seen: Array<number | undefined> = [];
		const exec: HostExec = async (_file, _args, opts) => {
			seen.push(opts?.timeoutMs);
			return { code: 0, stdout: "", stderr: "" };
		};
		await new SystemdRunner({ root, exec }).cancel(ID);
		expect(seen[0]).toBeGreaterThanOrEqual(3_600_000);
	});

	test("a unit that is not loaded has already ended", async () => {
		const { exec } = fakeExec(() => ({
			code: 5,
			stdout: "",
			stderr: `Failed to stop neo-job-${ID}.service: Unit neo-job-${ID}.service not loaded.`,
		}));
		await expect(
			new SystemdRunner({ root, exec }).cancel(ID),
		).resolves.toBeUndefined();
	});

	test("another failure to stop is UNAVAILABLE", async () => {
		const { exec } = fakeExec(() => ({
			code: 1,
			stdout: "",
			stderr: "Interactive authentication required.",
		}));
		await expect(
			new SystemdRunner({ root, exec }).cancel(ID),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});
});

describe("SystemdRunner.active", () => {
	test.each([
		["active", true],
		["activating", true],
		["deactivating", true],
		["inactive", false],
		["failed", false],
	])("a unit that systemd calls %s: %s", async (state, expected) => {
		const { exec, calls } = fakeExec(() => ({
			code: 0,
			stdout: `ActiveState=${state}\n`,
			stderr: "",
		}));
		await expect(new SystemdRunner({ root, exec }).active(ID)).resolves.toBe(
			expected,
		);
		expect(calls[0]?.args).toEqual([
			"show",
			"--property=ActiveState",
			`neo-job-${ID}.service`,
		]);
	});

	test("no answer from systemd is not an ended unit", async () => {
		const { exec } = fakeExec(() => ({
			code: 1,
			stdout: "",
			stderr: "no bus",
		}));
		await expect(
			new SystemdRunner({ root, exec }).active(ID),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});
});
