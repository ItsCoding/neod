import { VM_AUTO_SUDO_COMMANDS } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { createMockVmApt, linkGuest } from "./vm-apt.js";

async function run(
	vm: ReturnType<typeof createMockVmApt>,
	command: string[],
	stdin?: string,
	target = "dev-debian-01",
) {
	const proc = await vm.spawnRemote({ target, command });
	let out = "";
	proc.stdout.setEncoding("utf8");
	proc.stdout.on("data", (c: string) => {
		out += c;
	});
	if (stdin) proc.stdin.write(stdin);
	proc.stdin.end();
	const exit = await proc.exited;
	return { out, ...exit };
}

describe("the guest of a safety snapshot (review-6 m-8: e2e can see a revert)", () => {
	const collect = async (vm: ReturnType<typeof createMockVmApt>) => {
		const lines: string[] = [];
		await vm.runScript({
			target: "dev-debian-01",
			script: "echo '== os-release =='",
			onLine: (l) => lines.push(l),
		});
		return lines.join("\n");
	};
	const startUpgrade = async (vm: ReturnType<typeof createMockVmApt>) => {
		await run(vm, ["sudo", "-n", ...VM_AUTO_SUDO_COMMANDS.upgradeJournal]);
		// the pretend unit is over when it no longer says active
		for (let i = 0; i < 400; i++) {
			const show = await run(vm, ["systemctl", "show", "neo-apt-upgrade"]);
			if (show.out.includes("ActiveState=inactive")) return;
			await new Promise((r) => setTimeout(r, 5));
		}
	};

	test("an upgrade that fails leaves the guest half upgraded: two of the three packages are still waiting", async () => {
		const vm = createMockVmApt({
			stepMs: 1,
			upgradeExit: 100,
			upgradeHalf: true,
		});
		expect(await collect(vm)).toContain("3 upgraded");
		await startUpgrade(vm);
		const after = await collect(vm);
		expect(after).toContain("2 upgraded");
		expect(after).not.toContain("Inst libssl3t64");
	});

	test("the disk of the guest is what a snapshot remembers: restoring it undoes the half upgrade (and a finished one, with its pending reboot)", async () => {
		const failing = createMockVmApt({
			stepMs: 1,
			upgradeExit: 100,
			upgradeHalf: true,
		});
		const before = failing.guest.capture("dev-debian-01");
		await startUpgrade(failing);
		expect(await collect(failing)).toContain("2 upgraded");
		failing.guest.restore("dev-debian-01", before);
		expect(await collect(failing)).toContain("3 upgraded");

		const ok = createMockVmApt({ stepMs: 1 });
		const first = ok.guest.capture("dev-debian-01");
		await startUpgrade(ok);
		expect(await collect(ok)).toMatch(/== reboot ==\nyes/);
		ok.guest.restore("dev-debian-01", first);
		const restored = await collect(ok);
		expect(restored).toContain("Inst libssl3t64");
		expect(restored).not.toMatch(/== reboot ==\nyes/);
	});

	test("linkGuest makes the safety snapshot of the VM driver remember the guest and its revert restore it; a release forgets it", async () => {
		const vm = createMockVmApt({
			stepMs: 1,
			upgradeExit: 100,
			upgradeHalf: true,
		});
		const calls: string[] = [];
		const driver = {
			safetySupport: async () => ({ ok: true as const }),
			safetySnapshot: async (name: string, id: string) => {
				calls.push(`snapshot ${name} ${id}`);
				return { id, overlays: [], savedXml: "" };
			},
			revertSafetySnapshot: async (name: string, id: string, _xml: string) => {
				calls.push(`revert ${name} ${id}`);
			},
			releaseSafetySnapshot: async (name: string, id: string) => {
				calls.push(`release ${name} ${id}`);
			},
		};
		const linked = linkGuest(driver, vm);
		await linked.safetySnapshot("dev-debian-01", "run-aaaa");
		await startUpgrade(vm);
		expect(await collect(vm)).toContain("2 upgraded");
		await linked.revertSafetySnapshot("dev-debian-01", "run-aaaa", "");
		expect(await collect(vm)).toContain("3 upgraded");
		expect(calls).toEqual([
			"snapshot dev-debian-01 run-aaaa",
			"revert dev-debian-01 run-aaaa",
		]);
		// a released snapshot is not restored by a later revert of the same id
		await linked.safetySnapshot("dev-debian-01", "run-bbbb");
		await linked.releaseSafetySnapshot("dev-debian-01", "run-bbbb");
		await startUpgrade(vm);
		await linked.revertSafetySnapshot("dev-debian-01", "run-bbbb", "");
		expect(await collect(vm)).toContain("2 upgraded");
	});
});

