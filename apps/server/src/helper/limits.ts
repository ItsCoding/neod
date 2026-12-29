import { existsSync } from "node:fs";
import {
	HELPER_DEFAULT_TIMEOUT_MS,
	HELPER_MAX_PROGRESS_BYTES,
	HELPER_MAX_REQUEST_BYTES,
	HELPER_MAX_RESPONSE_BYTES,
	HELPER_PROGRESS_MIN_INTERVAL_MS,
} from "@neo/shared";
import { PROBE_TIMEOUT_MS, STAT_BIN } from "./child.js";

// The child runner and the mount probe live in child.ts and are exported here, with the bounds they run under.
export {
	type ChildCall,
	type MountProbe,
	probeMount,
	type RunChild,
	runChild,
} from "./child.js";

/** Every bound of neo-helper in one place (4.1m). A change here is a change of the security surface. */
export const LIMITS = {
	/** Bytes of a request, counted before anything is parsed. */
	maxRequestBytes: HELPER_MAX_REQUEST_BYTES,
	maxResponseBytes: HELPER_MAX_RESPONSE_BYTES,
	/** From accepting a connection to the answer being written, for an operation that declares no `timeoutMs` of its own. */
	requestTimeoutMs: HELPER_DEFAULT_TIMEOUT_MS,
	maxConnections: 4,
	/** The process ends after this long without a connection; socket activation starts it again. */
	idleExitMs: 60_000,
	/** `qemu.log.tail` reads at most this much of the end of the file. */
	logWindowBytes: 4 * 1024 * 1024,
	logLineChars: 2000,
	qemuImgTimeoutMs: 30_000,
	qemuImgAddressSpaceBytes: 1024 * 1024 * 1024,
	qemuImgCpuSeconds: 30,
	qemuImgMaxOutputBytes: 1024 * 1024,
	/** `stat -f` on a mount point is killed after this (a hung network mount blocks it for good). */
	probeTimeoutMs: PROBE_TIMEOUT_MS,
	/** One `systemctl` call of the mount operations (a mount waits up to 30 s for its server, a stop up to 45 s). */
	systemctlTimeoutMs: 60_000,
	/** `mount.status` gives the probe this long in all, on top of the kill timer of `stat` itself. */
	mountProbeDeadlineMs: PROBE_TIMEOUT_MS + 1000,
	/** `notes.bind.start/stop` that would change something: at least this far apart, and at most this many in a minute. */
	notesBindMinGapMs: 5000,
	notesBindMaxPerMinute: 12,
	/** `apt.check`, `apt.upgrade`, `apt.security.set`: a start closer than this to the one before is refused. */
	aptStartMinGapMs: 5000,
	/** `system.reboot` and `system.poweroff`: one of them in a minute. */
	hostPowerMinGapMs: 60_000,
	/** The `systemctl` of those two; together with the look before it, it stays below the operation's own timer. */
	hostPowerTimeoutMs: 15_000,
	/** `service.restart`: the same service again only after this long; its look at the units, and the call that plans it. */
	serviceRestartMinGapMs: 30_000,
	serviceShowTimeoutMs: 10_000,
	/** `journal.read`: at once, and begun within a second; `journal.boots` counts too. */
	journalAtOnce: 2,
	journalPerSecond: 5,
	/** What journalctl printed until then is the answer. */
	journalTimeoutMs: 10_000,
	journalBootsTimeoutMs: 5000,
	/** A search reads the log in portions, until it has what was asked for or one of these is reached. */
	journalPortion: 1000,
	journalRowsMax: 10_000,
	journalReadMs: 12_000,
	/** Taking the secrets out of one answer: what is done by then is the answer. */
	journalWorkMs: 5000,
	/** One entry as JSON; a longer one is only known by its place. */
	journalLineBytes: 256 * 1024,
	journalKeptBytes: 4 * 1024 * 1024,
	/** Everything it prints. The largest entry there can be (a field sent a thousand times) fits a few times. */
	journalReadBytes: 64 * 1024 * 1024,
	/** `proc.top` looks at most at this many processes; with more the answer says `truncated`. */
	procMaxExamined: 16_384,
	/** Bytes read of one `stat`, `statm`, `cgroup` and `cmdline` file, and of /etc/passwd and meminfo (a longer file is cut). */
	procStatBytes: 4096,
	procCgroupBytes: 4096,
	/** Long enough for the longest deploy hook and the name behind it, by which its script is masked. */
	procCmdlineBytes: 16 * 1024,
	procPasswdBytes: 1024 * 1024,
	/** Between the two reads of the CPU times (the share of a core is measured over this window). */
	procSamplePauseMs: 400,
	/** Files read at the same time. */
	procConcurrency: 32,
	/** `proc.sample`: bytes read of one `io` file; calls closer together than this get the last look again. */
	procIoBytes: 4096,
	procSampleMinGapMs: 1000,
	/** `proc.sample` and `proc.files`: after this the answer holds what was read so far and says `truncated`. */
	procDeadlineMs: 2000,
	/** `proc.files` and the busy-share holders: bytes of one mountinfo, fds of one process, fd and cwd links of one call. */
	procMountinfoBytes: 1024 * 1024,
	shareFilesMaxFds: 4096,
	shareFilesMaxReadlinks: 100_000,
	/** `proc.sockets`: fd links of one call. */
	procSocketsMaxLinks: 100_000,
	/** Open files and working folders on shares kept in one scan (their names are held in memory). */
	shareFilesMaxHeld: 10_000,
	/** `proc.files`: holders and files of one holder, and the bytes of all file entries (the answer limit is 16 MiB). */
	shareFilesMaxHolders: 200,
	shareFilesMaxFiles: 64,
	shareFilesMaxAnswerBytes: 8 * 1024 * 1024,
	/** `power.read`: calls closer together than this are refused; bytes read of one of its three small files. */
	powerMinGapMs: 1000,
	powerFileBytes: 64,
	/** `disk.scan`: the walk's answer is read up to this many bytes (the helper's own answer limit is 16 MiB). */
	diskWalkMaxOutputBytes: 12 * 1024 * 1024,
	/** How long a stopped or overdue walk may take to wrap up before it is killed. */
	diskWalkGraceMs: 30_000,
	/** A long operation tells its client how far it is at most this often, in lines of at most `maxProgressBytes`, and never while the connection holds more than `maxProgressBacklogBytes` unsent. */
	progressMinIntervalMs: HELPER_PROGRESS_MIN_INTERVAL_MS,
	maxProgressBytes: HELPER_MAX_PROGRESS_BYTES,
	maxProgressBacklogBytes: 64 * 1024,
	/** Characters of a request value kept in the journal line, and of a validation message sent back. */
	auditValueChars: 80,
	errorMessageChars: 200,
} as const;

