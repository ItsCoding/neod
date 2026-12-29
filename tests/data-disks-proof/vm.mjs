// One throwaway virtual machine of the data disks proof, driven from a CI runner over ssh and QEMU's monitor. Everything it writes lies
// in the work folder; the disks it hands to the guest are files there. It never opens a device of the machine it runs on but /dev/kvm.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "../..");
export const WORK =
	process.env.DATA_DISKS_PROOF_WORK ?? "/tmp/data-disks-proof";
export const IMAGES = join(WORK, "images");
/** Test values: the guest is reached on localhost only and is gone when the job ends. */
export const OWNER_PASSWORD = "an owner password for the proof";

mkdirSync(IMAGES, { recursive: true });

export const pause = (ms) =>
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** A program of the runner; its output, or an error with the end of what it said. */
export function local(file, args, { input, timeoutS = 600 } = {}) {
	const r = spawnSync(file, args, {
		encoding: "utf8",
		input,
		timeout: timeoutS * 1000,
		maxBuffer: 256 * 1024 * 1024,
	});
	if (r.status !== 0)
		throw new Error(
			`${file} ${args.slice(0, 6).join(" ")}: ${r.error?.message ?? `exit ${r.status}`}\n${`${r.stdout}${r.stderr}`.slice(-3000)}`,
		);
	return r.stdout;
}

/** A sparse disk file, on top of another one when `on` is given. */
export function disk(name, { gib, on } = {}) {
	const file = join(WORK, `${name}.qcow2`);
	rmSync(file, { force: true });
	local("qemu-img", [
		"create",
		"-q",
		"-f",
		"qcow2",
		...(on ? ["-b", on, "-F", "qcow2"] : []),
		file,
		...(gib ? [`${gib}G`] : []),
	]);
	return file;
}

const KEY = join(IMAGES, "ssh_key");

export class Vm {
	/**
	 * `efi`: starts by UEFI, which keeps its own boot entries. `page`: the port of this machine that leads to the guest's 443.
	 * `disks`: `{id, file, bus: "scsi" | "usb", iops}`; the first one is the system disk. `iops` makes a disk that answers slowly.
	 */
	constructor(
		name,
		{ disks, memory = 6144, cpus = 4, port = 2222, seed, efi = false, page },
	) {
		Object.assign(this, { name, disks, memory, cpus, port, seed, efi, page });
		this.dir = join(WORK, "run", name);
		mkdirSync(this.dir, { recursive: true });
		this.console = join(this.dir, "console.log");
		this.monitor = join(this.dir, "monitor.sock");
		this.pidFile = join(this.dir, "pid");
	}

	drive(d) {
		// `fast`: its flushes are not waited for, for a disk nobody pulls the power of
		return `if=none,id=${d.id},file=${d.file},format=qcow2,discard=unmap${d.fast ? ",cache=unsafe" : ""}${d.iops ? `,throttling.iops-total=${d.iops}` : ""}`;
	}
	device(d) {
		const serial = `NEOPROOF${d.id.toUpperCase()}`;
		return d.bus === "usb"
			? `usb-storage,bus=xhci.0,drive=${d.id},id=dev-${d.id},serial=${serial},removable=on`
			: `scsi-hd,bus=scsi0.0,drive=${d.id},id=dev-${d.id},serial=${serial}${d === this.disks[0] && !this.efi ? ",bootindex=1" : ""}`;
	}

	running() {
		try {
			process.kill(Number(readFileSync(this.pidFile, "utf8")), 0);
			return true;
		} catch {
			return false;
		}
	}

