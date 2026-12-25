import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NeoRunStatusFile } from "../../packages/shared/src/neo-update.js";

// The shared setup of the tests of install/update/*.sh: the scripts run against a temporary tree (the NEO_UPDATE_* variables move
// every path) with fake systemctl, curl, sleep, install, mv, runuser, id and systemd-run, so what is checked is what they decide.
export const dirOfScripts = join(
	import.meta.dirname,
	"..",
	"..",
	"install",
	"update",
);
export const RUN = "0123456789abcdef";
export const OLD = "0.0.0-old0001";
export const NEW = "0.0.0-new0002";
export const KEY_ID = "0123456789ABCDEF";
export const uid = String(process.getuid?.() ?? 0);

let dir = "";
export const base = () => dir;
export const p = (name: string) => join(dir, name);

export function fakeBin() {
	const bin = p("bin");
	mkdirSync(bin);
	const script = (name: string, body: string) => {
		writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	};
	// records every call; `is-active` answers from the file `neo-active` (absent: inactive)
	script(
		"systemctl",
		`echo "systemctl $*" >> '${p("calls")}'\nif [ "$1" = is-active ]; then [ -e '${p("neo-active")}' ]; exit $?; fi\nif [ "$1" = start ]; then : > '${p("neo-active")}'; fi\nif [ "$1" = stop ]; then rm -f '${p("neo-active")}'; fi\nexit 0`,
	);
	// /healthz: answers with what the file `neo-answers` holds (absent: no answer); `neo-answers-once` makes only the first call answer
	script(
		"curl",
		`echo "curl $*" >> '${p("calls")}'\n[ -e '${p("neo-answers")}' ] || exit 1\ncase " $* " in *" -o "*) exit 0;; esac\nif [ -e '${p("neo-answers-once")}' ]; then if [ -e '${p("neo-answered")}' ]; then exit 1; fi; : > '${p("neo-answered")}'; fi\ncat '${p("neo-answers")}'`,
	);
	script("sleep", "exit 0");
	// `runuser -u <user> -- cmd ...`: records the call and runs cmd as the test user
	script(
		"runuser",
		`echo "runuser $*" >> '${p("calls")}'\nshift 2\n[ "$1" = -- ] && shift\nexec "$@"`,
	);
	// no -o/-g off root: copy (or make folders with -d)
	script(
		"install",
		'mode=""; dirs=0; files=(); while [ $# -gt 0 ]; do case "$1" in -m) mode="$2"; shift 2;; -o|-g) shift 2;; -d) dirs=1; shift;; *) files+=("$1"); shift;; esac; done\nif [ "$dirs" = 1 ]; then for d in "${files[@]}"; do mkdir -p "$d"; [ -n "$mode" ] && chmod "$mode" "$d"; done; exit 0; fi\ncp "${files[0]}" "${files[1]}" && chmod "$mode" "${files[1]}"',
	);
	// GNU `mv -T`
	script(
		"mv",
		// GNU `mv -T` replaces the destination even when it is a link to a folder; BSD mv would move into the folder
		'args=(); t=0; for a in "$@"; do if [ "$a" = -T ]; then t=1; else args+=("$a"); fi; done\nif [ "$t" = 1 ]; then dest="${args[${#args[@]}-1]}"; [ -L "$dest" ] && rm -f "$dest"; fi\nexec /bin/mv "${args[@]}"',
	);
	// the neo CLI of the tests runs as a user that is "root" for `id -u` only when the file `as-root` exists
	script(
		"id",
		`if [ "$1" = -u ] && [ -e '${p("as-root")}' ]; then echo 0; exit 0; fi\nexec /usr/bin/id "$@"`,
	);
	// records the unit it would start
	script("systemd-run", `echo "systemd-run $*" >> '${p("calls")}'\nexit 0`);
	return bin;
}