describe("the pretend VM of the mock host", () => {
	test("answers the collection script with the sections of a Debian 13 with updates", async () => {
		const vm = createMockVmApt();
		const lines: string[] = [];
		const result = await vm.runScript({
			target: "dev-debian-01",
			script: "echo '== os-release =='",
			onLine: (l) => lines.push(l),
		});
		expect(result.code).toBe(0);
		expect(lines.filter((l) => /^== [a-z-]+ ==$/.test(l))).toEqual([
			"== os-release ==",
			"== lists ==",
			"== dpkg ==",
			"== simulate ==",
			"== reboot ==",
			"== end ==",
		]);
		expect(lines.join("\n")).toContain("Inst libssl3t64");
	});

	test("answers the changelog script with a text for each package, between the nonce's markers", async () => {
		const lines: string[] = [];
		const result = await createMockVmApt().runScript({
			target: "dev-debian-01",
			script: 'for p in "$@"; do apt-get -q changelog "$p"; done',
			args: ["abc", "libssl3t64", "openssh-server"],
			onLine: (l) => lines.push(l),
		});
		expect(result.code).toBe(0);
		expect(lines.filter((l) => l.startsWith("== neo-abc "))).toEqual([
			"== neo-abc package libssl3t64",
			"== neo-abc end",
			"== neo-abc package openssh-server",
			"== neo-abc end",
			"== neo-abc done",
		]);
	});

	test("refuses any other script: nothing runs on this machine", async () => {
		await expect(
			createMockVmApt().runScript({ target: "x", script: "rm -rf /" }),
		).rejects.toThrow(/only answers the collection script/);
	});

	test("an unknown command is not run", async () => {
		const r = await run(createMockVmApt(), ["rm", "-rf", "/"]);
		expect(r.code).toBe(127);
		expect(r.stderr).toMatch(/not available/);
	});

	test("its user is in the adm group, so the job follows the journal", async () => {
		const r = await run(createMockVmApt(), ["id", "-nG"]);
		expect(r.code).toBe(0);
		expect(r.out.split(/\s+/)).toContain("adm");
	});

	test("without a password sudo needs none and the upgrade runs, logs and ends with the result line", async () => {
		const vm = createMockVmApt({ stepMs: 1 });
		expect((await run(vm, ["sudo", "-n", "true"])).code).toBe(0);
		expect(
			(await run(vm, ["systemctl", "is-active", "neo-apt-upgrade"])).code,
		).toBe(3);
		expect(
			(await run(vm, ["sudo", "-S", "-p", "", "sh", "-c", "systemd-run"])).code,
		).toBe(0);
		const follower = await vm.spawnRemote({
			target: "dev-debian-01",
			command: ["journalctl", "-fu", "neo-apt-upgrade"],
		});
		let out = "";
		follower.stdout.setEncoding("utf8");
		follower.stdout.on("data", (c: string) => {
			out += c;
		});
		await new Promise<void>((resolve) => {
			const timer = setInterval(() => {
				if (out.includes("neo-apt-exit 0")) {
					clearInterval(timer);
					resolve();
				}
			}, 5);
		});
		follower.kill();
		expect(out).toContain("Setting up libssl3t64");
		const show = await run(vm, ["systemctl", "show", "neo-apt-upgrade"]);
		expect(show.out).toContain("ActiveState=inactive");
		// afterwards nothing is waiting and a reboot is
		const lines: string[] = [];
		await vm.runScript({
			target: "dev-debian-01",
			script: "echo '== os-release =='",
			onLine: (l) => lines.push(l),
		});
		expect(lines.join("\n")).not.toContain("Inst libssl3t64");
		expect(lines.join("\n")).toMatch(/== reboot ==\nyes/);
	});

	test("with a password sudo -n fails, a wrong password is refused and the right one starts the upgrade", async () => {
		const vm = createMockVmApt({ sudoPassword: "s3cret", stepMs: 1 });
		expect((await run(vm, ["sudo", "-n", "true"])).code).toBe(1);
		const wrong = await run(
			vm,
			["sudo", "-S", "-p", "", "sh", "-c", "x"],
			"nope\n",
		);
		expect(wrong.code).toBe(1);
		expect(wrong.stderr).toMatch(/incorrect password/);
		expect(
			(await run(vm, ["systemctl", "is-active", "neo-apt-upgrade"])).out,
		).toBe("inactive\n");
		const right = await run(
			vm,
			["sudo", "-S", "-p", "", "sh", "-c", "x"],
			"s3cret\n",
		);
		expect(right.code).toBe(0);
		expect(
			(await run(vm, ["systemctl", "is-active", "neo-apt-upgrade"])).out,
		).toBe("active\n");
	});

	describe("passwordless sudo of auto-update (the four exact command lines)", () => {
		const LINES = {
			journal: VM_AUTO_SUDO_COMMANDS.upgradeJournal,
			file: VM_AUTO_SUDO_COMMANDS.upgradeFile,
			update: VM_AUTO_SUDO_COMMANDS.aptUpdate,
			reboot: VM_AUTO_SUDO_COMMANDS.reboot,
		};

		test("sudo -n -l accepts exactly the known lines and nothing else", async () => {
			const vm = createMockVmApt({ stepMs: 1 });
			for (const line of Object.values(LINES))
				expect((await run(vm, ["sudo", "-n", "-l", ...line])).code).toBe(0);
			expect(
				(await run(vm, ["sudo", "-n", "-l", "apt-get", "upgrade"])).code,
			).toBe(1);
			expect(
				(await run(vm, ["sudo", "-n", "-l", "systemctl", "poweroff"])).code,
			).toBe(1);
		});

		test("with the sudoers rules missing (autoSudo off) every line is refused", async () => {
			const vm = createMockVmApt({ stepMs: 1, autoSudo: false });
			for (const line of Object.values(LINES)) {
				expect((await run(vm, ["sudo", "-n", "-l", ...line])).code).toBe(1);
				expect((await run(vm, ["sudo", "-n", ...line])).code).toBe(1);
			}
		});

		test("sudo -n systemd-run starts the pretend upgrade, apt-get update answers, a second start is refused", async () => {
			const vm = createMockVmApt({ stepMs: 1 });
			expect((await run(vm, ["sudo", "-n", "apt-get", "update"])).code).toBe(0);
			expect((await run(vm, ["sudo", "-n", ...LINES.journal])).code).toBe(0);
			expect(
				(await run(vm, ["systemctl", "is-active", "neo-apt-upgrade"])).out,
			).toBe("active\n");
			expect((await run(vm, ["sudo", "-n", ...LINES.journal])).code).toBe(1);
		});

		test("with upgradeExit 100 the pretend upgrade ends with that result line and changes nothing in the VM", async () => {
			const vm = createMockVmApt({ stepMs: 1, upgradeExit: 100 });
			expect((await run(vm, ["sudo", "-n", ...LINES.journal])).code).toBe(0);
			const follower = await vm.spawnRemote({
				target: "dev-debian-01",
				command: ["journalctl", "-fu", "neo-apt-upgrade"],
			});
			let out = "";
			follower.stdout.setEncoding("utf8");
			follower.stdout.on("data", (c: string) => {
				out += c;
			});
			await new Promise<void>((resolve) => {
				const timer = setInterval(() => {
					if (out.includes("neo-apt-exit")) {
						clearInterval(timer);
						resolve();
					}
				}, 5);
			});
			follower.kill();
			expect(out).toContain("neo-apt-exit 100");
			expect(out).not.toContain("neo-apt-exit 0");
			const lines: string[] = [];
			await vm.runScript({
				target: "dev-debian-01",
				script: "echo '== os-release =='",
				onLine: (l) => lines.push(l),
			});
			// the packages are still waiting and no reboot is pending
			expect(lines.join("\n")).toContain("Inst libssl3t64");
			expect(lines.join("\n")).not.toMatch(/== reboot ==\nyes/);
		});

		test("the boot id stays the same until sudo -n systemctl reboot, which clears the reboot flag", async () => {
			const vm = createMockVmApt({ stepMs: 1 });
			const boot = async () =>
				(await run(vm, ["cat", "/proc/sys/kernel/random/boot_id"])).out;
			const first = await boot();
			expect(first).toMatch(/^[0-9a-f-]{36}\n$/);
			expect(await boot()).toBe(first);
			await run(vm, ["sudo", "-n", ...LINES.journal]);
			await new Promise((r) => setTimeout(r, 60));
			const lines: string[] = [];
			await vm.runScript({
				target: "dev-debian-01",
				script: "echo '== os-release =='",
				onLine: (l) => lines.push(l),
			});
			expect(lines.slice(lines.indexOf("== reboot ==") + 1)[0]).toBe("yes");
			expect((await run(vm, ["sudo", "-n", ...LINES.reboot])).code).toBe(0);
			const second = await boot();
			expect(second).not.toBe(first);
			const after: string[] = [];
			await vm.runScript({
				target: "dev-debian-01",
				script: "echo '== os-release =='",
				onLine: (l) => after.push(l),
			});
			expect(after.slice(after.indexOf("== reboot ==") + 1)[0]).toBe("");
		});

		test("the pretend VM can stay down for a while after a reboot (rebootMs)", async () => {
			const vm = createMockVmApt({ stepMs: 1, rebootMs: 80 });
			await run(vm, ["sudo", "-n", ...LINES.reboot]);
			expect((await run(vm, ["id", "-nG"])).failure?.message).toMatch(
				/Connection/,
			);
			await new Promise((r) => setTimeout(r, 120));
			expect((await run(vm, ["id", "-nG"])).code).toBe(0);
		});
	});

	test("the state is per machine", async () => {
		const vm = createMockVmApt({ stepMs: 1 });
		await run(vm, ["sudo", "-S", "-p", "", "sh", "-c", "x"], "", "a");
		expect(
			(
				await run(
					vm,
					["systemctl", "is-active", "neo-apt-upgrade"],
					undefined,
					"b",
				)
			).out,
		).toBe("inactive\n");
	});
});