	start({ from } = {}) {
		if (this.running()) throw new Error(`${this.name} runs already`);
		rmSync(this.monitor, { force: true });
		const args = [
			"-name",
			this.name,
			"-machine",
			"q35,accel=kvm",
			// no virtualization inside: libvirt in the guest uses TCG on every runner
			"-cpu",
			"host,-vmx,-svm",
			"-smp",
			String(this.cpus),
			"-m",
			String(this.memory),
			"-device",
			// fixed addresses: the network card keeps its name whatever disks there are
			"virtio-scsi-pci,id=scsi0,addr=0x11",
			"-device",
			"qemu-xhci,id=xhci,addr=0x12",
			"-netdev",
			`user,id=n0,hostfwd=tcp:127.0.0.1:${this.port}-:22${this.page ? `,hostfwd=tcp:127.0.0.1:${this.page}-:443` : ""}`,
			"-device",
			"virtio-net-pci,netdev=n0,addr=0x10",
			"-display",
			"none",
			"-monitor",
			`unix:${this.monitor},server=on,wait=off`,
			"-chardev",
			`file,id=ser0,path=${this.console},append=on`,
			"-serial",
			"chardev:ser0",
			"-pidfile",
			this.pidFile,
			"-daemonize",
			...(from ? ["-loadvm", from] : []),
		];
		if (this.efi) {
			const vars = join(this.dir, "efi-vars.qcow2");
			if (!existsSync(vars))
				local("qemu-img", [
					...["convert", "-f", "raw", "-O", "qcow2"],
					...["/usr/share/OVMF/OVMF_VARS_4M.fd", vars],
				]);
			args.push(
				"-drive",
				"if=pflash,format=raw,unit=0,readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd",
				"-drive",
				`if=pflash,format=qcow2,unit=1,file=${vars}`,
			);
		}
		for (const d of this.disks)
			args.push("-drive", this.drive(d), "-device", this.device(d));
		if (this.seed)
			args.push("-drive", `if=virtio,format=raw,readonly=on,file=${this.seed}`);
		local("qemu-system-x86_64", args, { timeoutS: 60 });
	}

	/** One line for QEMU's monitor; what it answered. */
	hmp(line, timeoutS = 180) {
		const out = local(
			"python3",
			[
				"-I",
				"-c",
				`import socket,sys
s=socket.socket(socket.AF_UNIX); s.settimeout(${timeoutS}); s.connect(sys.argv[1])
def upto():
    b=b""
    while not b.endswith(b"(qemu) "):
        d=s.recv(65536)
        if not d: break
        b+=d
    return b
upto(); s.sendall(sys.argv[2].encode()+b"\\n"); sys.stdout.write(upto().decode(errors="replace"))`,
				this.monitor,
				line,
			],
			{ timeoutS: timeoutS + 10 },
		);
		const said = out
			.split("\n")
			.slice(1)
			.filter((l) => !l.startsWith("(qemu)"))
			.join("\n")
			.trim();
		if (/^Error|\bfailed\b|not found/m.test(said))
			throw new Error(`QEMU: ${line}: ${said}`);
		return said;
	}

	/** Keeps the machine as it is now, memory included, to come back to (`back`). */
	snap(tag) {
		this.sh("sync");
		this.hmp(`savevm ${tag}`);
	}
	back(tag) {
		if (this.running()) this.hmp(`loadvm ${tag}`);
		else this.start({ from: tag });
		this.waitSsh(60);
		this.sh(`date -s @${Math.floor(Date.now() / 1000)} >/dev/null`);
	}

	/** The power is gone: what the guest had not handed to its disks is lost. */
	cutPower() {
		process.kill(Number(readFileSync(this.pidFile, "utf8")), "SIGKILL");
		while (this.running()) pause(100);
	}

	/** A clean shutdown, from inside. */
	off(limitS = 240) {
		this.ssh("sudo systemctl poweroff", { ok: true });
		const end = Date.now() + limitS * 1000;
		while (this.running()) {
			if (Date.now() > end) throw new Error(`${this.name} did not power off`);
			pause(500);
		}
	}

	/** Takes a disk out while the guest runs. */
	unplug(id) {
		this.hmp(`device_del dev-${id}`);
		const kept = this.disks.find((d) => d.id === id);
		this.disks = this.disks.filter((d) => d.id !== id);
		for (let i = 0; i < 100; i++) {
			if (!this.hmp("info block").includes(`${id} (`)) return kept;
			pause(200);
		}
		throw new Error(`QEMU did not let go of ${id}`);
	}
	plug(d) {
		this.disks.push(d);
		if (!this.running()) return;
		this.hmp(`drive_add 0 ${this.drive(d)}`);
		this.hmp(`device_add ${this.device(d)}`);
	}

