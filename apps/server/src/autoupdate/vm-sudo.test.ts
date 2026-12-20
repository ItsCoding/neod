import { VM_AUTO_SUDO_COMMANDS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { checkVmSudo, SUDO_COMMAND_LABELS } from "./vm-sudo.js";

const machine = { name: "web-vm" } as Parameters<typeof checkVmSudo>[1];

function rig(refuse: string[] = [], fail: Error | null = null) {
	const calls: string[][] = [];
	return {
		calls,
		exec: async (name: string, argv: string[]) => {
			calls.push([name, ...argv]);
			if (fail) throw fail;
			const text = argv.slice(3).join(" ");
			const refused = refuse.some((r) => text.startsWith(r));
			return {
				code: refused ? 1 : 0,
				stdout: refused ? "" : "allowed",
				stderr: "",
			};
		},
	};
}

describe("checkVmSudo", () => {
	test("is ok when sudo -l accepts every command line, each asked with the exact argv; an account that has only those lines is not broad", async () => {
		// `true` is a command outside the four lines: an account that is allowed only those lines is refused it
		const r = rig(["true"]);
		const result = await checkVmSudo(r, machine);
		expect(result).toEqual({
			ok: true,
			broad: false,
			detail: expect.stringContaining("4"),
			missing: [],
		});
		expect(r.calls).toEqual([
			["web-vm", "sudo", "-n", "-l", ...VM_AUTO_SUDO_COMMANDS.upgradeJournal],
			["web-vm", "sudo", "-n", "-l", ...VM_AUTO_SUDO_COMMANDS.upgradeFile],
			["web-vm", "sudo", "-n", "-l", ...VM_AUTO_SUDO_COMMANDS.aptUpdate],
			["web-vm", "sudo", "-n", "-l", ...VM_AUTO_SUDO_COMMANDS.reboot],
			["web-vm", "sudo", "-n", "-l", "true"],
		]);
	});

	test("an account with passwordless sudo for everything (NOPASSWD: ALL, the default user of a cloud image) passes, and is flagged broad", async () => {
		const result = await checkVmSudo(rig(), machine);
		expect(result).toMatchObject({ ok: true, broad: true, missing: [] });
	});

	test("a check that failed is not asked about broader rights", async () => {
		const r = rig(["systemctl reboot"]);
		const result = await checkVmSudo(r, machine);
		expect(result.ok).toBe(false);
		expect(result.broad).toBe(false);
		expect(r.calls.some((c) => c.at(-1) === "true")).toBe(false);
	});

	test("is not ok when one command line is refused, and names it", async () => {
		const r = rig(["systemctl reboot"]);
		const result = await checkVmSudo(r, machine);
		expect(result.ok).toBe(false);
		expect(result.missing).toEqual([SUDO_COMMAND_LABELS.reboot]);
		expect(result.detail).toContain("systemctl reboot");
	});

	test("every refused line is named", async () => {
		const r = rig(["apt-get update", "systemd-run"]);
		const result = await checkVmSudo(r, machine);
		expect(result.ok).toBe(false);
		expect(result.missing).toEqual([
			SUDO_COMMAND_LABELS.upgradeJournal,
			SUDO_COMMAND_LABELS.upgradeFile,
			SUDO_COMMAND_LABELS.aptUpdate,
		]);
	});

	test("an ssh failure is not ok, with the reason, and nothing is named as missing", async () => {
		const result = await checkVmSudo(
			rig([], new Error("connection refused")),
			machine,
		);
		expect(result.ok).toBe(false);
		expect(result.missing).toEqual([]);
		expect(result.detail).toContain("connection refused");
	});

	test("a password prompt (sudo -n fails with code 1) is a refusal, not an error", async () => {
		const result = await checkVmSudo(
			{
				exec: async () => ({
					code: 1,
					stdout: "",
					stderr: "sudo: a password is required",
				}),
			},
			machine,
		);
		expect(result.ok).toBe(false);
		expect(result.missing).toHaveLength(4);
	});
});
