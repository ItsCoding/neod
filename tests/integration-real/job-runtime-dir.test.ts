import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { ok, run, skipRealHost } from "./helpers.js";
import { ensureVmHost } from "./vm-host.js";

// The ssh key of a job's boxes lives in the unit's own runtime directory (memory, mode 0700, owned by the job's user) and systemd removes
// it when the unit ends, SIGKILL included: `SystemdRunner` starts a job with `--property=RuntimeDirectory=neo-job-<id>` and
// `RuntimeDirectoryMode=0700` and the job writes the key to `$RUNTIME_DIRECTORY`. This runs a unit with the properties of the runner
// (the sandbox ones too: ProtectSystem=strict leaves the unit's own runtime directory writable) on the dev target.

const ID = "ctjobkey0001";
const UNIT = `neo-job-${ID}`;
const DIR = `/run/${UNIT}`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until(what: string, test: () => boolean): Promise<void> {
	for (let i = 0; i < 100; i++) {
		if (test()) return;
		await sleep(200);
	}
	throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(skipRealHost)("the runtime directory of a job unit", () => {
	beforeAll(() => {
		ensureVmHost();
		run(["systemctl", "kill", "--signal=SIGKILL", `${UNIT}.service`]);
		run(["systemctl", "reset-failed", `${UNIT}.service`]);
	}, 900_000);
	afterAll(() => {
		run(["systemctl", "kill", "--signal=SIGKILL", `${UNIT}.service`]);
	});

	test("a job gets its key there, and the key is gone after the unit is killed with SIGKILL", async () => {
		ok([
			"systemd-run",
			"--system",
			"--no-ask-password",
			"--quiet",
			"--collect",
			`--unit=${UNIT}`,
			"--uid=neo",
			"--gid=neo",
			"--working-directory=/var/lib/neo",
			"--property=UMask=0077",
			"--property=NoNewPrivileges=yes",
			"--property=ProtectSystem=strict",
			"--property=ProtectHome=yes",
			"--property=PrivateTmp=yes",
			`--property=RuntimeDirectory=${UNIT}`,
			"--property=RuntimeDirectoryMode=0700",
			"--property=ReadWritePaths=/var/lib/neo",
			"--property=ProtectKernelTunables=yes",
			"--property=ProtectControlGroups=yes",
			"--property=RestrictSUIDSGID=yes",
			"--property=LockPersonality=yes",
			"--property=StandardOutput=null",
			"--property=StandardError=null",
			"--",
			"sh",
			"-c",
			'printf %s "$RUNTIME_DIRECTORY" > "$RUNTIME_DIRECTORY/where" && umask 077 && mkdir "$RUNTIME_DIRECTORY/neo-box-AbC123" && echo job-key > "$RUNTIME_DIRECTORY/neo-box-AbC123/id" && exec sleep 600',
		]);
		await until(
			"the key",
			() => run(["test", "-f", `${DIR}/neo-box-AbC123/id`]).status === 0,
		);
		// what the job sees: the variable, the key, a private directory of the job's user, in memory
		expect(run(["cat", `${DIR}/where`]).out).toBe(DIR);
		expect(run(["cat", `${DIR}/neo-box-AbC123/id`]).out.trim()).toBe("job-key");
		expect(run(["stat", "-c", "%a %U", DIR]).out.trim()).toBe("700 neo");
		expect(run(["stat", "-f", "-c", "%T", DIR]).out.trim()).toBe("tmpfs");
		// not in /tmp: PrivateTmp=yes would hide that from every other process, and it is not memory

		// the unit is killed the hard way
		ok(["systemctl", "kill", "--signal=SIGKILL", `${UNIT}.service`]);
		await until(
			"the unit to end",
			() => run(["systemctl", "is-active", `${UNIT}.service`]).status !== 0,
		);
		await until(
			"the directory to go",
			() => run(["test", "-e", DIR]).status !== 0,
		);
		expect(run(["test", "-e", `${DIR}/neo-box-AbC123/id`]).status).not.toBe(0);
	}, 120_000);
});
