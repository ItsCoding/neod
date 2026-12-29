import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash";

// install/docker/neo-docker-store.sh: what puts Docker's store on a data disk in place before containerd starts. mount, umount and lsblk are
// stand-ins that keep a mount table of the test; `mv --exchange` is one too (an older coreutils has none).

const SCRIPT = join(
	import.meta.dirname,
	"../../install/docker/neo-docker-store.sh",
);
const UUID = "0f0e0d0c-1111-2222-3333-444455556666";
const DEVICE = `/dev/disk/by-uuid/${UUID}`;
const INSIDE = "/neod/docker/containerd";

let root = "";
const at = (path: string) => join(root, path);
const table = () => at("mounts");
const calls = () =>
	existsSync(at("calls")) ? readFileSync(at("calls"), "utf8") : "";

const stub = (name: string, body: string) => {
	mkdirSync(at("bin"), { recursive: true });
	writeFileSync(at(`bin/${name}`), `#!/bin/bash\n${body}\n`);
	chmodSync(at(`bin/${name}`), 0o755);
};
const store = (path: string, name = "meta.db", mode = 0o711) => {
	mkdirSync(at(path), { recursive: true });
	chmodSync(at(path), mode);
	writeFileSync(at(`${path}/${name}`), name);
};
/** A line of the mount table: device number, the folder of that file system that is shown, where. */
const mounted = (device: string, folder: string, where: string) => {
	const before = existsSync(table()) ? readFileSync(table(), "utf8") : "";
	writeFileSync(
		table(),
		`${before}1 1 ${device} ${folder} ${at(where)} rw - ext4 /dev/x rw\n`,
	);
	if (!device.startsWith("0:"))
		mkdirSync(at(`sys/dev/block/${device}`), { recursive: true });
};
const onTop = (where: string): string | undefined =>
	readFileSync(table(), "utf8")
		.split("\n")
		.map((l) => l.split(" "))
		.filter((f) => f[4] === at(where))
		.map((f) => `${f[2]} ${f[3]}`)
		.at(-1);

const run = (...args: string[]) =>
	spawnSync(TEST_BASH, [SCRIPT, ...args], {
		encoding: "utf8",
		env: {
			PATH: `${at("bin")}:${process.env.PATH}`,
			NEO_DOCKER_STORE_ROOT: root,
			NEO_DOCKER_STORE_MOUNTS: table(),
			NEO_DOCKER_STORE_WAIT: "0",
			T: root,
		},
	});
const up = (slot = "disk1", device = DEVICE) => run("up", slot, device);

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-docker-store-"));
	writeFileSync(table(), "");
	// what a bind of a folder shows: the folder below the mount it lies in
	stub(
		"mount",
		`echo "mount $*" >>"$T/calls"
[ ! -e "$T/mount-fails" ] || exit 32
if [ "$1" = --bind ]; then
	line="$(awk -v s="$3" 'index(s, $5 "/") == 1 && length($5) >= n { n = length($5); d = $3; f = $4; p = $5 } END { r = substr(s, n + 1); if (f != "/") r = f r; print d, r }' "$T/mounts")"
	[ -n "\${line% *}" ] || line="8:1 \${3#"$T"}"
	echo "1 1 $line $4 rw - ext4 /dev/x rw" >>"$T/mounts"
fi`,
	);
	stub(
		"umount",
		`echo "umount $*" >>"$T/calls"
if [ -e "$T/busy" ] && [ "$1" != -l ]; then exit 32; fi
n="$(awk -v p="\${!#}" '$5 == p { n = NR } END { print n }' "$T/mounts")"
[ -n "$n" ] || exit 32
sed -i.bak "\${n}d" "$T/mounts"`,
	);
	stub(
		"lsblk",
		`[ ! -e "$T/gone" ] || exit 32
case "\${!#}" in ${DEVICE}) echo 8:17 ;; /dev/mapper/neo-disk1) echo 254:1 ;; *) exit 32 ;; esac`,
	);
	stub(
		"mv",
		`if [ "$1" != --exchange ]; then exec /bin/mv "$@"; fi
echo "mv $*" >>"$T/calls"
[ ! -e "$T/exchange-fails" ] || exit 1
/bin/mv "$5" "$5.x" && /bin/mv "$6" "$5" && /bin/mv "$5.x" "$6"`,
	);
	stub("sync", "exit 0");
	stub("sleep", "exit 0");
	store(`srv/disks/disk1${INSIDE}`, "on-disk");
	mounted("8:17", "/", "srv/disks/disk1");
	store("var/lib/containerd", "from-before");
	mkdirSync(at("etc/systemd/system"), { recursive: true });
	writeFileSync(
		at("etc/systemd/system/neo-docker-store.service"),
		`# written by neo-helper\n[Service]\nExecStart=/usr/local/lib/neo/docker/neo-docker-store.sh up disk1 ${DEVICE}\n`,
	);
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const stateLock = () => {
	mkdirSync(at("etc/neo"), { recursive: true });
	writeFileSync(at("etc/neo/state-lock.conf"), "");
	rmSync(at("var/lib/containerd/from-before"));
	store("srv/neo-state/binds/var/lib/containerd", "from-before");
};
const unlocked = () => {
	mounted("254:9", "/", "srv/neo-state");
	mounted("254:9", "/binds/var/lib/containerd", "var/lib/containerd");
};

