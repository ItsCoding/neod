import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
	keyAllowsForwarding,
	keyPermissions,
	TERMINAL_KEY_OPTIONS,
} from "../../packages/host/src/key-options.js";

// The line the installer writes for neo's key in the login user's authorized_keys (stage 60, lib.sh, verify.sh). `restrict`
// alone also refuses `ssh -L` to the VS Code server's unix socket, so the line carries `port-forwarding` and nothing else
// beyond `pty`. The same text is in apps/server/src/vault/enrol.ts for VMs (TERMINAL_KEY_OPTIONS).

const install = fileURLToPath(new URL("../../install", import.meta.url));
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPbrfeNtUF9BKy6j+e7Bo2bsJagL/4OKc3Dj43SY2ksv";
const EXACT = `from="127.0.0.1,::1",restrict,pty,port-forwarding`;

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const libValue = (name: string) =>
	execFileSync("bash", ["-c", `. '${install}/lib.sh'; printf %s "$${name}"`], {
		encoding: "utf8",
	});

describe("the host's key options (install/lib.sh)", () => {
	test("are exactly from=loopback,restrict,pty,port-forwarding", () => {
		expect(libValue("NEO_KEY_OPTIONS")).toBe(EXACT);
		expect(libValue("NEO_KEY_COMMENT")).toBe("neo-terminal");
	});

	test("end in the options neod installs on a VM, and by sshd's rules allow a terminal and forwarding only", () => {
		const options = libValue("NEO_KEY_OPTIONS");
		expect(options.endsWith(`,${TERMINAL_KEY_OPTIONS}`)).toBe(true);
		expect(keyAllowsForwarding(options)).toBe(true);
		const allowed = keyPermissions(options);
		expect([...allowed].sort()).toEqual(["port-forwarding", "pty"]);
		for (const forbidden of ["agent-forwarding", "X11-forwarding", "user-rc"])
			expect([...allowed], forbidden).not.toContain(forbidden);
	});

	test("verify.sh compares the line with NEO_KEY_OPTIONS exactly", () => {
		const verify = readFileSync(join(install, "verify.sh"), "utf8");
		expect(verify).toContain('rest="${lines#"$NEO_KEY_OPTIONS "}"');
	});
});

describe("stage 60 rewrites the line", () => {
	const stage = readFileSync(
		join(install, "stages", "60-terminal-host.sh"),
		"utf8",
	);
	const script = /NEO_AUTHKEYS_SCRIPT='\n([\s\S]*?)\n'\n# END authkeys/.exec(
		stage,
	)?.[1];

	function run(home: string, line: string) {
		const r = spawnSync(
			"bash",
			["-c", script ?? "", "bash", "neo-terminal", home],
			{
				input: `${line}\n`,
				encoding: "utf8",
			},
		);
		expect(r.status, r.stderr).toBe(0);
		return r.stdout.trim();
	}

	test("an older line (restrict,pty) is upgraded in place; other keys and comments stay; a second run changes nothing", () => {
		expect(script).toBeTruthy();
		const home = mkdtempSync(join(tmpdir(), "neo-key-"));
		dirs.push(home);
		mkdirSync(join(home, ".ssh"), { mode: 0o700 });
		const file = join(home, ".ssh", "authorized_keys");
		const owner = "ssh-rsa AAAAowner user@laptop";
		const old = `from="127.0.0.1,::1",restrict,pty ${KEY} neo-terminal`;
		writeFileSync(
			file,
			`${owner}\n# keep me\n${old}\nssh-ed25519 AAAAother me@phone\n`,
			{
				mode: 0o600,
			},
		);
		expect(run(home, `${EXACT} ${KEY} neo-terminal`)).toBe("changed");
		expect(readFileSync(file, "utf8")).toBe(
			`${owner}\n# keep me\nssh-ed25519 AAAAother me@phone\n${EXACT} ${KEY} neo-terminal\n`,
		);
		expect(run(home, `${EXACT} ${KEY} neo-terminal`)).toBe("unchanged");
		expect(readFileSync(file, "utf8").match(/neo-terminal/g)).toHaveLength(1);
	});
});
