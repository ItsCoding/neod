import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	REFUSED_SAME_MACHINE_ID,
	SETUP_SCRIPT_PRINT_LIMIT,
} from "./adoption.js";
import { checkHmac, hashSecret, readyHmac } from "./keys.js";
import {
	dockerRangesFromEnv,
	renderSetupScript,
	type SetupScriptParams,
	setupCommand,
	sha256Hex,
} from "./setup-script.js";

const golden = fileURLToPath(
	new URL("./__golden__/box-setup.sh", import.meta.url),
);

const KEY_A =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";
const KEY_B =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGq0YkRmVXq9mJz6Nn0wQ3xJ8m1yTq7h2cV4bZpK5aLs";
const params: SetupScriptParams = {
	panel: "https://192.168.1.10",
	adoption: "box-0a1b2c3d",
	releaseFile: "neo-0.0.0-abc1234-linux-amd64.tar.gz",
	releaseSha256: "e".repeat(64),
	arch: "amd64",
	panelAddresses: ["192.168.1.10", "fd00::10"],
	controlKey: KEY_A,
	terminalKey: KEY_B,
};

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-setup-script-"));
	dirs.push(dir);
	mkdirSync(join(dir, "bin"));
});

function stub(name: string, body: string): void {
	const file = join(dir, "bin", name);
	writeFileSync(file, `#!/bin/sh\n${body}\n`);
	chmodSync(file, 0o755);
}

/** Runs one function of the script (sourced, `main` not run) with stand-in programs and file names. */
function call(script: string, fn: string, setup: string, args: string[] = []) {
	const file = join(dir, "neo-setup.sh");
	writeFileSync(file, script);
	return spawnSync(
		"bash",
		[
			"-c",
			[`. "${file}"`, setup.trim().replace(/;+$/, ""), `${fn} "$@"`]
				.filter((part) => part !== "")
				.join("; "),
			"bash",
			...args,
		],
		{
			encoding: "utf8",
			env: { PATH: `${dir}/bin:/usr/bin:/bin`, NEO_SETUP_NO_MAIN: "1" },
		},
	);
}

describe("the script text", () => {
	test("is the golden file, byte for byte", () => {
		const text = renderSetupScript(params);
		if (process.env.UPDATE_GOLDEN) writeFileSync(golden, text);
		expect(text).toBe(readFileSync(golden, "utf8"));
	});

	test("is the same text every time, so its checksum in the command stays true", () => {
		expect(renderSetupScript(params)).toBe(renderSetupScript({ ...params }));
		expect(sha256Hex(renderSetupScript(params))).toMatch(/^[0-9a-f]{64}$/);
	});

	test("holds no placeholder, no dollar-brace and no private key", () => {
		const text = renderSetupScript(params);
		expect(text).not.toMatch(/@[A-Z0-9_]+@/);
		expect(text).not.toContain("${");
		expect(text).not.toMatch(/PRIVATE KEY/);
	});

	test("passes bash -n", () => {
		const file = join(dir, "neo-setup.sh");
		writeFileSync(file, renderSetupScript(params));
		const r = spawnSync("bash", ["-n", file], { encoding: "utf8" });
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
	});

	test("passes shellcheck (when it is installed)", () => {
		const file = join(dir, "neo-setup.sh");
		writeFileSync(file, renderSetupScript(params));
		const r = spawnSync("shellcheck", ["-s", "bash", file], {
			encoding: "utf8",
		});
		if (r.error) return; // not installed here: CI has it
		expect(r.stdout).toBe("");
		expect(r.status).toBe(0);
	});

	test.each([
		[
			"a panel address that ends the quote",
			{ panel: "https://x'; rm -rf /; '" },
		],
		["a panel address with a path", { panel: "https://192.168.1.10/x" }],
		["an adoption id of local", { adoption: "local" }],
		["an adoption id with a quote", { adoption: "box-0a1b2c3'" }],
		[
			"a release file in another folder",
			{ releaseFile: "../neo-1-linux-amd64.tar.gz" },
		],
		["a short checksum", { releaseSha256: "abc" }],
		["another processor", { arch: "riscv64" as "amd64" }],
		["no address", { panelAddresses: [] }],
		["a host name instead of an address", { panelAddresses: ["example.com"] }],
		[
			"nine addresses",
			{
				panelAddresses: Array.from(
					{ length: 9 },
					(_, i) => `192.168.1.${i + 1}`,
				),
			},
		],
		["a key with a comment", { controlKey: `${KEY_A} neo-agent` }],
		["a key with options", { terminalKey: `restrict ${KEY_B}` }],
	])("refuses %s", (_name, change) => {
		expect(() => renderSetupScript({ ...params, ...change })).toThrow(
			/cannot use this/,
		);
	});
});