describe("before containerd starts", () => {
	test("the disk's store is put at the usual path, without the disk's nosuid and nodev", () => {
		const r = up();
		expect(r.status, r.stderr).toBe(0);
		expect(onTop("var/lib/containerd")).toBe(`8:17 ${INSIDE}`);
		expect(calls()).toContain("mount -o remount,bind,rw,noatime,suid,dev --");
		expect(run("check").status).toBe(0);
	});

	test("the store of the system disk is set aside under its own name, whole and closed as it was", () => {
		up();
		expect(readdirSync(at("var/lib")).sort()).toEqual([
			"containerd",
			"containerd.neo-old",
		]);
		expect(readdirSync(at("var/lib/containerd"))).toEqual([]);
		expect(readdirSync(at("var/lib/containerd.neo-old"))).toEqual([
			"from-before",
		]);
		for (const name of ["containerd", "containerd.neo-old"])
			expect(statSync(at(`var/lib/${name}`)).mode & 0o777).toBe(0o711);
	});

	test("a cut before or after the exchange of the names is finished by the next start", () => {
		writeFileSync(at("exchange-fails"), "");
		expect(up().status).not.toBe(0);
		expect(readdirSync(at("var/lib/containerd"))).toEqual(["from-before"]);
		expect(onTop("var/lib/containerd")).toBeUndefined();
		rmSync(at("exchange-fails"));
		writeFileSync(at("mount-fails"), "");
		expect(up().status).not.toBe(0);
		rmSync(at("mount-fails"));
		expect(up().status).toBe(0);
		expect(readdirSync(at("var/lib/containerd.neo-old"))).toEqual([
			"from-before",
		]);
	});

	test("started again it changes nothing", () => {
		up();
		const before = calls();
		expect(up().status).toBe(0);
		expect(calls()).toBe(before);
	});

	test("an encrypted disk is known by the name of its volume", () => {
		writeFileSync(table(), "");
		mounted("254:1", "/", "srv/disks/disk1");
		expect(up("disk1", "/dev/mapper/neo-disk1").status).toBe(0);
		expect(onTop("var/lib/containerd")).toBe(`254:1 ${INSIDE}`);
	});
});

