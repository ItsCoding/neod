import { spawnSync } from "node:child_process";
import {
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
import { afterEach, describe, expect, test } from "vitest";
import { Initramfs, InplaceHost } from "./preboot-inplace-fixture.js";

// The step record on the ESP (install/preboot/inplace-journal.sh): every write of it is `.new`, sync, rename, sync, and `ij_recover` (the unlock
// environment calls it first) takes a complete `.new` when the record itself is missing or damaged. These tests cut each write: in the middle of the
// `.new` (a prefix of the line is on disk), after `.new` and before the rename, and right after the rename. A broken `ij_recover` or a rename that is
// not atomic turns them red (the mutation check is in .superpowers/sdd/preboot/M6-report.md). The power cuts are simulated by ending the script at that
// point, not by cutting real power: the FAT behaviour is measured in M7.

const REPO = process.cwd();
const JOURNAL = join(REPO, "install/preboot/inplace-journal.sh");
const BOOT_SH = join(REPO, "install/preboot/inplace-boot.sh");
const SHELL =
	existsSync("/usr/bin/dash") || existsSync("/bin/dash") ? "dash" : "sh";

const dirs: string[] = [];
let h: InplaceHost | undefined;
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
	h?.cleanup();
	h = undefined;
});

function tmp(): string {
	const d = mkdtempSync(join(tmpdir(), "neo-ij-"));
	dirs.push(d);
	return d;
}

/** Runs a shell script that has the journal helpers loaded (`$F` is the record, `$JOURNAL` the helpers). */
function sh(dir: string, script: string) {
	const r = spawnSync(SHELL, ["-c", `. "$JOURNAL"\n${script}`, "sh"], {
		env: { PATH: "/usr/bin:/bin", JOURNAL, F: join(dir, "inplace.json") },
		encoding: "utf8",
	});
	return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}

/** The step of the record after the next boot's `ij_recover`; "" when there is none. */
function stepAfterRecover(dir: string): string {
	const r = sh(dir, 'ij_recover "$F"; ij_get "$F" step || true');
	expect(r.err).toBe("");
	return r.out;
}

type Point = "torn" | "before-mv" | "after-mv";
const POINTS: Point[] = ["torn", "before-mv", "after-mv"];

/** Shell code that makes the next replace of the record end at `point` (what the disk shows after the cut). */
function cutAt(point: Point): string {
	return `
mv() {
	case "$2" in
	*inplace.json.new)
		case "${point}" in
		torn)
			_s=$(wc -c <"$2")
			head -c $((_s / 2)) "$2" >"$2.half"
			command mv "$2.half" "$2"
			exit 137
			;;
		before-mv) exit 137 ;;
		after-mv) command mv "$@"; exit 137 ;;
		esac
		;;
	esac
	command mv "$@"
}
`;
}

describe("a cut at each write of the step record", () => {
	const OLD = 'ij_write "$F" version 1 step split-requested partUuid x at 1';
	const writes: [string, string][] = [
		["ij_set", 'ij_set "$F" step split-resizing newBlocks 42'],
		[
			"ij_write",
			'ij_write "$F" version 1 step split-resizing partUuid x at 1 newBlocks 42',
		],
	];

	for (const [name, op] of writes) {
		for (const point of POINTS) {
			test(`${name} over an existing record, cut: ${point}`, () => {
				const dir = tmp();
				expect(sh(dir, OLD).status).toBe(0);
				const cut = sh(dir, `${cutAt(point)}\n${op}`);
				expect(cut.status).toBe(137);
				// the old record or the whole new one, never anything else, and never an empty step
				const step = stepAfterRecover(dir);
				expect(step).toBe(
					point === "after-mv" ? "split-resizing" : "split-requested",
				);
				// the record reads whole: every key of it is still there
				const keys = sh(dir, 'ij_get "$F" partUuid; ij_get "$F" version');
				expect(keys.out.replace(/\n/g, "")).toBe("x1");
				// the next write goes through whatever `.new` the cut left behind
				expect(sh(dir, 'ij_set "$F" step split-done').status).toBe(0);
				expect(sh(dir, 'ij_get "$F" step').out).toBe("split-done");
			});
		}
	}

	for (const point of POINTS) {
		test(`ij_write with no record yet, cut: ${point}`, () => {
			const dir = tmp();
			const cut = sh(
				dir,
				`${cutAt(point)}\nij_write "$F" version 1 step split-requested partUuid x at 1`,
			);
			expect(cut.status).toBe(137);
			// a complete `.new` is the record (on FAT the rename may have been lost); a torn one is never taken, and then there is no record: the
			// hook stays dormant, nothing is run
			expect(stepAfterRecover(dir)).toBe(
				point === "torn" ? "" : "split-requested",
			);
			if (point === "torn") {
				expect(existsSync(join(dir, "inplace.json"))).toBe(false);
			}
		});
	}
});

