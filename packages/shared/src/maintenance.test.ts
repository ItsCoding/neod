import { describe, expect, test } from "vitest";
import { NeoError } from "./errors.js";
import {
	OverviewRow,
	VM_APT_EXIT_MARKER,
	VM_APT_UPGRADE_SCRIPT,
	VM_APT_UPGRADE_SCRIPT_FILE,
	VM_AUTO_SUDO_COMMANDS,
	VM_AUTO_SUDO_HASH,
	VmUpgradeInput,
	vmAutoSudoHash,
	vmSudoersSnippet,
} from "./maintenance.js";

// The text AU0 verified on the NUC (docs/superpowers/specs/auto-update-au0-spike.md), character for character.
const AU0_SNIPPET = [
	'spike ALL=(root) NOPASSWD: /usr/bin/systemd-run --unit\\=neo-apt-upgrade --collect --quiet -- sh -c apt-get update && DEBIAN_FRONTEND\\=noninteractive apt-get -y -q --no-remove -o DPkg\\:\\:Lock\\:\\:Timeout\\=300 -o Dpkg\\:\\:Options\\:\\:\\=--force-confdef -o Dpkg\\:\\:Options\\:\\:\\=--force-confold upgrade; rc\\=$?; echo "neo-apt-exit $rc"; exit $rc',
	'spike ALL=(root) NOPASSWD: /usr/bin/systemd-run --unit\\=neo-apt-upgrade --collect --quiet -p StandardOutput\\=truncate\\:/run/neo-apt-upgrade.log -p StandardError\\=inherit -- sh -c apt-get update && DEBIAN_FRONTEND\\=noninteractive apt-get -y -q --no-remove -o DPkg\\:\\:Lock\\:\\:Timeout\\=300 -o Dpkg\\:\\:Options\\:\\:\\=--force-confdef -o Dpkg\\:\\:Options\\:\\:\\=--force-confold upgrade; rc\\=$?; echo "neo-apt-exit $rc"; exit $rc',
	"spike ALL=(root) NOPASSWD: /usr/bin/apt-get update",
	"spike ALL=(root) NOPASSWD: /usr/bin/systemctl reboot",
].join("\n");

describe("the VM sudoers snippet (auto-update)", () => {
	test("the snippet for `spike` is the text AU0 verified", () => {
		expect(vmSudoersSnippet("spike")).toBe(`${AU0_SNIPPET}\n`);
	});
	test("a user name that is not a plain account name throws", () => {
		for (const bad of [
			"bad name",
			"",
			"Root",
			"a;b",
			"x\nALL ALL=(ALL) NOPASSWD: ALL",
			"-x",
			"a".repeat(33),
		])
			expect(() => vmSudoersSnippet(bad)).toThrow();
	});
	test("and it is an INVALID error the server answers as such, not a plain Error (INTERNAL)", () => {
		for (const bad of ["bad name", "", "Root", "a;b"]) {
			try {
				vmSudoersSnippet(bad);
				expect.unreachable();
			} catch (error) {
				expect(error).toBeInstanceOf(NeoError);
				expect(error).toMatchObject({ code: "INVALID" });
			}
		}
	});
	test("no line allows a wildcard, ALL as a command, or a shell without its whole program", () => {
		const lines = vmSudoersSnippet("neo").trim().split("\n");
		expect(lines).toHaveLength(4);
		for (const line of lines) {
			const command = line.slice(line.indexOf("NOPASSWD: ") + 10);
			expect(command).not.toContain("*");
			expect(command.split(" ")[0]).toMatch(/^\/usr\/bin\/[a-z-]+$/);
			expect(command).not.toMatch(/^ALL\b/);
			if (command.includes("sh -c"))
				// the program of the shell is spelled out, not left open
				expect(command).toContain("neo-apt-exit");
		}
	});
	test("the commands are the argv neod runs with sudo -n, in the same text as the script", () => {
		expect(VM_AUTO_SUDO_COMMANDS.aptUpdate).toEqual(["apt-get", "update"]);
		expect(VM_AUTO_SUDO_COMMANDS.reboot).toEqual(["systemctl", "reboot"]);
		for (const argv of [
			VM_AUTO_SUDO_COMMANDS.upgradeJournal,
			VM_AUTO_SUDO_COMMANDS.upgradeFile,
		]) {
			expect(argv.slice(0, 2)).toEqual([
				"systemd-run",
				"--unit=neo-apt-upgrade",
			]);
			expect(argv.at(-3)).toBe("sh");
			expect(argv.at(-2)).toBe("-c");
			expect(argv.at(-1)).toContain("apt-get update && ");
		}
		expect(VM_AUTO_SUDO_COMMANDS.upgradeFile.join(" ")).toContain(
			"StandardOutput=truncate:/run/neo-apt-upgrade.log",
		);
	});
	test("the hash is a short fingerprint of the command lines (an equality check, not a secret) and changes when any line changes", () => {
		expect(VM_AUTO_SUDO_HASH).toMatch(/^[0-9a-f]{8}$/);
		expect(VM_AUTO_SUDO_HASH).toBe(vmAutoSudoHash(VM_AUTO_SUDO_COMMANDS));
		const changed = {
			...VM_AUTO_SUDO_COMMANDS,
			reboot: ["systemctl", "reboot", "--force"],
		};
		expect(vmAutoSudoHash(changed)).not.toBe(VM_AUTO_SUDO_HASH);
		for (const key of Object.keys(
			VM_AUTO_SUDO_COMMANDS,
		) as (keyof typeof VM_AUTO_SUDO_COMMANDS)[])
			expect(
				vmAutoSudoHash({
					...VM_AUTO_SUDO_COMMANDS,
					[key]: [...VM_AUTO_SUDO_COMMANDS[key], "x"],
				}),
			).not.toBe(VM_AUTO_SUDO_HASH);
		// the words of a line are not run together: ["a", "bc"] is not ["ab", "c"]
		expect(
			vmAutoSudoHash({ ...VM_AUTO_SUDO_COMMANDS, reboot: ["a", "bc"] }),
		).not.toBe(
			vmAutoSudoHash({ ...VM_AUTO_SUDO_COMMANDS, reboot: ["ab", "c"] }),
		);
	});
});