describe("Docker does not start", () => {
	const refused = (what: RegExp) => {
		const r = up();
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(what);
		expect(onTop("var/lib/containerd")).toBeUndefined();
		// and the old store is where it was
		expect(readdirSync(at("var/lib/containerd"))).toEqual(["from-before"]);
	};
	test("when the disk is not mounted, with the reason and the way back", () => {
		writeFileSync(table(), "");
		refused(/not connected.*sudo neo disks docker system/);
	});
	test("when the disk is not there at all", () => {
		writeFileSync(at("gone"), "");
		refused(/not connected/);
	});
	test("when another file system is mounted at its place", () => {
		writeFileSync(table(), "");
		mounted("8:33", "/", "srv/disks/disk1");
		refused(/not connected/);
	});
	test("when the store on the disk is empty", () => {
		rmSync(at(`srv/disks/disk1${INSIDE}/on-disk`));
		refused(/is empty/);
	});
	test.each(["neod", "neod/docker", "neod/docker/containerd"])(
		"when %s on the disk is a link",
		(name) => {
			rmSync(at(`srv/disks/disk1/${name}`), { recursive: true });
			store("elsewhere/docker/containerd");
			symlinkSync(at("elsewhere"), at(`srv/disks/disk1/${name}`));
			refused(/is not a folder of root/);
		},
	);
	test("when something else is mounted at the usual path", () => {
		mounted("8:49", "/", "var/lib/containerd");
		const r = up();
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/something else is mounted/);
	});
	test.each([
		["disk9", DEVICE],
		["../etc", DEVICE],
		["disk1", "/dev/sda1"],
		["disk1", `${DEVICE}/../x`],
	])("for a place or device that is none: %s %s", (slot, device) => {
		expect(up(slot, device).status).toBe(1);
		expect(calls()).toBe("");
	});
	test("containerd's own check fails while the bind is not there, whatever the unit says", () => {
		const r = run("check");
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/does not show the disk/);
		up();
		mounted("8:49", "/", "var/lib/containerd");
		expect(run("check").status).toBe(1);
		rmSync(at("etc/systemd/system/neo-docker-store.service"));
		expect(run("check").status).toBe(1);
	});
});

describe("a disk that was pulled out", () => {
	test("its dead bind is taken off, and the disk that came back is put there", () => {
		up();
		// it came back under another number
		rmSync(at("sys/dev/block/8:17"), { recursive: true });
		writeFileSync(
			table(),
			readFileSync(table(), "utf8").replace(
				`8:17 / ${at("srv/disks/disk1")}`,
				`8:33 / ${at("srv/disks/disk1")}`,
			),
		);
		stub("lsblk", "echo 8:33");
		const r = up();
		expect(r.status, r.stderr).toBe(0);
		expect(onTop("var/lib/containerd")).toBe(`8:33 ${INSIDE}`);
	});
});

describe("stopped", () => {
	test("the bind goes, and nothing below it", () => {
		stateLock();
		unlocked();
		up();
		expect(run("down").status).toBe(0);
		expect(onTop("var/lib/containerd")).toBe("254:9 /binds/var/lib/containerd");
		expect(run("down").status).toBe(0);
		expect(onTop("var/lib/containerd")).toBe("254:9 /binds/var/lib/containerd");
	});
	test("a store in use is said to be in use, never let go behind the back", () => {
		up();
		writeFileSync(at("busy"), "");
		const r = run("down");
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/still in use/);
		expect(calls()).not.toContain("umount -l");
	});
});

describe("with the state lock", () => {
	test("while the system is locked nothing is bound and nothing is written on the readable root", () => {
		stateLock();
		const r = up();
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/still locked/);
		expect(readdirSync(at("var/lib"))).toEqual(["containerd"]);
	});
	test("the bind goes on top of the volume's, and the old store stays on the volume", () => {
		stateLock();
		unlocked();
		const r = up();
		expect(r.status, r.stderr).toBe(0);
		expect(onTop("var/lib/containerd")).toBe(`8:17 ${INSIDE}`);
		expect(readdirSync(at("var/lib"))).toEqual(["containerd"]);
		const volume = "srv/neo-state/binds/var/lib";
		expect(readdirSync(at(`${volume}/containerd.neo-old`))).toEqual([
			"from-before",
		]);
		// binds.sh refuses to unlock a volume that lost the folder: it is there at every moment
		expect(readdirSync(at(`${volume}/containerd`))).toEqual([]);
	});
});

describe("an empty store", () => {
	test("what lies on the system disk is set aside, and again nothing changes", () => {
		expect(run("aside").status).toBe(0);
		expect(readdirSync(at("var/lib/containerd"))).toEqual([]);
		expect(readdirSync(at("var/lib/containerd.neo-old"))).toEqual([
			"from-before",
		]);
		expect(run("aside").status).toBe(0);
		expect(readdirSync(at("var/lib")).sort()).toEqual([
			"containerd",
			"containerd.neo-old",
		]);
	});
});