/** The shape of LIMITS with plain numbers, so tests can pass smaller bounds. */
export type Limits = { [K in keyof typeof LIMITS]: number };

/** The only places the helper reads from, and the only program it runs. */
export const FIXED = {
	logRoot: "/var/log/libvirt/qemu",
	imageRoot: "/var/lib/libvirt/images/neo-vms",
	prlimit: "/usr/bin/prlimit",
	qemuImg: "/usr/bin/qemu-img",
	stat: STAT_BIN,
	systemctl: "/usr/bin/systemctl",
	/** neo's self-update starts its installer with it (helper/neo-update.ts), always the same fixed argv. */
	systemdRun: "/usr/bin/systemd-run",
	/** `host.timezone.set` and `host.ntp.set` (helper/host-settings.ts): `list-timezones`, `set-timezone`, `set-ntp`. */
	timedatectl: "/usr/bin/timedatectl",
	/** `host.name.set` runs this in a transient unit with one argument, the checked name (installed by stage 67). */
	setName: "/usr/local/lib/neo/host/set-name.sh",
	/** `tailscale.routes.set` runs this with one fixed argv: `set --advertise-routes=<list>`. */
	tailscale: "/usr/bin/tailscale",
	/** The only directory the helper writes units to, and the only directory it makes mount points in (4.2a). */
	unitDir: "/etc/systemd/system",
	mountRoot: "/mnt/neo",
	version: "/opt/neo/current/VERSION",
	/** The only two places the firmware state of a machine lives in (4.3a read, 4.3c write). */
	nvramDir: "/var/lib/libvirt/qemu/nvram",
	swtpmDir: "/var/lib/libvirt/swtpm",
	/**
	 * neod's own folder for the UEFI and TPM files a firmware step removes or replaces (root 0700, made by install stage 65). Under
	 * /var/lib/libvirt on purpose: TPM state is secret, and that folder is on the encrypted volume when the state lock is configured.
	 */
	keptFirmwareDir: "/var/lib/libvirt/neo-firmware",
	/** Where libvirt shows that a domain runs: its status file and the swtpm pid and socket files. */
	qemuRunDir: "/run/libvirt/qemu",
	swtpmRunDir: "/run/libvirt/qemu/swtpm",
	/** Where the five neo-apt-* units write their logs (root-owned, made by install stage 69). */
	aptDir: "/var/lib/neo-apt",
	/** The hardware check: the folder of its request, status, report and test files (root 0755, made by install stage 78). */
	hwcheckDir: "/var/lib/neo-hwcheck",
	/** Where the host bundles of auto-update are written (root 0700, made by install stage 69). */
	autoUpdateDir: "/var/lib/neo-apt/auto-update",
	tar: "/usr/bin/tar",
	dpkgQuery: "/usr/bin/dpkg-query",
	qemuConf: "/etc/libvirt/qemu.conf",
	passwd: "/etc/passwd",
	/** `proc.top` reads this and nothing else of the process table (never environ, fd, maps or mem). */
	procRoot: "/proc",
	group: "/etc/group",
	/** `power.read` lists this directory and reads three small files of each RAPL domain (never anything else of /sys). */
	powercapDir: "/sys/class/powercap",
	/** Where the links of `powercapDir` lead; an entry that resolves anywhere else is ignored. */
	powercapDevicesDir: "/sys/devices/virtual/powercap",
	/** `box.release` reads the role in neo.env and deletes the two key files of box 1 in the ssh folder (a box only). */
	neoEnv: "/etc/neo/neo.env",
	/** `journal.read`; on a box, the key of the panel, for the lines its own connection writes. */
	journalctl: "/usr/bin/journalctl",
	agentKeys: "/etc/neo/ssh/agent.keys",
	boxSshDir: "/etc/neo/ssh",
	/** The state lock config: while it exists the helper writes the share mount units to the volume, not to the readable root. */
	stateLockConf: "/etc/neo/state-lock.conf",
	/** With the state lock: the units go to tmpfs (what systemd loads) and to the volume (what comes back after a reboot). */
	runUnitDir: "/run/systemd/system",
	stateUnitDir: "/srv/neo-state/systemd",
	/** `statelock.tls.sync` reads the panel name's certificate here (Caddy's file storage) and writes it to `unlockTlsDir`. */
	caddyStorage: "/var/lib/neo-caddy/data",
	unlockTlsDir: "/etc/neo/unlock-tls",
	/** `statelock.lockout.check` runs sshd -T (settings only, nothing is started) and reads the root copy of the ssh keys. */
	sshd: "/usr/sbin/sshd",
	sshAuthDir: "/etc/ssh/authorized_keys",
	/** `statelock.lockout.check` compares the units that pull a listed unit in with this list (installed by stage 58). */
	stateUnitsList: "/usr/local/lib/neo/state-lock/units.list",
	/** `disk.scan` reads the helper's own mount table, and starts its walk under these two programs (low CPU and I/O priority). */
	mountinfo: "/proc/self/mountinfo",
	nice: "/usr/bin/nice",
	ionice: "/usr/bin/ionice",
} as const;

/**
 * Where the helper writes unit files. Without the state lock: `/etc/systemd/system`, as always. With it (its config file exists
 * when the helper starts; the helper is socket activated and ends after a minute without a request, so a change is seen soon):
 * the units go to tmpfs, where systemd loads them, and to the encrypted volume, where they survive a reboot, because a mount
 * unit's name and content carry the name of the share.
 */
export function unitDirs(exists: (path: string) => boolean = existsSync): {
	unitDir: string;
	persistDir?: string;
} {
	return exists(FIXED.stateLockConf)
		? { unitDir: FIXED.runUnitDir, persistDir: FIXED.stateUnitDir }
		: { unitDir: FIXED.unitDir };
}