describe("Docker's address ranges of box 1", () => {
	test("are read from the settings of this server, what is set and nothing else", () => {
		expect(
			dockerRangesFromEnv({
				NEO_DOCKER_POOL: "10.210.0.0/16",
				NEO_DOCKER_PROXY_SUBNET: "",
				NEO_LAN_IP: "192.168.1.10",
			}),
		).toEqual({ pool: "10.210.0.0/16" });
		expect(dockerRangesFromEnv({})).toEqual({});
	});

	const ranges = {
		pool: "10.210.0.0/16",
		proxy: "10.211.0.0/16",
		lan: "10.212.0.0/16",
	};
	const installerArgs = (script: string, args: string[] = []) => {
		writeFileSync(
			join(dir, "bin", "installer"),
			'#!/bin/sh\nprintf "%s\\n" "$@"\n',
		);
		chmodSync(join(dir, "bin", "installer"), 0o755);
		const r = call(
			script,
			"run_installer",
			'WORK=/w; RELEASE_FILE=r.tar.gz; bash() { shift; installer "$@"; }',
			args,
		);
		expect(r.status, r.stderr).toBe(0);
		return r.stdout.split("\n").filter((l) => l !== "");
	};

	test("go to the installer of the new box, before the owner's own flags", () => {
		const args = installerArgs(
			renderSetupScript({ ...params, docker: ranges }),
			["--docker-pool", "10.220.0.0/16"],
		);
		const at = args.indexOf("--yes");
		expect(args.slice(at + 1)).toEqual([
			"--docker-pool",
			"10.210.0.0/16",
			"--docker-proxy-subnet",
			"10.211.0.0/16",
			"--docker-lan-subnet",
			"10.212.0.0/16",
			"--docker-pool",
			"10.220.0.0/16",
		]);
	});

	test("are left out where box 1 has none", () => {
		const args = installerArgs(renderSetupScript(params));
		expect(args.at(-1)).toBe("--yes");
		expect(
			installerArgs(
				renderSetupScript({ ...params, docker: { proxy: ranges.proxy } }),
			).slice(-3),
		).toEqual(["--yes", "--docker-proxy-subnet", "10.211.0.0/16"]);
	});

	test.each([
		"10.0.0.0",
		"10.0.0.0/8; reboot",
		"10.0.0.0/8' x '",
		"fd00::/8",
		"300.0.0.0/8",
		"10.0.0.0/33",
	])("refuses %s", (bad) => {
		expect(() =>
			renderSetupScript({ ...params, docker: { pool: bad } }),
		).toThrow(/cannot use this Docker address range/);
	});
});

describe("the command", () => {
	const cmd = setupCommand({
		panel: "https://192.168.1.10",
		adoption: "box-0a1b2c3d",
		scriptSha256: "f".repeat(64),
		secret: "9".repeat(64),
	});

	test("downloads, checks the checksum, and only then runs the script with the secret", () => {
		expect(cmd).toBe(
			`curl -fsS --insecure -o neo-setup.sh 'https://192.168.1.10/api/boxes/setup/box-0a1b2c3d/script' && echo '${"f".repeat(64)}  neo-setup.sh' | sha256sum -c - && sudo bash neo-setup.sh ${"9".repeat(64)}`,
		);
		expect(cmd.indexOf("sha256sum -c")).toBeLessThan(cmd.indexOf("sudo bash"));
	});
});