describe("two whole stores on the system disk", () => {
	const names = () =>
		Object.fromEntries(
			readdirSync(at("var/lib")).map((n) => [
				n.replace("containerd", "") || "in use",
				readdirSync(at(`var/lib/${n}`)).join(),
			]),
		);
	beforeEach(() => store("var/lib/containerd.neo-old", "older"));

	test("the later one is the one in use: going back keeps both and says which is which", () => {
		const r = run("back", "old");
		expect(r.status, r.stderr).toBe(0);
		expect(names()).toEqual({ "in use": "from-before", ".neo-old": "older" });
		expect(r.stdout).toMatch(
			/lib\/containerd is the one in use.*older copy.*containerd\.neo-old.*kept/,
		);
	});
	test.each(["aside", "up"])(
		"%s keeps the older copy under a third name and goes on",
		(verb) => {
			const r = verb === "up" ? up() : run("aside");
			expect(r.status, r.stderr).toBe(0);
			expect(names()).toEqual({
				"in use": "",
				".neo-old": "from-before",
				".neo-older": "older",
			});
			expect(r.stdout).toMatch(/older copy.*is now.*containerd\.neo-older/);
		},
	);
	test.each([
		// right after the first name was given: `sync` is what comes next
		["between the two names", () => stub("sync", "exit 1"), undefined],
		["at the exchange", () => writeFileSync(at("exchange-fails"), ""), ""],
	])("a cut %s is finished by the next run", (_, cut, old) => {
		cut();
		expect(run("aside").status).toBe(1);
		expect(names()).toEqual({
			"in use": "from-before",
			".neo-older": "older",
			...(old === undefined ? {} : { ".neo-old": old }),
		});
		stub("sync", "exit 0");
		rmSync(at("exchange-fails"), { force: true });
		expect(run("aside").status).toBe(0);
		expect(names()).toEqual({
			"in use": "",
			".neo-old": "from-before",
			".neo-older": "older",
		});
	});
	test("a third one is never mixed in: the data disk is used, and an empty store is refused with the names", () => {
		store("var/lib/containerd.neo-older", "oldest");
		const r = run("aside");
		expect(r.status).toBe(1);
		expect(r.stderr).toMatch(/containerd\.neo-old.*containerd\.neo-older/);
		expect(up().status).toBe(0);
		expect(names()).toEqual({
			"in use": "from-before",
			".neo-old": "older",
			".neo-older": "oldest",
		});
	});
});

describe("back to the system disk", () => {
	test("a finished copy is put into use, and the empty folder goes", () => {
		rmSync(at("var/lib/containerd/from-before"));
		store("var/lib/containerd.neo-new", "copied", 0o700);
		const r = run("back", "new");
		expect(r.status, r.stderr).toBe(0);
		expect(readdirSync(at("var/lib"))).toEqual(["containerd"]);
		expect(readdirSync(at("var/lib/containerd"))).toEqual(["copied"]);
		expect(statSync(at("var/lib/containerd")).mode & 0o777).toBe(0o700);
		// said again after a cut
		expect(run("back", "new").status).toBe(0);
	});
	test("the old copy the same, on the encrypted volume, whose bind then shows it", () => {
		stateLock();
		unlocked();
		up();
		run("down");
		const r = run("back", "old");
		expect(r.status, r.stderr).toBe(0);
		expect(readdirSync(at("srv/neo-state/binds/var/lib/containerd"))).toEqual([
			"from-before",
		]);
		expect(onTop("var/lib/containerd")).toBe("254:9 /binds/var/lib/containerd");
	});
	test("a cut after the exchange: only the empty folder is taken away", () => {
		mkdirSync(at("var/lib/containerd.neo-new"));
		expect(run("back", "new").status).toBe(0);
		expect(readdirSync(at("var/lib"))).toEqual(["containerd"]);
		expect(readdirSync(at("var/lib/containerd"))).toEqual(["from-before"]);
	});
	test("nothing is overwritten, a link is not followed, and an empty store is no store to go back to", () => {
		store("var/lib/containerd.neo-new", "newer");
		expect(run("back", "new").status).toBe(1);
		expect(readdirSync(at("var/lib/containerd"))).toEqual(["from-before"]);
		rmSync(at("var/lib/containerd.neo-new"), { recursive: true });
		symlinkSync(at("srv"), at("var/lib/containerd.neo-old"));
		expect(run("back", "old").status).toBe(1);
		rmSync(at("var/lib/containerd.neo-old"));
		rmSync(at("var/lib/containerd/from-before"));
		expect(run("back", "old").status).toBe(1);
	});
	test("not while the data disk is still shown", () => {
		up();
		expect(run("back", "old").status).toBe(1);
	});
});