const UUID = "7d6f3c0e-8a52-4f0e-9a3b-0c1d2e3f4a5b";

describe("VmUpgradeInput", () => {
	test("accepts a machine with and without a password", () => {
		expect(VmUpgradeInput.safeParse({ machineId: UUID }).success).toBe(true);
		expect(
			VmUpgradeInput.safeParse({ machineId: UUID, password: "x" }).success,
		).toBe(true);
	});
	test("rejects unknown fields", () => {
		expect(
			VmUpgradeInput.safeParse({ machineId: UUID, command: "rm" }).success,
		).toBe(false);
	});
	test("bounds the password at 1 to 256 characters", () => {
		const parse = (password: string) =>
			VmUpgradeInput.safeParse({ machineId: UUID, password }).success;
		expect(parse("")).toBe(false);
		expect(parse("a".repeat(256))).toBe(true);
		expect(parse("a".repeat(257))).toBe(false);
	});
	test("rejects a machine id that is not a uuid", () => {
		expect(VmUpgradeInput.safeParse({ machineId: "../etc" }).success).toBe(
			false,
		);
	});
});

describe("VM_APT_UPGRADE_SCRIPT", () => {
	test.each([
		["journal", VM_APT_UPGRADE_SCRIPT],
		["file", VM_APT_UPGRADE_SCRIPT_FILE],
	])(
		"%s variant runs the host's upgrade in a unit and nothing else",
		(_n, script) => {
			expect(script).toContain("apt-get -y -q --no-remove");
			expect(script).toContain("upgrade");
			expect(script).toContain("systemd-run --unit=neo-apt-upgrade");
			expect(script).toContain("apt-get update");
			expect(script).toContain(VM_APT_EXIT_MARKER);
			// `--no-remove` is the flag that forbids removals, so it is taken out before the check for the verb.
			const bare = script.replaceAll("--no-remove", "");
			for (const verb of [
				"dist-upgrade",
				"full-upgrade",
				"remove",
				"purge",
				"autoremove",
				"install ",
			])
				expect(bare).not.toContain(verb);
		},
	);
	test("every apt-get call is `update` or `upgrade`", () => {
		for (const script of [VM_APT_UPGRADE_SCRIPT, VM_APT_UPGRADE_SCRIPT_FILE]) {
			// each call runs up to the next `&&`, `;` or the closing quote; the verb is its last word
			const calls = script
				.split("apt-get ")
				.slice(1)
				.map((part) => part.split(/ && |;|'/)[0] ?? "");
			expect(calls.length).toBe(2);
			for (const call of calls) expect(call).toMatch(/(^| )(update|upgrade)$/);
		}
	});
	test("has no placeholder that could take input", () => {
		// the only expansions are the unit shell's own exit code
		for (const script of [VM_APT_UPGRADE_SCRIPT, VM_APT_UPGRADE_SCRIPT_FILE])
			expect(script.replaceAll("$rc", "").replaceAll("$?", "")).not.toContain(
				"$",
			);
	});
});

describe("OverviewRow", () => {
	test("an image row carries the image update view", () => {
		const row = {
			kind: "image",
			ref: "nginx:1",
			name: "nginx:1",
			summary: "New version at the registry",
			state: "updates",
			exposure: "lan",
			updates: {
				ref: "nginx:1",
				localDigest: "sha256:a",
				remoteDigest: "sha256:b",
				checkedAt: 1,
				error: null,
				usedBy: ["web"],
				containers: 1,
			},
			reason: null,
			action: null,
		};
		expect(OverviewRow.safeParse(row).success).toBe(true);
	});
});