describe("check_machine", () => {
	const good = (extra = "") =>
		`printf 'ID=debian\\nVERSION_ID="13"\\n' > "${dir}/os-release"; OS_RELEASE="${dir}/os-release"; NEO_ENV="${dir}/neo.env"; ${extra}`;

	function machine(o: { uid?: number; arch?: string; free?: number } = {}) {
		stub("id", `echo ${o.uid ?? 0}`);
		stub("dpkg", `echo ${o.arch ?? "amd64"}`);
		stub(
			"df",
			`echo 'Filesystem 1024-blocks Used Available Capacity Mounted'; echo '/dev/x 1 1 ${o.free ?? 99999999} 1% /'`,
		);
	}

	test("accepts Debian 13 of the right processor with room", () => {
		machine();
		const r = call(renderSetupScript(params), "check_machine", good());
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
	});

	test("refuses another processor type", () => {
		machine({ arch: "arm64" });
		const r = call(renderSetupScript(params), "check_machine", good());
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("arm64 processor");
		expect(r.stderr).toContain("amd64 only");
	});

	test("refuses when it is not root, not Debian 13, or short of space", () => {
		machine({ uid: 1000 });
		expect(
			call(renderSetupScript(params), "check_machine", good()).stderr,
		).toContain("as root");
		machine();
		writeFileSync(join(dir, "os-release"), 'ID=ubuntu\nVERSION_ID="24.04"\n');
		const r = call(
			renderSetupScript(params),
			"check_machine",
			`OS_RELEASE="${dir}/os-release"; NEO_ENV="${dir}/neo.env"`,
		);
		expect(r.stderr).toContain("does not run Debian 13");
		machine({ free: 1000 });
		expect(
			call(renderSetupScript(params), "check_machine", good()).stderr,
		).toContain("8 GiB");
	});

	test("refuses a computer that runs the panel, and accepts one that is a box already", () => {
		machine();
		const script = renderSetupScript(params);
		const panel = good(`echo NEO_PORT=8080 > "${dir}/neo.env"`);
		expect(call(script, "check_machine", panel).stderr).toContain(
			"already runs the neo panel",
		);
		const box = good(`echo NEO_ROLE=worker > "${dir}/neo.env"`);
		expect(call(script, "check_machine", box).status).toBe(0);
	});
});