export function env(
	extra: Record<string, string> = {},
): Record<string, string> {
	return {
		PATH: `${p("bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
		HOME: dir,
		// the scripts honour the NEO_UPDATE_* overrides below only with this marker (see install/update/lib.sh)
		NEO_UPDATE_TEST_MARKER: p("test-only"),
		NEO_UPDATE_ROOT: p("root"),
		NEO_UPDATE_OPT: p("opt"),
		NEO_UPDATE_STATE: p("state"),
		NEO_UPDATE_ENV: p("neo.env"),
		NEO_UPDATE_SYSTEMD: p("systemd"),
		NEO_UPDATE_ROOT_UID: uid,
		NEO_UPDATE_HEALTH_SECONDS: "3",
		NEO_UPDATE_HEALTH_AGAIN: "0",
		...extra,
	};
}

export const sh = (
	script: string,
	args: string[],
	extra: Record<string, string> = {},
) =>
	spawnSync("bash", [join(dirOfScripts, script), ...args], {
		encoding: "utf8",
		env: env(extra),
	});

export const calls = () =>
	existsSync(p("calls"))
		? readFileSync(p("calls"), "utf8").trim().split("\n")
		: [];
export const status = () =>
	NeoRunStatusFile.parse(
		JSON.parse(readFileSync(p("root/status.json"), "utf8")),
	);

export function setup() {
	dir = mkdtempSync(join(tmpdir(), "neo-update-scripts-"));
	for (const name of ["root", "opt/releases", "state/backups", "systemd"])
		mkdirSync(p(name), { recursive: true });
	writeFileSync(p("neo.env"), "NEO_PORT=8080\nNEO_BIND=127.0.0.1\n");
	writeFileSync(p("test-only"), "neo-update-test-only\n");
	fakeBin();
}
export const teardown = () => rmSync(dir, { recursive: true, force: true });

/** A Node a release runs on (rollback.sh refuses a release without one), and the two releases: `current` is at `active`. */
export function releases(active: string = NEW, names: string[] = [OLD, NEW]) {
	mkdirSync(p("opt/node-v1.0.0/bin"), { recursive: true });
	writeFileSync(p("opt/node-v1.0.0/bin/node"), "#!/bin/sh\necho v1.0.0\n");
	chmodSync(p("opt/node-v1.0.0/bin/node"), 0o755);
	for (const v of names) {
		mkdirSync(p(`opt/releases/${v}`));
		chmodSync(p(`opt/releases/${v}`), 0o755);
		symlinkSync("../../node-v1.0.0", p(`opt/releases/${v}/node`));
		// the unlock program: a release without it is one from before preboot encryption
		mkdirSync(p(`opt/releases/${v}/app/dist/preboot`), { recursive: true });
		writeFileSync(p(`opt/releases/${v}/app/dist/preboot/main.js`), "");
	}
	rmSync(p("opt/current"), { force: true });
	symlinkSync(`releases/${active}`, p("opt/current"));
}

/** What the helper's `stage` and `apply` leave for run.sh. */
export function staged(
	installBody: string,
	version = NEW,
	over: {
		record?: Record<string, unknown> | null;
		from?: string | null;
		fromMigrations?: number;
		toMigrations?: number;
	} = {},
) {
	const install = p("root/staged/neo/install");
	mkdirSync(install, { recursive: true });
	writeFileSync(p("root/staged/neo/VERSION"), `${version}\n`);
	writeFileSync(
		join(install, "install.sh"),
		`#!/usr/bin/env bash\n${installBody}\n`,
	);
	for (const path of [
		"root/staged",
		"root/staged/neo",
		"root/staged/neo/install",
	])
		chmodSync(p(path), 0o755);
	chmodSync(join(install, "install.sh"), 0o755);
	chmodSync(p("root/staged/neo/VERSION"), 0o644);
	if (over.record !== null) {
		writeFileSync(
			p("root/staged.json"),
			`${JSON.stringify({
				channel: "release",
				version,
				keyId: KEY_ID,
				manifestSha256: "a".repeat(64),
				sha256: "b".repeat(64),
				highestAfter: version,
				stagedAt: 1_700_000_000_000,
				...over.record,
			})}\n`,
		);
		chmodSync(p("root/staged.json"), 0o644);
	}
	// the three signed files
	mkdirSync(p("root/staged-files"), { mode: 0o700 });
	chmodSync(p("root/staged-files"), 0o700);
	for (const name of [
		`neo-${version}-linux-amd64.tar.gz`,
		`neo-${version}-linux-amd64.manifest.json`,
		`neo-${version}-linux-amd64.manifest.json.minisig2`,
	])
		writeFileSync(p(`root/staged-files/${name}`), `data of ${name}`, {
			mode: 0o644,
		});
	// what `apply` wrote
	writeFileSync(
		p("root/status.json"),
		`${JSON.stringify({
			runId: RUN,
			kind: "update",
			state: "starting",
			exitCode: null,
			version,
			message: null,
			at: 1_700_000_000_000,
			...(over.from === null ? {} : { from: over.from ?? OLD }),
			fromMigrations: over.fromMigrations ?? 28,
			toMigrations: over.toMigrations ?? 30,
			channel: "release",
			keyId: KEY_ID,
		})}\n`,
	);
	chmodSync(p("root/status.json"), 0o644);
}
