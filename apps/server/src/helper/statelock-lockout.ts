import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LockoutCheckResult } from "@neo/shared";
import { type RunChild, runChild } from "./child.js";
import { FIXED } from "./limits.js";
import type { Handlers, OpsModule } from "./ops.js";

/**
 * `statelock.lockout.check`: what would lock the owner out after the next reboot, while the host is unlocked (review m8; the
 * same questions as install/lib.sh `state_lock_lockout_problems`, which the installer and verify.sh ask). While the state is
 * locked the lock page and ssh are the only way in, and both depend on files on the readable root:
 *   - sshd, for the login user and for loopback and each given address (a Match Address block can differ for each): the keys come
 *     from /etc/ssh/authorized_keys/%u, public key authentication is on, AllowUsers/AllowGroups let the user in
 *   - that key file exists and holds a public key
 *   - the lock page's certificate and key (/etc/neo/unlock-tls) exist, belong together and are valid for at least 7 more days
 *   - no unit outside units.list pulls a listed unit in (`systemctl cat` and `list-dependencies --reverse`, both read-only)
 *
 * READ-ONLY. The programs are `sshd -T -C <spec>` (it prints the settings and starts nothing) and those two systemctl queries, with
 * names taken from units.list that a name check passed; the spec is built here from
 * a login that matched `^[a-z_][a-z0-9_.-]{0,31}$` and IPv4 addresses, so no argument can carry an option. The files are fixed
 * paths. The answer is a short sentence per problem and never a key, a path of a key, or a line of sshd's output beyond the one
 * value that was wrong (cut to 120 characters).
 */

/** The certificate must be good for at least this many more days (the installer refuses a switch below 7). */
export const LOCKOUT_MIN_DAYS = 7;
/** The cap of one `sshd -T` call. The calls (loopback and up to 3 addresses) run side by side, inside the op's 20 s (review 3, p10). */
export const LOCKOUT_SSHD_TIMEOUT_MS = 4000;
const DAY_MS = 86_400_000;
const KEYS_ROOT_COPY = "/etc/ssh/authorized_keys/%u";
/** A public key line, with or without options in front of it. */
const PUBLIC_KEY =
	/(^|[ \t])(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com) [A-Za-z0-9+/]{20,}={0,3}([ \t].*)?$/m;

export interface LockoutDeps {
	/** `/etc/ssh/authorized_keys`: the root copy of the login user's keys. */
	sshAuthDir: string;
	/** `/etc/neo/unlock-tls`. */
	unlockTlsDir: string;
	/** `/etc/group` and `/etc/passwd`, for AllowGroups. */
	groupFile: string;
	passwdFile: string;
	now: () => number;
	/** Runs `sshd` with these arguments (never a shell). Tests replace it. */
	runSshd: (args: string[]) => Promise<{ code: number | null; stdout: string }>;
	/** `/usr/local/lib/neo/state-lock/units.list`. */
	unitsList: string;
	/** Runs `systemctl` with these arguments (`cat` and `list-dependencies --reverse` only: both read). Tests replace it. */
	runSystemctl: (
		args: string[],
	) => Promise<{ code: number | null; stdout: string }>;
}

export const defaultLockoutDeps = (run: RunChild = runChild): LockoutDeps => ({
	sshAuthDir: FIXED.sshAuthDir,
	unlockTlsDir: FIXED.unlockTlsDir,
	groupFile: FIXED.group,
	passwdFile: FIXED.passwd,
	unitsList: FIXED.stateUnitsList,
	runSystemctl: (args) =>
		run({
			file: FIXED.systemctl,
			args,
			timeoutMs: LOCKOUT_SSHD_TIMEOUT_MS,
			maxOutputBytes: 256 * 1024,
			label: "systemctl",
		}),
	now: () => Date.now(),
	runSshd: (args) =>
		run({
			file: FIXED.sshd,
			args,
			timeoutMs: LOCKOUT_SSHD_TIMEOUT_MS,
			maxOutputBytes: 256 * 1024,
			label: "sshd",
		}),
});

const cut = (s: string, n = 120): string =>
	s.length > n ? `${s.slice(0, n)}...` : s;