describe("report", () => {
	const secret = "ab".repeat(32);
	const files = () => {
		stub("sha256sum", "exec shasum -a 256");
		stub("sshd", "echo 'port 2222'");
		writeFileSync(
			join(dir, "machine-id"),
			"0123456789abcdef0123456789abcdef\n",
		);
		writeFileSync(
			join(dir, "host.pub"),
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleHostKey root@box-2\n",
		);
		return `MACHINE_ID_FILE="${dir}/machine-id"; HOST_KEY_FILE="${dir}/host.pub"; SSHD="${dir}/bin/sshd"`;
	};

	test("sends the machine, port and host key with a proof the panel can check, and never the secret", () => {
		const setup = files();
		stub(
			"curl",
			`for last; do :; done; printf '%s' "$last" > "${dir}/url"; while [ $# -gt 0 ]; do [ "$1" = --data ] && printf '%s' "$2" > "${dir}/body"; shift; done; printf '{"ok":true}\\n200'`,
		);
		const r = call(renderSetupScript(params), "report", setup, [secret]);
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(r.stdout).toContain("Done.");
		expect(readFileSync(join(dir, "url"), "utf8")).toBe(
			"https://192.168.1.10/api/boxes/setup/box-0a1b2c3d/ready",
		);
		const body = readFileSync(join(dir, "body"), "utf8");
		const sent = JSON.parse(body) as {
			machineId: string;
			port: number;
			hostKey: string;
			hmac: string;
		};
		expect(sent.port).toBe(2222);
		expect(sent.hostKey).toBe(
			"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleHostKey",
		);
		expect(sent.machineId).toMatch(/^[0-9a-f]{32}$/);
		// the panel's own computation of the proof gives the same value
		expect(sent.hmac).toBe(readyHmac(hashSecret(secret), sent));
		expect(body).not.toContain(secret);
		expect(body).not.toContain(hashSecret(secret));
		expect(r.stdout + r.stderr).not.toContain(secret);
	});

	test("tells why when the panel refuses, in plain printable text", () => {
		const setup = files();
		stub("curl", `printf '{"error":"That box is already added"}\\n409'`);
		const r = call(renderSetupScript(params), "report", setup, [secret]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not accept this computer (409)");
		expect(r.stderr).toContain("already added");
		expect(r.stderr).not.toContain(secret);
	});
});

describe("preflight", () => {
	const secret = "ab".repeat(32);
	const STEPS = [
		"check_machine",
		"prepare_tools",
		"fetch_release",
		"write_keys",
		"run_installer",
		"report",
	];
	const setup = () => {
		stub("sha256sum", "exec shasum -a 256");
		writeFileSync(
			join(dir, "machine-id"),
			"0123456789abcdef0123456789abcdef\n",
		);
		return `MACHINE_ID_FILE="${dir}/machine-id"`;
	};
	const reply = (text: string, code: number) =>
		`printf '%s\\n%s' '${text}' ${code}`;
	/** Runs main with every step but the preflight replaced by a function that only logs its name. */
	const runMain = (curl: string) => {
		const s = setup();
		stub("curl", curl);
		const log = join(dir, "log");
		const steps = STEPS.map((n) => `${n}() { echo ${n} >> "${log}"; }`).join(
			"; ",
		);
		const r = call(renderSetupScript(params), "main", `${s}; ${steps}`, [
			secret,
		]);
		return { r, steps: readFileSync(log, "utf8").trim().split("\n") };
	};

	test("asks the panel's check route with a proof of its own, and never sends the secret", () => {
		const s = setup();
		stub(
			"curl",
			`for last; do :; done; printf '%s' "$last" > "${dir}/url"; while [ $# -gt 0 ]; do [ "$1" = --data ] && printf '%s' "$2" > "${dir}/body"; shift; done; ${reply('{"ok":true}', 200)}`,
		);
		const r = call(renderSetupScript(params), "preflight", s, [secret]);
		expect(r.stderr).toBe("");
		expect(r.status).toBe(0);
		expect(readFileSync(join(dir, "url"), "utf8")).toBe(
			"https://192.168.1.10/api/boxes/setup/box-0a1b2c3d/check",
		);
		const body = readFileSync(join(dir, "body"), "utf8");
		const sent = JSON.parse(body) as { machineId: string; hmac: string };
		expect(Object.keys(sent).sort()).toEqual(["hmac", "machineId"]);
		// the panel's own computation of the proof gives the same value
		expect(sent.hmac).toBe(checkHmac(hashSecret(secret), sent));
		expect(body).not.toContain(secret);
		expect(body).not.toContain(hashSecret(secret));
	});

	test("dies with the panel's reason when the computer is a box already", () => {
		const s = setup();
		stub(
			"curl",
			reply('{"error":"That computer is already added as a box"}', 409),
		);
		const r = call(renderSetupScript(params), "preflight", s, [secret]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("did not accept this computer (409)");
		expect(r.stderr).toContain("already added as a box");
	});

	test("prints the whole refusal of a copy with the same machine id, command and closing sentence included", () => {
		const s = setup();
		stub(
			"curl",
			reply(JSON.stringify({ error: REFUSED_SAME_MACHINE_ID }), 409),
		);
		const r = call(renderSetupScript(params), "preflight", s, [secret]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain(
			"sudo rm -f /etc/machine-id /var/lib/dbus/machine-id && sudo systemd-machine-id-setup",
		);
		expect(r.stderr).toContain("then run the add command again");
		expect(r.stderr).toContain(REFUSED_SAME_MACHINE_ID);
	});

	test("the script's print limit is the one the refusals are held to", () => {
		expect(renderSetupScript(params)).toContain(
			`cut -c1-${SETUP_SCRIPT_PRINT_LIMIT}`,
		);
	});

	test("says to ask for a new command when the offer is not open", () => {
		const s = setup();
		stub("curl", reply('{"error":"This setup is not open"}', 404));
		const r = call(renderSetupScript(params), "preflight", s, [secret]);
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("new command");
	});

	test("main asks before it downloads, writes a key file or runs the installer, and stops on a refusal", () => {
		const { r, steps } = runMain(
			reply('{"error":"That computer is already added as a box"}', 409),
		);
		expect(r.status).toBe(1);
		expect(steps).toEqual(["check_machine", "prepare_tools"]);
	});

	test("main runs every step in order when the panel accepts", () => {
		const { r, steps } = runMain(reply('{"ok":true}', 200));
		expect(r.status).toBe(0);
		expect(steps).toEqual(STEPS);
	});
});

describe("main", () => {
	test("refuses a secret that is not 64 hex digits, before touching anything", () => {
		stub("id", "echo 0");
		for (const bad of ["", "xyz", "AB".repeat(32), "a".repeat(63)]) {
			const r = call(
				renderSetupScript(params),
				"main",
				"",
				bad === "" ? [] : [bad],
			);
			expect(r.status).toBe(1);
			expect(r.stderr).toMatch(/usage|not the secret/);
		}
	});
});