describe("ij_recover", () => {
	const LINE =
		'{"version":1,"step":"encrypt-requested","partUuid":"abc","at":1766300000000}';

	test("a complete .new and no record (the FAT rename lost the record): it becomes the record", () => {
		const dir = tmp();
		writeFileSync(join(dir, "inplace.json.new"), `${LINE}\n`);
		expect(stepAfterRecover(dir)).toBe("encrypt-requested");
		expect(existsSync(join(dir, "inplace.json.new"))).toBe(false);
		expect(readFileSync(join(dir, "inplace.json"), "utf8")).toBe(`${LINE}\n`);
	});

	test("a complete .new without its newline is complete too", () => {
		const dir = tmp();
		writeFileSync(join(dir, "inplace.json.new"), LINE);
		expect(stepAfterRecover(dir)).toBe("encrypt-requested");
	});

	test("a .new that stops anywhere before its end is never taken (every prefix of the line)", () => {
		for (let n = 0; n < LINE.length; n++) {
			const dir = tmp();
			writeFileSync(join(dir, "inplace.json.new"), LINE.slice(0, n));
			expect(stepAfterRecover(dir), `prefix of ${n} bytes`).toBe("");
			expect(existsSync(join(dir, "inplace.json")), `prefix of ${n}`).toBe(
				false,
			);
		}
	});

	test("a torn .new next to an intact record changes nothing", () => {
		const dir = tmp();
		const old = '{"version":1,"step":"split-requested","at":1}\n';
		writeFileSync(join(dir, "inplace.json"), old);
		writeFileSync(join(dir, "inplace.json.new"), LINE.slice(0, 40));
		expect(stepAfterRecover(dir)).toBe("split-requested");
		expect(readFileSync(join(dir, "inplace.json"), "utf8")).toBe(old);
	});

	test("an intact record is never replaced by a complete .new (it does not roll forward)", () => {
		const dir = tmp();
		writeFileSync(
			join(dir, "inplace.json"),
			'{"version":1,"step":"split-requested","at":1}\n',
		);
		writeFileSync(join(dir, "inplace.json.new"), `${LINE}\n`);
		expect(stepAfterRecover(dir)).toBe("split-requested");
	});

	test("a damaged record (empty, or cut) is replaced by a complete .new, and kept when there is none", () => {
		for (const damaged of ["", '{"version":1,"step":"split-res']) {
			const withNew = tmp();
			writeFileSync(join(withNew, "inplace.json"), damaged);
			writeFileSync(join(withNew, "inplace.json.new"), `${LINE}\n`);
			expect(stepAfterRecover(withNew), JSON.stringify(damaged)).toBe(
				"encrypt-requested",
			);
			const alone = tmp();
			writeFileSync(join(alone, "inplace.json"), damaged);
			stepAfterRecover(alone);
			expect(readFileSync(join(alone, "inplace.json"), "utf8")).toBe(damaged);
		}
	});

	test("two lines are not a record", () => {
		const dir = tmp();
		writeFileSync(join(dir, "inplace.json.new"), `${LINE}\n${LINE}\n`);
		expect(stepAfterRecover(dir)).toBe("");
	});

	test("nothing there: nothing happens", () => {
		const dir = tmp();
		expect(stepAfterRecover(dir)).toBe("");
		expect(existsSync(join(dir, "inplace.json"))).toBe(false);
	});
});

// ------------------------------------------------------------------------------------------------------------------ the unlock environment