/** `*` and `?` globs of AllowUsers/AllowGroups; every other character is itself. */
function globMatch(pattern: string, value: string): boolean {
	const re = new RegExp(
		`^${pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*/g, ".*")
			.replace(/\?/g, ".")}$`,
	);
	return re.test(value);
}

/** Whether the patterns of an Allow list let `value` in: one positive pattern matches and no negated one does. */
function allowed(
	patterns: string[],
	value: string,
	stripHost: boolean,
): boolean {
	let ok = false;
	for (const p of patterns) {
		if (p.startsWith("!")) {
			if (globMatch(p.slice(1), value)) return false;
			continue;
		}
		const name = stripHost ? (p.split("@")[0] ?? p) : p;
		if (globMatch(name, value)) ok = true;
	}
	return ok;
}

async function groupsOf(deps: LockoutDeps, login: string): Promise<string[]> {
	const [groups, passwd] = await Promise.all([
		readFile(deps.groupFile, "utf8").catch(() => ""),
		readFile(deps.passwdFile, "utf8").catch(() => ""),
	]);
	const names = new Set<string>();
	let primary: string | null = null;
	for (const line of passwd.split("\n")) {
		const f = line.split(":");
		if (f[0] === login) primary = f[3] ?? null;
	}
	for (const line of groups.split("\n")) {
		const [name, , gid, members] = line.split(":");
		if (!name) continue;
		if (gid === primary || (members ?? "").split(",").includes(login))
			names.add(name);
	}
	return [...names];
}

/**
 * The ports sshd listens on, from its own settings (`sshd -T`, no Match criteria): a Match LocalPort block must be judged for the port the host
 * is reached on, not for 22 (E3b review 14, m3). Port 22 when sshd does not say.
 */
async function sshdPorts(deps: LockoutDeps): Promise<number[]> {
	const out = await deps
		.runSshd(["-T"])
		.catch(() => ({ code: null, stdout: "" }));
	const ports: number[] = [];
	const add = (value: string | undefined) => {
		if (!/^[0-9]{1,5}$/.test(value ?? "")) return;
		const n = Number(value);
		if (n >= 1 && n <= 65535 && !ports.includes(n)) ports.push(n);
	};
	for (const line of out.stdout.split("\n")) {
		const [key, value] = line.trim().split(/\s+/);
		const k = key?.toLowerCase();
		if (k === "port") add(value);
		// `ListenAddress host:port` or `[v6]:port` names a port too, with no Port line at all (review 15, N7); a bare address has none
		else if (k === "listenaddress")
			add(
				/^\[.*\]:([0-9]+)$/.exec(value ?? "")?.[1] ??
					/^[^:]+:([0-9]+)$/.exec(value ?? "")?.[1],
			);
	}
	return ports.length > 0 ? ports : [22];
}

