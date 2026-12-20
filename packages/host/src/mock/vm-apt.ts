import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { VM_AUTO_SUDO_COMMANDS } from "@neo/shared";
import type {
	RemoteExit,
	RemoteProcess,
	RunScriptOptions,
	RunScriptResult,
	SpawnRemoteOptions,
	VmDriver,
} from "../ports.js";

// A pretend Debian VM for the Maintenance app on the mock host. The real driver runs a command in a machine over ssh; the mock
// terminal runs it on THIS machine, which must never happen for `sudo ... systemd-run ... apt-get upgrade`. So Maintenance gets
// this driver instead: it answers the fixed collection script, and plays the commands of the upgrade job (`systemctl`, `sudo`,
// `journalctl`, `tail`) from a small state per machine. Nothing here starts a process.

export interface MockVmAptOptions {
	/**
	 * The password `sudo` asks for in every pretend VM. Null: sudo needs none (the default). The mock host's e2e tests set it
	 * through `NEO_MOCK_VM_SUDO_PASSWORD`.
	 */
	sudoPassword?: string | null;
	/** Time between two lines of the pretend upgrade. Default 600 ms. */
	stepMs?: number;
	/**
	 * Whether the sudoers file of auto-update is in place in every pretend VM: `sudo -n` and `sudo -n -l` accept the four exact
	 * command lines (default yes). The e2e tests turn it off through `NEO_MOCK_VM_AUTO_SUDO=0`.
	 */
	autoSudo?: boolean;
	/** How long a pretend VM refuses connections after `sudo -n systemctl reboot`. Default 0. */
	rebootMs?: number;
	/** The result code on the last line of the pretend upgrade (`neo-apt-exit N`). Default 0; the e2e tests set it with `NEO_MOCK_VM_UPGRADE_EXIT`. */
	upgradeExit?: number;
	/**
	 * A failed pretend upgrade leaves the guest half upgraded (one of the three packages installed) instead of changing nothing, so
	 * a test can see that a revert took the guest back. The e2e tests set it with `NEO_MOCK_VM_UPGRADE_HALF=1`.
	 */
	upgradeHalf?: boolean;
}

/** What a pretend guest keeps on its disk (what a snapshot of the machine would remember). */
export interface MockGuestState {
	upgraded: boolean;
	rebootPending: boolean;
	half: boolean;
	bootId: string;
}

export interface MockVmApt {
	runScript(options: RunScriptOptions): Promise<RunScriptResult>;
	spawnRemote(options: SpawnRemoteOptions): Promise<RemoteProcess>;
	/**
	 * The state of a pretend guest as a disk snapshot would hold it, and putting it back (a revert). A failed upgrade leaves the
	 * guest half upgraded, so a test can see that a revert took it back.
	 */
	guest: {
		capture(target: string): MockGuestState;
		restore(target: string, state: MockGuestState): void;
	};
}

type SafetyMethods = Pick<
	VmDriver,
	| "safetySupport"
	| "safetySnapshot"
	| "revertSafetySnapshot"
	| "releaseSafetySnapshot"
>;

/**
 * The safety snapshot of the mock VM driver, linked to the pretend guest: a snapshot remembers the guest, its revert puts it
 * back, its release forgets it (the mock VM driver itself keeps no disk content). Mock host only.
 */
export function linkGuest<D extends SafetyMethods>(
	driver: D,
	vm: MockVmApt,
): D {
	const kept = new Map<string, MockGuestState>();
	const key = (name: string, id: string) => `${name}\n${id}`;
	return {
		...driver,
		async safetySnapshot(name: string, id: string) {
			const made = await driver.safetySnapshot(name, id);
			kept.set(key(name, id), vm.guest.capture(name));
			return made;
		},
		async revertSafetySnapshot(name: string, id: string, savedXml: string) {
			await driver.revertSafetySnapshot(name, id, savedXml);
			const was = kept.get(key(name, id));
			if (was) vm.guest.restore(name, was);
			kept.delete(key(name, id));
		},
		async releaseSafetySnapshot(name: string, id: string) {
			await driver.releaseSafetySnapshot(name, id);
			kept.delete(key(name, id));
		},
	};
}