describe("a cut at each journal write of the unlock environment, then the next boot", () => {
	const WRAP = `
. "$WRAP/inplace-boot.sh"
JN=0
mv() {
	case "\${2:-}" in
	*inplace.json.new)
		JN=$((JN + 1))
		if [ "$JN" = "\${CUT_N:-0}" ]; then
			case "$CUT_POINT" in
			torn)
				_s=$(wc -c <"$2")
				head -c $((_s / 2)) "$2" >"$2.half"
				command mv "$2.half" "$2"
				exit 137
				;;
			before-mv) exit 137 ;;
			after-mv) command mv "$@"; exit 137 ;;
			esac
		fi
		;;
	esac
	command mv "$@"
}
case "$WHAT" in
run) ib_run ;;
encrypt-run) ib_encrypt_run ;;
esac
echo "$JN" >"$STUB_STATE/jwrites"
`;
	let u: Initramfs;

	/** the unlock script with a cut at the n-th write of the record (n = 0: no cut) */
	function wrapped(
		what: "run" | "encrypt-run",
		cutN: number,
		point: Point,
		input = "",
	) {
		const wrap = join(h?.dir as string, "wrap");
		mkdirSync(wrap, { recursive: true });
		for (const [name, from] of [
			["inplace-journal.sh", JOURNAL],
			["inplace-boot.sh", BOOT_SH],
		] as const) {
			if (!existsSync(join(wrap, name))) symlinkSync(from, join(wrap, name));
		}
		const script = join(wrap, "wrapper.sh");
		writeFileSync(script, WRAP);
		return (h as InplaceHost).sh(script, [], {
			input,
			env: {
				WRAP: wrap,
				WHAT: what,
				CUT_N: String(cutN),
				CUT_POINT: point,
			},
		});
	}
	const writesOf = () =>
		Number(readFileSync(join((h as InplaceHost).state, "jwrites"), "utf8"));

	test("the split: every write of the record, every cut point", () => {
		h = new InplaceHost();
		u = new Initramfs(h, { step: "split-requested" });
		expect(wrapped("run", 0, "torn").status).toBe(0);
		const total = writesOf();
		expect(total).toBeGreaterThanOrEqual(3);
		expect(u.journal().step).toBe("split-done");
		h.cleanup();
		for (let n = 1; n <= total; n++) {
			for (const point of POINTS) {
				h = new InplaceHost();
				u = new Initramfs(h, { step: "split-requested" });
				const first = wrapped("run", n, point);
				expect(first.status, `write ${n} ${point}: ${first.stderr}`).toBe(137);
				const second = u.boot();
				expect(second.status, `write ${n} ${point}: ${second.stderr}`).toBe(0);
				expect(u.journal().step, `write ${n} ${point}`).toBe("split-done");
				expect(u.tableLines(), `write ${n} ${point}`).toHaveLength(3);
				expect(
					u.rootmnt("etc/fstab").match(/ \/boot ext4/g),
					`write ${n} ${point}`,
				).toHaveLength(1);
				h.cleanup();
			}
		}
	}, 300_000);

	test("the encryption: every write of the record, every cut point", () => {
		const PW = "journal cut password 91";
		const setup = () => {
			h = new InplaceHost({ bootSeparate: true });
			u = new Initramfs(h, {
				step: "encrypt-requested",
				extra: { shrink32: false },
			});
			u.setBlocks(((100 * 1024 - 32) * 1024 * 1024) / 4096);
		};
		setup();
		expect(wrapped("encrypt-run", 0, "torn", `${PW}\n`).status).toBe(0);
		const total = writesOf();
		expect(total).toBeGreaterThanOrEqual(2);
		expect(u.journal().step).toBe("encrypt-running");
		h?.cleanup();
		for (let n = 1; n <= total; n++) {
			for (const point of POINTS) {
				setup();
				const first = wrapped("encrypt-run", n, point, `${PW}\n`);
				expect(first.status, `write ${n} ${point}: ${first.stderr}`).toBe(137);
				// the next boot: a plain partition waits for its password again, a LUKS one is the normal unlock and the record moves on
				expect(u.boot().status, `write ${n} ${point}`).toBe(0);
				if (existsSync(join(u.runDir, "mode"))) {
					const again = u.boot("encrypt-run", { input: `${PW}\n` });
					expect(again.status, `write ${n} ${point}: ${again.stderr}`).toBe(0);
				}
				expect(u.journal().step, `write ${n} ${point}`).toBe("encrypt-running");
				h?.cleanup();
			}
		}
	}, 300_000);

	test("a lost record is not an error: the hook stays dormant, nothing is run", () => {
		h = new InplaceHost();
		u = new Initramfs(h, { step: "split-requested" });
		rmSync(u.journalFile);
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(h.callsOf("sfdisk")).toEqual([]);
	});

	test("a record that only exists as a complete .new is taken at the boot and the step runs (the FAT rename case)", () => {
		h = new InplaceHost();
		u = new Initramfs(h, { step: "split-requested" });
		const text = readFileSync(u.journalFile, "utf8");
		rmSync(u.journalFile);
		writeFileSync(`${u.journalFile}.new`, text);
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(u.journal().step).toBe("split-done");
		expect(existsSync(`${u.journalFile}.new`)).toBe(false);
	});

	test("a torn .new and no record: nothing is run and nothing is taken", () => {
		h = new InplaceHost();
		u = new Initramfs(h, { step: "split-requested" });
		const text = readFileSync(u.journalFile, "utf8");
		rmSync(u.journalFile);
		writeFileSync(`${u.journalFile}.new`, text.slice(0, text.length / 2));
		const r = u.boot();
		expect(r.status, r.stderr).toBe(0);
		expect(h.callsOf("resize2fs")).toEqual([]);
		expect(existsSync(u.journalFile)).toBe(false);
	});
});