async function sshdProblems(
	deps: LockoutDeps,
	login: string,
	addr: string,
	port = 22,
): Promise<string[]> {
	const out = await deps
		.runSshd([
			"-T",
			"-C",
			`user=${login},host=localhost,addr=${addr},laddr=${addr},lport=${port}`,
		])
		.catch(() => ({ code: null, stdout: "" }));
	if (out.code !== 0 || out.stdout === "")
		return [
			`sshd could not print its settings for ${login} on ${addr}: ssh while the host is locked cannot be checked`,
		];
	const values = new Map<string, string[]>();
	for (const line of out.stdout.split("\n")) {
		const [key, ...rest] = line.trim().split(/\s+/);
		if (!key) continue;
		const k = key.toLowerCase();
		values.set(k, [...(values.get(k) ?? []), ...rest]);
	}
	const problems: string[] = [];
	const keyFiles = values.get("authorizedkeysfile") ?? [];
	if (!keyFiles.includes(KEYS_ROOT_COPY))
		problems.push(
			`sshd reads the keys of ${login} on ${addr} from [${cut(keyFiles.join(" "))}], not from ${KEYS_ROOT_COPY}: ssh does not open while the host is locked`,
		);
	if ((values.get("pubkeyauthentication") ?? [])[0]?.toLowerCase() !== "yes")
		problems.push(
			`public key authentication is off for ${login} on ${addr}: no key opens ssh while the host is locked`,
		);
	const users = values.get("allowusers");
	if (users && !allowed(users, login, true))
		problems.push(
			`sshd AllowUsers [${cut(users.join(" "))}] does not let ${login} in on ${addr}`,
		);
	const groups = values.get("allowgroups");
	const denyGroups = values.get("denygroups");
	if (groups || denyGroups) {
		const mine = await groupsOf(deps, login);
		if (groups && !mine.some((g) => allowed(groups, g, false)))
			problems.push(
				`sshd AllowGroups [${cut(groups.join(" "))}] includes no group of ${login} on ${addr}`,
			);
		if (denyGroups?.some((p) => mine.some((g) => globMatch(p, g))))
			problems.push(
				`sshd DenyGroups [${cut(denyGroups.join(" "))}] refuses a group of ${login} on ${addr}`,
			);
	}
	// DenyUsers: one matching pattern refuses the login (review 3, p9)
	const denyUsers = values.get("denyusers");
	if (denyUsers?.some((p) => globMatch(p.split("@")[0] ?? p, login)))
		problems.push(
			`sshd DenyUsers [${cut(denyUsers.join(" "))}] refuses ${login} on ${addr}`,
		);
	// AuthenticationMethods: a key alone must be enough (`any`, or an alternative that is exactly `publickey`)
	const methods = values.get("authenticationmethods");
	if (methods && !methods.some((m) => m === "any" || m === "publickey"))
		problems.push(
			`sshd AuthenticationMethods [${cut(methods.join(" "))}] does not let a key alone in for ${login} on ${addr}`,
		);
	return problems;
}

async function certificateProblems(deps: LockoutDeps): Promise<string[]> {
	const [cert, key] = await Promise.all([
		readFile(join(deps.unlockTlsDir, "cert.pem")).catch(() => null),
		readFile(join(deps.unlockTlsDir, "key.pem")).catch(() => null),
	]);
	if (!cert?.length || !key?.length)
		return [
			"the lock page has no certificate yet: it does not start while the host is locked; neod copies it from Caddy once the panel name has a certificate",
		];
	try {
		const x = new X509Certificate(cert);
		const left = Date.parse(x.validTo) - deps.now();
		if (left < LOCKOUT_MIN_DAYS * DAY_MS)
			return [
				left <= 0
					? "the lock page's certificate has expired: the page does not open while the host is locked"
					: `the lock page's certificate expires in ${Math.max(1, Math.floor(left / DAY_MS))} days and has not been renewed: the page does not open while the host is locked`,
			];
		if (!x.checkPrivateKey(createPrivateKey(key)))
			return [
				"the lock page's key does not belong to its certificate: the page does not start while the host is locked",
			];
	} catch {
		return [
			"the lock page's certificate or key cannot be read as a certificate: the page does not start while the host is locked",
		];
	}
	return [];
}

async function keyFileProblems(
	deps: LockoutDeps,
	login: string,
): Promise<string[]> {
	const text = await readFile(join(deps.sshAuthDir, login), "utf8").catch(
		() => "",
	);
	return PUBLIC_KEY.test(text)
		? []
		: [
				`${deps.sshAuthDir === FIXED.sshAuthDir ? "/etc/ssh/authorized_keys" : deps.sshAuthDir}/${login} holds no key (missing, empty or not a public key): no key opens ssh while the host is locked`,
			];
}

/** A unit name as units.list has them; anything else is not passed to systemctl. */
const UNIT_NAME =
	/^[A-Za-z0-9][A-Za-z0-9@:._-]{0,100}\.(service|socket|target|timer)$/;
/** How many `systemctl` calls run at once (about 40 units, each capped at 4 s: they fit the op's 20 s). */
const SYSTEMCTL_PARALLEL = 8;

/**
 * Units that are not in units.list but pull a listed unit in (Wants=, Requires=, an enabled [Install] link): at a locked boot they would
 * start it, and with the drop-in that pulls neo-state-binds.service in, which waits for a volume that is not open. The same question
 * as install/lib.sh `state_lock_stray_dependents`, asked on the running host: a package upgrade that enabled something new shows up
 * here before the next reboot (review 4, E2). neo-unlocked.target is the one dependent that is meant.
 */