const OS_RELEASE = [
	'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"',
	'NAME="Debian GNU/Linux"',
	'VERSION_ID="13"',
	"VERSION_CODENAME=trixie",
	"ID=debian",
].join("\n");

const DPKG_STATUS = [
	"Package: libssl3t64",
	"Status: install ok installed",
	"Version: 3.5.1-1",
	"Architecture: amd64",
	"",
	"Package: openssh-server",
	"Status: install ok installed",
	"Version: 1:10.0p1-5",
	"Architecture: amd64",
	"",
	"Package: base-files",
	"Status: install ok installed",
	"Version: 13.8",
	"Architecture: amd64",
	"",
].join("\n");

const SIMULATE = [
	"Reading package lists...",
	"Building dependency tree...",
	"Reading state information...",
	"Calculating upgrade...",
	"The following packages will be upgraded:",
	"  base-files libssl3t64 openssh-server",
	"3 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
	"Inst base-files [13.8] (13.8+deb13u1 Debian:13.1/stable [amd64])",
	"Inst libssl3t64 [3.5.1-1] (3.5.1-1+deb13u1 Debian-Security:13/stable-security [amd64])",
	"Inst openssh-server [1:10.0p1-5] (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])",
].join("\n");

/** What is left after a failed upgrade that had already installed libssl3t64. */
const SIMULATE_HALF = [
	"Reading package lists...",
	"Building dependency tree...",
	"Reading state information...",
	"Calculating upgrade...",
	"The following packages will be upgraded:",
	"  base-files openssh-server",
	"2 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
	"Inst base-files [13.8] (13.8+deb13u1 Debian:13.1/stable [amd64])",
	"Inst openssh-server [1:10.0p1-5] (1:10.0p1-7 Debian:13.1/stable, Debian-Security:13/stable-security [amd64])",
].join("\n");

const NOTHING = [
	"Reading package lists...",
	"Building dependency tree...",
	"Reading state information...",
	"Calculating upgrade...",
	"0 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
].join("\n");

const UPGRADE_LINES = [
	"Hit:1 http://deb.debian.org/debian trixie InRelease",
	"Get:2 http://deb.debian.org/debian-security trixie-security InRelease [43.4 kB]",
	"Fetched 43.4 kB in 1s (60.1 kB/s)",
	"Reading package lists...",
	"Calculating upgrade...",
	"3 upgraded, 0 newly installed, 0 to remove and 0 not upgraded.",
	"Preparing to unpack .../libssl3t64_3.5.1-1+deb13u1_amd64.deb ...",
	"Setting up libssl3t64:amd64 (3.5.1-1+deb13u1) ...",
	"Setting up base-files (13.8+deb13u1) ...",
	"Setting up openssh-server (1:10.0p1-7) ...",
	"neo-apt-exit 0",
];

interface VmState {
	/** The upgrade ran: nothing is waiting any more. */
	upgraded: boolean;
	/** The upgrade ran and the VM has not been rebooted since. */
	rebootPending: boolean;
	/** A failed upgrade got as far as installing one package (its apt does not roll that back). */
	half: boolean;
	running: boolean;
	log: string[];
	listeners: Set<(line: string) => void>;
	bootId: string;
	/** After a reboot: connections are refused until this time. */
	downUntil: number;
}

/** The four command lines of auto-update's sudoers file (the same text the server's snippet is built from). */
const AUTO_LINES = [
	VM_AUTO_SUDO_COMMANDS.upgradeJournal,
	VM_AUTO_SUDO_COMMANDS.upgradeFile,
	VM_AUTO_SUDO_COMMANDS.aptUpdate,
	VM_AUTO_SUDO_COMMANDS.reboot,
];
const sameLine = (a: string[], b: string[]): boolean =>
	a.length === b.length && a.every((word, i) => word === b[i]);