	/** A command as the login user. `ok`: a failure is an answer too. */
	ssh(command, { input, timeoutS = 180, ok = false } = {}) {
		const r = spawnSync(
			"ssh",
			[
				...["-i", KEY, "-p", String(this.port)],
				...["-o", "StrictHostKeyChecking=no"],
				...["-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR"],
				...["-o", "ConnectTimeout=5", "-o", "BatchMode=yes"],
				...["-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=6"],
				"user@127.0.0.1",
				command,
			],
			{
				encoding: "utf8",
				input: input ?? "",
				timeout: timeoutS * 1000,
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		const answer = { code: r.status ?? -1, out: r.stdout, err: r.stderr };
		if (answer.code !== 0 && !ok)
			throw new Error(
				`in the guest: ${command.slice(0, 300)}\nexit ${answer.code}${r.error ? ` (${r.error.message})` : ""}\n${`${answer.out}${answer.err}`.slice(-4000)}`,
			);
		return answer;
	}

	/** A script as root; what it printed. */
	sh(script, { timeoutS = 180 } = {}) {
		return this.try(script, { timeoutS, ok: false }).out.trimEnd();
	}
	/** The same, a failure is an answer. */
	try(script, { timeoutS = 180, ok = true } = {}) {
		return this.ssh("sudo bash -s", {
			input: `set -eu\n${script}\n`,
			timeoutS,
			ok,
		});
	}

	put(from, to, mode = "0644") {
		this.ssh(`sudo install -D -m ${mode} /dev/stdin ${to}`, {
			input: readFileSync(from),
		});
	}

	/** neod's API as the owner in the panel (guest/neod.mjs); its answer, or an error with neod's own sentence. */
	neod(...args) {
		let r = this.neodTry(...args);
		// neod's own round (a scan of the images, say) may be on: it says to wait, so it is asked again
		for (
			let tries = 0;
			tries < 36 &&
			/^Another job works with Docker or a disk now|^neo-helper is busy/.test(
				r.error,
			);
			tries++
		) {
			pause(5000);
			r = this.neodTry(...args);
		}
		if (r.error !== undefined)
			throw new Error(`neod ${args.join(" ").slice(0, 300)}: ${r.error}`);
		return r.answer;
	}
	neodTry(...args) {
		const words = args.map((a) =>
			typeof a === "string" ? a : JSON.stringify(a),
		);
		const quoted = words
			.map((w) => `'${w.replaceAll("'", `'\\''`)}'`)
			.join(" ");
		const r = this.ssh(
			`sudo /opt/neo/node/bin/node /root/proof/neod.mjs ${quoted}`,
			{ ok: true, timeoutS: 1800 },
		);
		try {
			return JSON.parse(r.out.trim().split("\n").at(-1));
		} catch {
			return {
				error: `no answer (exit ${r.code}): ${`${r.out}${r.err}`.slice(-1500)}`,
			};
		}
	}

	bootId() {
		const r = this.ssh("cat /proc/sys/kernel/random/boot_id", {
			ok: true,
			timeoutS: 15,
		});
		return r.code === 0 ? r.out.trim() : null;
	}

	/** Waits until ssh answers; how many seconds that took. */
	waitSsh(limitS = 300, notBoot = null) {
		const from = Date.now();
		for (;;) {
			const id = this.bootId();
			if (id !== null && id !== notBoot) return (Date.now() - from) / 1000;
			if (Date.now() - from > limitS * 1000)
				throw new Error(
					`no ssh from ${this.name} after ${limitS} s\n${this.consoleEnd(60)}`,
				);
			if (!this.running()) throw new Error(`${this.name} died`);
			this.unlock?.();
			pause(1000);
		}
	}

	/** Puts guest/cut.sh in front of these programs of the guest. */
	standInFor(...programs) {
		this.put(join(HERE, "guest/cut.sh"), "/root/proof/cut.sh", "0755");
		for (const p of programs)
			this.sh(
				`[ -e ${p}.real ] || { mv ${p} ${p}.real; install -m 0755 /root/proof/cut.sh ${p}; }`,
			);
	}

	/** Starts a command of root's that goes on by itself; `input` is a file for its standard input. */
	begin(command, { input = "/dev/null" } = {}) {
		this.sh(
			`systemctl stop proof-op 2>/dev/null || true; systemctl reset-failed proof-op 2>/dev/null || true
cat >/root/proof/op.sh <<'PROOF'
${command}
PROOF
systemd-run --quiet --unit=proof-op -p RemainAfterExit=yes -p StandardInput=file:${input} -p StandardOutput=truncate:/run/proof-op.log -p StandardError=inherit bash /root/proof/op.sh`,
		);
	}
	/** Its exit code and output once it ended. */
	ended(limitS = 300) {
		return this.until(
			"the command ended",
			`s="$(systemctl show proof-op -p SubState --value)"; [ "$s" = exited ] || [ "$s" = failed ] || exit 1
echo "exit $(systemctl show proof-op -p ExecMainStatus --value)"; cat /run/proof-op.log`,
			limitS,
			500,
		);
	}

	/**
	 * Runs `begin` and cuts the power at one call of the programs behind guest/cut.sh. False when the command ended before that call.
	 */
	cutAt(call, when, begin, limitS = 240) {
		this.sh(
			`rm -rf /run/neo-proof; mkdir -m 0777 /run/neo-proof; echo '${call} ${when}' >/run/neo-proof/at`,
		);
		begin();
		const said = this.until(
			`call ${call} came or the command ended`,
			`[ ! -e /run/neo-proof/hit ] || { echo hit; exit 0; }
s="$(systemctl show proof-op -p SubState --value)"; [ "$s" = exited ] || [ "$s" = failed ] || exit 1; echo ended`,
			limitS,
			300,
		);
		if (said !== "hit") return false;
		this.cutPower();
		this.start();
		this.waitSsh(400);
		return true;
	}
	/**
	 * Runs `begin` and resets the guest the moment `condition` (guest/cut-when.py) is true, `delayS` later (`how`: `kill` only neod, `docker`
	 * restarts Docker alone). False when that did not come.
	 */
	cutWhen(condition, begin, { delayS = 0, limitS = 300, how = "" } = {}) {
		const old = this.bootId();
		this.put(join(HERE, "guest/cut-when.py"), "/root/proof/cut-when.py");
		this.sh(
			`systemctl reset-failed proof-cut 2>/dev/null || true
systemd-run --quiet --unit=proof-cut -p StandardOutput=file:/run/proof-cut.log python3 -I /root/proof/cut-when.py "$(cat <<'PROOF'
${condition}
PROOF
)" ${delayS} ${how}
until grep -q watching /run/proof-cut.log; do sleep 0.1; done`,
		);
		begin();
		const end = Date.now() + limitS * 1000;
		for (;;) {
			const id = this.bootId();
			if (id !== null && id !== old) return true;
			if (
				how &&
				this.try("grep -q 'killed\\|restarted' /run/proof-cut.log").code === 0
			)
				return true;
			if (Date.now() > end) {
				if (id !== null) this.sh("systemctl stop proof-cut");
				return false;
			}
			pause(1000);
		}
	}
	/** What the programs behind guest/cut.sh were called with. */
	calls() {
		return this.sh("cat /run/neo-proof/calls 2>/dev/null || true")
			.split("\n")
			.filter((l) => l !== "");
	}

	/** Restarts the guest cleanly and waits for it. */
	reboot(limitS = 400) {
		const old = this.bootId();
		this.ssh("sudo systemctl reboot", { ok: true });
		return this.waitSsh(limitS, old);
	}

	/** Until `script` (root) succeeds; its output. */
	until(what, script, limitS = 120, everyMs = 1000) {
		const end = Date.now() + limitS * 1000;
		for (;;) {
			const r = this.try(script, { timeoutS: Math.max(30, limitS) });
			if (r.code === 0) return r.out.trimEnd();
			if (Date.now() > end)
				throw new Error(
					`not within ${limitS} s: ${what}\n${`${r.out}${r.err}`.slice(-2000)}`,
				);
			pause(everyMs);
		}
	}

	/** Until neod itself answers. */
	waitNeod(limitS = 240) {
		// the one in the image may be older than this commit
		if (!this.hasClient) {
			this.put(join(HERE, "guest/neod.mjs"), "/root/proof/neod.mjs");
			this.hasClient = true;
		}
		this.until(
			"neod answers",
			"curl -fsS --max-time 5 http://127.0.0.1:8080/trpc/auth.status >/dev/null",
			limitS,
		);
	}

	/** The kernel's name (`sdb`) of a disk of the proof. */
	dev(id) {
		return this.until(
			`the disk ${id} is there`,
			`udevadm settle; lsblk -dnro NAME,SERIAL | awk '$2 == "NEOPROOF${id.toUpperCase()}" { print $1; n++ } END { exit n != 1 }'`,
			30,
		);
	}

	consoleEnd(lines = 40) {
		return existsSync(this.console)
			? readFileSync(this.console, "utf8").split("\n").slice(-lines).join("\n")
			: "";
	}
}