/**
 * True when <dep> only has <unit> as PartOf= (a restart follows it, nothing is started): on Debian 13 nfs-utils.service is that for rpc-statd,
 * rpc-statd-notify and nfs-blkmap, and `list-dependencies --reverse` lists it (E3b bug 8; install/lib.sh state_lock_partof_only).
 */
async function partOfOnly(
	deps: LockoutDeps,
	dep: string,
	unit: string,
): Promise<boolean> {
	const words = (s: string) => s.split(/\s+/).filter((w) => w !== "");
	const owners = await deps.runSystemctl([
		"show",
		"--value",
		"-p",
		"PartOf",
		"--",
		unit,
	]);
	if (owners.code !== 0 || !words(owners.stdout).includes(dep)) return false;
	const pulls = await deps.runSystemctl([
		"show",
		"--value",
		"-p",
		"Wants",
		"-p",
		"Requires",
		"-p",
		"BindsTo",
		"-p",
		"Requisite",
		"-p",
		"Upholds",
		"--",
		dep,
	]);
	return pulls.code === 0 && !words(pulls.stdout).includes(unit);
}

async function strayProblems(deps: LockoutDeps): Promise<string[]> {
	const text = await readFile(deps.unitsList, "utf8").catch(() => null);
	if (text === null) return [];
	const listed = text
		.split("\n")
		.map((l) => l.trim().split(/\s+/)[0] ?? "")
		.filter((u) => u !== "" && !u.startsWith("#") && UNIT_NAME.test(u));
	const allowedUnits = new Set([...listed, "neo-unlocked.target"]);
	const found = new Set<string>();
	let next = 0;
	const worker = async () => {
		for (let i = next++; i < listed.length; i = next++) {
			const unit = listed[i] as string;
			const exists = await deps.runSystemctl(["cat", "--", unit]);
			if (exists.code !== 0) continue;
			const rev = await deps.runSystemctl([
				"list-dependencies",
				"--reverse",
				"--plain",
				"--no-pager",
				"--",
				unit,
			]);
			if (rev.code !== 0) continue;
			for (const line of rev.stdout.split("\n")) {
				const dep = line.replace(/^[\s●]+/u, "").trim();
				if (dep === "" || dep === unit || allowedUnits.has(dep)) continue;
				if (!UNIT_NAME.test(dep)) continue;
				if (await partOfOnly(deps, dep, unit)) continue;
				found.add(`${dep} wants ${unit}`);
			}
		}
	};
	await Promise.all(Array.from({ length: SYSTEMCTL_PARALLEL }, () => worker()));
	if (found.size === 0) return [];
	const lines = [...found].sort();
	const shown = lines.slice(0, 3).join(", ");
	const more = lines.length > 3 ? ` (+${lines.length - 3} more)` : "";
	return [
		`these units pull in a unit that needs the volume, so they start it while the host is locked: ${shown}${more}; run install/verify.sh and add them to install/state-lock/units.list`,
	];
}

export function createLockoutModule(
	deps: LockoutDeps,
): OpsModule & { ops: Pick<Handlers, "statelock.lockout.check"> } {
	return {
		unitNames: [],
		ops: {
			async "statelock.lockout.check"({
				login,
				addresses,
			}): Promise<LockoutCheckResult> {
				// every address at once: one after the other, four capped calls did not fit the op's timeout (review 3, p10)
				const ports = await sshdPorts(deps);
				const perAddress = await Promise.all(
					["127.0.0.1", ...addresses.filter((a) => a !== "127.0.0.1")].flatMap(
						(addr) =>
							ports.map(async (port) =>
								(await sshdProblems(deps, login, addr, port)).map((p) =>
									port === 22 ? p : `${p} (port ${port})`,
								),
							),
					),
				);
				const problems: string[] = perAddress.flat();
				problems.push(...(await keyFileProblems(deps, login)));
				problems.push(...(await certificateProblems(deps)));
				problems.push(...(await strayProblems(deps)));
				return {
					problems: problems.slice(0, 20).map((p) => cut(p, 300)),
				};
			},
		},
	};
}