export function createMockVmApt(options: MockVmAptOptions = {}): MockVmApt {
	const states = new Map<string, VmState>();
	const stateOf = (target: string): VmState => {
		let s = states.get(target);
		if (!s) {
			s = {
				upgraded: false,
				rebootPending: false,
				half: false,
				running: false,
				log: [],
				listeners: new Set(),
				bootId: randomUUID(),
				downUntil: 0,
			};
			states.set(target, s);
		}
		return s;
	};
	const password = options.sudoPassword ?? null;
	const stepMs = options.stepMs ?? 600;
	const autoSudo = options.autoSudo ?? true;
	const rebootMs = options.rebootMs ?? 0;
	const upgradeExit = options.upgradeExit ?? 0;
	const upgradeHalf = options.upgradeHalf ?? false;
	// the last line of the pretend upgrade carries the result code of apt
	const upgradeLines = UPGRADE_LINES.map((l) =>
		l === "neo-apt-exit 0" ? `neo-apt-exit ${upgradeExit}` : l,
	);

	function answer(target: string): string {
		const s = stateOf(target);
		return [
			"== os-release ==",
			OS_RELEASE,
			"",
			"== lists ==",
			`newest=${Math.floor(Date.now() / 1000) - 3 * 3600}`,
			`now=${Math.floor(Date.now() / 1000)}`,
			"== dpkg ==",
			DPKG_STATUS,
			"== simulate ==",
			s.upgraded ? NOTHING : s.half ? SIMULATE_HALF : SIMULATE,
			"== reboot ==",
			s.rebootPending ? "yes" : "",
			"== end ==",
		].join("\n");
	}

	function play(target: string): void {
		const s = stateOf(target);
		s.running = true;
		s.log = [];
		let i = 0;
		const tick = () => {
			const line = upgradeLines[i];
			i += 1;
			if (line === undefined) return;
			s.log.push(line);
			for (const l of s.listeners) l(line);
			if (i < upgradeLines.length) {
				const t = setTimeout(tick, stepMs);
				t.unref?.();
			} else {
				s.running = false;
				// a failed apt asks for no reboot and leaves what it had installed by then: one package of three
				if (upgradeExit === 0) {
					s.upgraded = true;
					s.rebootPending = true;
				} else if (upgradeHalf) s.half = true;
			}
		};
		const t = setTimeout(tick, stepMs);
		t.unref?.();
	}

	/** A pretend process: output as given, ends when `end` is called (or at once with `endNow`). */
	function process(): {
		proc: RemoteProcess;
		stdout: PassThrough;
		stdin: PassThrough;
		finish(code: number | null, stderr?: string): void;
	} {
		const stdout = new PassThrough();
		const stdin = new PassThrough();
		stdin.resume();
		let done: (exit: RemoteExit) => void = () => {};
		const exited = new Promise<RemoteExit>((resolve) => {
			done = resolve;
		});
		let finished = false;
		const finish = (code: number | null, stderr = "") => {
			if (finished) return;
			finished = true;
			stdout.end();
			done({ code, stderr });
		};
		return {
			proc: {
				stdin,
				stdout,
				exited,
				kill: () => finish(null),
			},
			stdout,
			stdin,
			finish,
		};
	}

	return {
		guest: {
			capture: (target) => {
				const { upgraded, rebootPending, half, bootId } = stateOf(target);
				return { upgraded, rebootPending, half, bootId };
			},
			restore: (target, was) => {
				const s = stateOf(target);
				s.upgraded = was.upgraded;
				s.rebootPending = was.rebootPending;
				s.half = was.half;
				s.bootId = was.bootId;
				s.running = false;
				s.downUntil = 0;
			},
		},

		async runScript({ target, script, args, onLine }) {
			// The changelog script of the Changelogs tab: a short made-up text for each package, in its marker lines.
			if (script.includes("apt-get -q changelog")) {
				const [nonce = "", ...packages] = args ?? [];
				for (const p of packages) {
					onLine?.(`== neo-${nonce} package ${p}`);
					onLine?.(`${p} (99:9.9-1) stable; urgency=medium`);
					onLine?.("  * Fix a crash on start.");
					onLine?.("");
					onLine?.(`== neo-${nonce} end`);
				}
				onLine?.(`== neo-${nonce} done`);
				return { code: 0, stdout: "", stderr: "" };
			}
			if (!script.includes("== os-release =="))
				throw new Error("the pretend VM only answers the collection script");
			for (const line of answer(target ?? "host").split("\n")) onLine?.(line);
			return { code: 0, stdout: "", stderr: "" };
		},

		async spawnRemote({ target, command }) {
			const [a, b] = command;
			const p = process();
			const s = stateOf(target);
			// a VM that is rebooting refuses connections, like ssh to a host that is not up yet
			if (Date.now() < s.downUntil) {
				setImmediate(() => {
					p.finish(255, "ssh: connect to host: Connection refused");
				});
				return {
					...p.proc,
					exited: p.proc.exited.then((exit) => ({
						...exit,
						failure: new Error("ssh: connect to host: Connection refused"),
					})),
				};
			}
			const reply = (out: string, code: number, stderr = "") => {
				p.stdout.write(out);
				// the process ends once its input is, like the real command's
				const end = () => p.finish(code, stderr);
				if (p.stdin.writableEnded || p.stdin.readableEnded) setImmediate(end);
				else p.stdin.once("end", end);
			};
			if (a === "systemctl" && b === "is-active") {
				reply(s.running ? "active\n" : "inactive\n", s.running ? 0 : 3);
			} else if (a === "systemctl" && b === "show") {
				reply(
					`ActiveState=${s.running ? "active" : "inactive"}\nResult=success\nExecMainStatus=0\n`,
					0,
				);
			} else if (a === "id" && b === "-nG") {
				// the pretend VM's user reads the journal (the file variant is covered by the real-host test)
				reply("neo adm sudo\n", 0);
			} else if (a === "cat" && b === "/proc/sys/kernel/random/boot_id") {
				reply(`${s.bootId}\n`, 0);
			} else if (
				a === "sudo" &&
				b === "-n" &&
				command[2] === "-l" &&
				command.length > 3
			) {
				// `sudo -n -l <argv>`: does the sudoers file allow exactly this line without a password
				const known =
					autoSudo &&
					AUTO_LINES.some((line) => sameLine(line, command.slice(3)));
				reply(known ? `${command.slice(3).join(" ")}\n` : "", known ? 0 : 1);
			} else if (
				a === "sudo" &&
				b === "-n" &&
				AUTO_LINES.some((line) => sameLine(line, command.slice(2)))
			) {
				const line = command.slice(2);
				if (!autoSudo) {
					reply("", 1, "sudo: a password is required");
				} else if (sameLine(line, VM_AUTO_SUDO_COMMANDS.aptUpdate)) {
					reply("", 0);
				} else if (sameLine(line, VM_AUTO_SUDO_COMMANDS.reboot)) {
					s.bootId = randomUUID();
					s.rebootPending = false;
					s.running = false;
					s.downUntil = Date.now() + rebootMs;
					reply("", 0);
				} else if (s.running) {
					reply(
						"",
						1,
						"systemd-run: Unit neo-apt-upgrade.service already exists.",
					);
				} else {
					play(target);
					reply("", 0);
				}
			} else if (a === "sudo" && b === "-n") {
				reply("", password === null ? 0 : 1, "sudo: a password is required");
			} else if (a === "journalctl" && command.includes("-n0")) {
				reply("-- cursor: s=ab12;i=1;b=cd34;m=1;t=1;x=1\n", 0);
			} else if (
				(a === "journalctl" && command.includes("-fu")) ||
				a === "tail"
			) {
				// the follower: what the unit printed so far, then every new line, until it is stopped
				for (const line of s.log) p.stdout.write(`${line}\n`);
				const onLine = (line: string) => p.stdout.write(`${line}\n`);
				s.listeners.add(onLine);
				void p.proc.exited.then(() => s.listeners.delete(onLine));
			} else if (a === "sudo" && b === "-S") {
				let text = "";
				p.stdin.on("data", (chunk) => {
					text += String(chunk);
				});
				p.stdin.once("end", () => {
					if (password !== null && text.split("\n")[0] !== password) {
						p.finish(
							1,
							"Sorry, try again.\nsudo: 1 incorrect password attempt\n",
						);
						return;
					}
					if (s.running) {
						p.finish(
							1,
							"systemd-run: Unit neo-apt-upgrade.service already exists.",
						);
						return;
					}
					play(target);
					p.finish(0);
				});
			} else {
				reply("", 127, `${a ?? ""}: not available in the pretend VM`);
			}
			return p.proc;
		},
	};
}
