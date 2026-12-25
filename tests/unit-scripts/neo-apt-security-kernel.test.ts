import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

// install/apt/neo-apt-security-kernel.sh runs as root and is the one place where a new package is installed: the kernel a
// Debian meta package asks for, from Debian-Security. The tests run it with fake apt-get, apt-cache, dpkg, dpkg-query and df
// that print what the real ones print (apt's formats), and a pretend root with /etc/os-release, /boot and dkms.

const SCRIPT =
	process.env.NEO_SCRIPT_UNDER_TEST ??
	fileURLToPath(
		new URL("../../install/apt/neo-apt-security-kernel.sh", import.meta.url),
	);
const LIST_SCRIPT = fileURLToPath(
	new URL("../../install/apt/neo-apt-upgrade-list.sh", import.meta.url),
);

const SECURITY =
	"http://security.debian.org/debian-security trixie-security/main";
const MAIN = "http://deb.debian.org/debian trixie/main";
const BACKPORTS = "http://deb.debian.org/debian trixie-backports/main";
const UPDATES = "http://deb.debian.org/debian trixie-updates/main";
const THIRD = "https://packages.example.com/apt trixie-security/main";
const OLD_SECURITY =
	"http://security.debian.org/debian-security bookworm-security/main";

const OLD = "6.12.38-1";
const NEW = "6.12.48-1";
const OLD_IMAGE = "linux-image-6.12.38+deb13-amd64";
const IMAGE = "linux-image-6.12.48+deb13-amd64";
const META = "linux-image-amd64";
const CLOUD = "linux-image-cloud-amd64";
const CLOUD_IMAGE = "linux-image-6.12.48+deb13-cloud-amd64";

/** A Debian source under the security codename that is not labelled as the security archive. */
const UNLABELLED = "http://mirror.example.com/debian trixie-security-copy/main";

const release = (source: string): string => {
	const [o, l, n, a] =
		source === UNLABELLED
			? ["Debian", "Debian", "trixie-security", "stable-security"]
			: source === SECURITY
				? ["Debian", "Debian-Security", "trixie-security", "stable-security"]
				: source === OLD_SECURITY
					? [
							"Debian",
							"Debian-Security",
							"bookworm-security",
							"oldstable-security",
						]
					: source === MAIN
						? ["Debian", "Debian", "trixie", "stable"]
						: source === UPDATES
							? ["Debian", "Debian", "trixie-updates", "stable-updates"]
							: source === BACKPORTS
								? ["Debian", "Debian Backports", "trixie-backports", "stable"]
								: // a repository that calls itself what it likes, except the origin
									["Example", "Debian-Security", "trixie-security", "stable"];
	return ` 500 ${source} amd64 Packages\n     release v=13,o=${o},a=${a},n=${n},l=${l},c=main,b=amd64\n     origin x\n`;
};

const GLOBAL_POLICY = `Package files:
 100 /var/lib/dpkg/status
     release a=now
${[SECURITY, MAIN, UPDATES, BACKPORTS, THIRD, OLD_SECURITY, UNLABELLED].map(release).join("")}Pinned packages:
`;

interface Version {
	version: string;
	sources: string[];
	installed?: boolean;
}

/** `apt-cache policy <name>` as apt prints it. */
const policyOf = (
	name: string,
	installed: string,
	candidate: string,
	versions: Version[],
): string =>
	[
		`${name}:`,
		`  Installed: ${installed}`,
		`  Candidate: ${candidate}`,
		"  Version table:",
		...versions.flatMap((v) => [
			`${v.installed ? " *** " : "     "}${v.version} 500`,
			...v.sources.map((s) => `        500 ${s} amd64 Packages`),
			...(v.installed ? ["        100 /var/lib/dpkg/status"] : []),
		]),
		"",
	].join("\n");

/** One stanza of `apt-cache show`. */
const stanza = (
	name: string,
	version: string,
	o: { depends?: string; source?: string; arch?: string; size?: number } = {},
): string =>
	[
		`Package: ${name}`,
		...(o.source ? [`Source: ${o.source}`] : []),
		`Version: ${version}`,
		`Installed-Size: ${o.size ?? 400_000}`,
		`Architecture: ${o.arch ?? "amd64"}`,
		...(o.depends ? [`Depends: ${o.depends}`] : []),
		"Description-md5: 0",
		"",
		"",
	].join("\n");

// The two stanzas as trixie-security lists them (binary-amd64/Packages, read 2026-12-24).
const ARCHIVE_META = `Package: linux-image-amd64
Source: linux-signed-amd64 (6.12.122+1)
Version: 6.12.122-1
Installed-Size: 13
Maintainer: Debian Kernel Team <debian-kernel@lists.debian.org>
Architecture: amd64
Provides: linux-image-generic, linux-latest-modules-6.12.122+deb13-amd64, virtualbox-guest-modules, wireguard-modules (= 1.0.0)
Depends: linux-image-6.12.122+deb13-amd64 (= 6.12.122-1)
Description: Linux for 64-bit PCs (meta-package)
Homepage: https://www.kernel.org/
Description-md5: 6a25122b463a5515998ee600e16b3daf
Section: kernel
Priority: optional
Filename: pool/updates/main/l/linux-signed-amd64/linux-image-amd64_6.12.122-1_amd64.deb
Size: 1480
SHA256: 87eedfce3918905cb91b602962944b6479a700a0771f2aa02ee703061e7ee95e

`;
const ARCHIVE_IMAGE = `Package: linux-image-6.12.122+deb13-amd64
Source: linux-signed-amd64 (6.12.122+1)
Version: 6.12.122-1
Installed-Size: 109194
Maintainer: Debian Kernel Team <debian-kernel@lists.debian.org>
Architecture: amd64
Replaces: linux-image-6.12.122+deb13-amd64-unsigned
Depends: kmod, initramfs-tools (>= 0.120+deb8u2) | linux-initramfs-tool
Suggests: firmware-linux-free, linux-doc-6.12, debian-kernel-handbook, grub-pc | grub-efi-amd64 | extlinux
Conflicts: linux-image-6.12.122+deb13-amd64-unsigned
Breaks: fwupdate (<< 12-7), initramfs-tools (<< 0.120+deb8u2), wireless-regdb (<< 2019.06.03-1~)
Description: Linux 6.12 for 64-bit PCs (signed)
Homepage: https://www.kernel.org/
Built-Using: linux (= 6.12.122-1)
Description-md5: 224c8e7ad16235c8d318cebf70217775
Pre-Depends: linux-base (>= 4.12~)
Recommends: apparmor
Section: kernel
Priority: optional
Filename: pool/updates/main/l/linux-signed-amd64/linux-image-6.12.122+deb13-amd64_6.12.122-1_amd64.deb
Size: 108794644
SHA256: 0a8bcdd2e6177a15a3226a1e0e51b9b2d1d7b8f7a4c803fbcf934534f94350f1

`;

const inst = (name: string, version: string, from?: string): string =>
	`Inst ${name} ${from ? `[${from}] ` : ""}(${version} Debian-Security:13/stable-security [amd64])\n`;
const simulation = (...lines: string[]): string =>
	`Reading package lists...\nBuilding dependency tree...\n${lines.join("")}`;

let dir: string;
let root: string;
const put = (name: string, text: string) =>
	writeFileSync(join(dir, name), text);
const fake = (name: string, body: string) => {
	put(name, `#!/bin/bash\n${body}\n`);
	chmodSync(join(dir, name), 0o755);
};

/** The meta package `meta` installed at OLD, apt offering NEW from `sources`, which asks for `image`. */
function kernel(
	meta = META,
	image = IMAGE,
	o: {
		sources?: string[];
		imageSources?: string[];
		depends?: string;
		imageDepends?: string;
		sim?: string;
	} = {},
) {
	const sources = o.sources ?? [SECURITY];
	put(
		`policy-${meta}`,
		policyOf(meta, OLD, NEW, [
			{ version: NEW, sources },
			{ version: OLD, sources: [MAIN], installed: true },
		]),
	);
	put(
		`show-${meta}=${NEW}`,
		stanza(meta, NEW, {
			source: "linux-signed-amd64 (6.12.48+1)",
			depends: o.depends ?? `${image} (= ${NEW})`,
			size: 9,
		}),
	);
	put(
		`policy-${image}`,
		policyOf(image, "(none)", NEW, [
			{ version: NEW, sources: o.imageSources ?? sources },
		]),
	);
	put(
		`show-${image}=${NEW}`,
		stanza(image, NEW, {
			source: "linux-signed-amd64 (6.12.48+1)",
			depends:
				o.imageDepends ??
				"kmod, linux-base (>= 4.12~), initramfs-tools (>= 0.120) | linux-initramfs-tool",
		}),
	);
	put(
		`sim-${meta}`,
		o.sim ?? simulation(inst(image, NEW), inst(meta, NEW, OLD)),
	);
}

const installedLine = (name: string, version: string, want = "install") =>
	`${name} ${want} ok installed ${version} amd64\n`;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-kernel-"));
	root = join(dir, "root");
	mkdirSync(join(root, "etc"), { recursive: true });
	mkdirSync(join(root, "boot"), { recursive: true });
	writeFileSync(
		join(root, "etc", "os-release"),
		'PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nVERSION_CODENAME=trixie\nID=debian\n',
	);
	writeFileSync(join(root, "boot", "vmlinuz-6.12.38+deb13-amd64"), "k");
	put("argv.log", "");
	put("listing", installedLine(META, OLD) + installedLine(OLD_IMAGE, OLD));
	put("policy", GLOBAL_POLICY);
	// what dpkg-query says of the state of every package (status, error flag, name)
	put("states", "installed ok bash\n");
	put("free-boot", "900000");
	put("free-usr", "9000000");
	fake(
		"apt-get",
		`printf '%s\\n' "$*" >> "${dir}/argv.log"
last=\${@: -1}
case " $* " in
  *" -s "*) cat "${dir}/sim-\${last%%=*}"; exit 0 ;;
esac
# what a failing run leaves in dpkg, and what the kernel's hooks leave in /boot (name, or name: for an empty file)
[ ! -f "${dir}/run-states" ] || cp "${dir}/run-states" "${dir}/states"
for file in $(cat "${dir}/hook-files" 2>/dev/null); do
  case "$file" in
    *:) : > "${root}/boot/\${file%:}-6.12.48+deb13-amd64" ;;
    *) echo k > "${root}/boot/$file-6.12.48+deb13-amd64" ;;
  esac
done
exit "$(cat "${dir}/run-exit" 2>/dev/null || echo 0)"`,
	);
	fake(
		"apt-cache",
		`if [ "$1" = policy ]; then
  if [ -z "$2" ]; then cat "${dir}/policy"; else cat "${dir}/policy-$2"; fi
else cat "${dir}/show-$2"; fi`,
	);
	fake(
		"dpkg",
		`case "$1" in
  --print-architecture) echo amd64 ;;
  --compare-versions) [ "$2" != "$4" ] && [ "$(printf '%s\\n' "$2" "$4" | sort -V | tail -n 1)" = "$2" ] ;;
esac`,
	);
	fake(
		"dpkg-query",
		`case "$*" in
  *db:Status-Status*) cat "${dir}/states" ;;
  *) cat "${dir}/listing" ;;
esac`,
	);
	fake(
		"df",
		`printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 1 1 %s 1%% %s\\n' "$(cat "${dir}/free-\${2##*/}")" "$2"`,
	);
	kernel();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const env = () => ({
	PATH: "/usr/bin:/bin",
	NEO_APT_GET: join(dir, "apt-get"),
	NEO_APT_CACHE: join(dir, "apt-cache"),
	NEO_DPKG: join(dir, "dpkg"),
	NEO_DPKG_QUERY: join(dir, "dpkg-query"),
	NEO_DF: join(dir, "df"),
	NEO_ROOT: root,
	NEO_KERNEL: "6.12.38+deb13-amd64",
});

const argv = () =>
	readFileSync(join(dir, "argv.log"), "utf8").split("\n").filter(Boolean);

function run(mode: "check" | "install") {
	const out = spawnSync("bash", [SCRIPT, mode], {
		encoding: "utf8",
		env: env(),
	});
	return {
		code: out.status,
		out: out.stdout + out.stderr,
		lines: out.stdout.split("\n").filter((l) => l.startsWith("neo-")),
		real: argv().filter((a) => a.startsWith("-y ")),
	};
}

const OPTIONS =
	"-q --no-remove --no-install-recommends --only-upgrade -o DPkg::Lock::Timeout=300 -o APT::Color=0 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold";
const flag = () => join(root, "run", "reboot-required");

/** The run refuses the kernel: one sentence that matches, nothing installed, no restart flag. */
function refused(sentence: RegExp) {
	const r = run("install");
	expect(r.code).toBe(0);
	expect(r.lines).toEqual([
		expect.stringMatching(/^neo-kernel-held: linux-image-amd64 /),
	]);
	expect(r.lines[0]).toMatch(sentence);
	expect(r.real).toEqual([]);
	expect(existsSync(flag())).toBe(false);
}

/** Nothing at all: no line, nothing installed (not a kernel this may touch). */
function silent() {
	for (const mode of ["check", "install"] as const) {
		const r = run(mode);
		expect(r.code).toBe(0);
		expect(r.lines).toEqual([]);
		expect(r.real).toEqual([]);
	}
}

describe("neo-apt-security-kernel.sh", () => {
	test("a new kernel from Debian-Security: check says it waits and changes nothing", () => {
		const r = run("check");
		expect(r.code).toBe(0);
		expect(r.lines).toEqual([
			`neo-kernel-waiting: ${META} ${OLD} ${NEW} ${IMAGE}`,
		]);
		expect(r.real).toEqual([]);
		expect(existsSync(flag())).toBe(false);
	});

	test("install simulates, then installs the meta package at that version and nothing else by name", () => {
		const r = run("install");
		expect(r.code).toBe(0);
		expect(argv()).toEqual([
			`-s ${OPTIONS} install ${META}=${NEW}`,
			`-y ${OPTIONS} install ${META}=${NEW}`,
		]);
		expect(r.lines).toEqual([`neo-kernel-installed: ${META} ${NEW} ${IMAGE}`]);
		// apt's signature checks are as they are
		expect(argv().join(" ")).not.toMatch(
			/allow-unauthenticated|allow-insecure|trusted|AllowUnauthenticated/i,
		);
		// the flag of a waiting restart, with the package
		expect(existsSync(flag())).toBe(true);
		expect(
			readFileSync(join(root, "run", "reboot-required.pkgs"), "utf8"),
		).toBe(`${IMAGE}\n`);
	});

	test("nothing to do: the candidate is what is installed", () => {
		put(
			`policy-${META}`,
			policyOf(META, OLD, OLD, [
				{ version: OLD, sources: [SECURITY], installed: true },
			]),
		);
		silent();
		expect(argv()).toEqual([]);
	});

	test.each([
		["a repository that is not Debian, whatever it calls itself", [THIRD]],
		["backports", [BACKPORTS]],
		["the security archive of another release", [OLD_SECURITY]],
		["a Debian source that is not labelled Debian-Security", [UNLABELLED]],
		["Debian-Security and a foreign repository at once", [SECURITY, THIRD]],
	])("a kernel from %s stays manual", (_label, sources) => {
		kernel(META, IMAGE, { sources });
		silent();
		expect(argv()).toEqual([]);
	});

	test.each([
		["main archive (a point release)", MAIN],
		["stable-updates", UPDATES],
	])(
		"a newer kernel of Debian's %s is named by check and never installed",
		(_label, source) => {
			kernel(META, IMAGE, { sources: [source] });
			const check = run("check");
			expect(check.code).toBe(0);
			expect(check.lines).toEqual([`neo-kernel-manual: ${META} ${OLD} ${NEW}`]);
			const install = run("install");
			expect(install.code).toBe(0);
			expect(install.lines).toEqual([]);
			expect(argv()).toEqual([]);
			expect(existsSync(flag())).toBe(false);
		},
	);

	test("a newer security kernel under a newer one of the main archive: the line says that security fixes wait", () => {
		put(
			`policy-${META}`,
			policyOf(META, OLD, NEW, [
				{ version: NEW, sources: [MAIN] },
				{ version: "6.12.41-1", sources: [SECURITY] },
				{ version: OLD, sources: [MAIN], installed: true },
			]),
		);
		expect(run("check").lines).toEqual([
			`neo-kernel-manual: ${META} ${OLD} ${NEW} security`,
		]);
		expect(run("install").lines).toEqual([]);
		expect(argv()).toEqual([]);
	});

	test("the installed kernel is the security archive's newest: a newer one of the main archive carries no mark", () => {
		put(
			`policy-${META}`,
			policyOf(META, OLD, NEW, [
				{ version: NEW, sources: [MAIN] },
				{ version: OLD, sources: [SECURITY], installed: true },
				{ version: "6.12.30-1", sources: [SECURITY] },
			]),
		);
		expect(run("check").lines).toEqual([
			`neo-kernel-manual: ${META} ${OLD} ${NEW}`,
		]);
	});

	test("a newer kernel of the main archive for a meta package on hold is not named", () => {
		kernel(META, IMAGE, { sources: [MAIN] });
		put(
			"listing",
			installedLine(META, OLD, "hold") + installedLine(OLD_IMAGE, OLD),
		);
		silent();
	});

	test("the same version in Debian-Security and in main (merged into a point release) is installed", () => {
		kernel(META, IMAGE, { sources: [MAIN, SECURITY] });
		expect(run("install").real).toHaveLength(1);
	});

	test("an image that is not from Debian-Security is refused although the meta package is", () => {
		kernel(META, IMAGE, { imageSources: [THIRD] });
		refused(/not show the new kernel package as one of Debian-Security/);
	});

	test.each([
		[
			"an image that is not from Debian-Security",
			() => kernel(META, IMAGE, { imageSources: [THIRD] }),
		],
		[
			"a meta package apt cannot show",
			() => rmSync(join(dir, `show-${META}=${NEW}`)),
		],
	])("check says a held kernel waits, too: %s", (_label, odd) => {
		kernel();
		odd();
		const r = run("check");
		expect(r.code).toBe(0);
		// the held reason is shown for a waiting kernel only; the image is not known, so the meta package stands for it
		expect(r.lines).toEqual([
			`neo-kernel-waiting: ${META} ${OLD} ${NEW} ${META}`,
			expect.stringMatching(
				/^neo-kernel-held: linux-image-amd64 apt does not show the new kernel package/,
			),
		]);
		expect(r.real).toEqual([]);
	});

	test.each([
		["an image of another flavour", "linux-image-6.12.48+deb13-rt-amd64"],
		["an image of another architecture", "linux-image-6.12.48+deb13-arm64"],
		["something that is not an image", "linux-headers-6.12.48+deb13-amd64"],
	])("a meta package that asks for %s is refused", (_label, other) => {
		kernel(META, other);
		refused(/not show the new kernel package/);
	});

	test("an image apt shows for another architecture is refused, whatever its name says", () => {
		put(
			`show-${IMAGE}=${NEW}`,
			stanza(IMAGE, NEW, { source: "linux-signed-amd64", arch: "arm64" }),
		);
		refused(/not show the new kernel package/);
	});

	test("a candidate older than what is installed is never installed", () => {
		put(
			`policy-${META}`,
			policyOf(META, "6.12.57-1", NEW, [
				{ version: "6.12.57-1", sources: [MAIN], installed: true },
				{ version: NEW, sources: [SECURITY] },
			]),
		);
		put("listing", installedLine(META, "6.12.57-1"));
		silent();
		expect(argv()).toEqual([]);
	});

	test("a meta package whose dependency is not exact is refused", () => {
		kernel(META, IMAGE, { depends: `${IMAGE} (>= ${NEW})` });
		refused(/not show the new kernel package/);
	});

	test("an extra, unrelated new package refuses the kernel", () => {
		kernel(META, IMAGE, {
			sim: simulation(
				inst(IMAGE, NEW),
				inst("cryptominer", "1.0"),
				inst(META, NEW, OLD),
			),
		});
		refused(/would also install or change cryptominer/);
	});

	test("an upgrade of another package refuses the kernel", () => {
		kernel(META, IMAGE, {
			sim: simulation(
				inst("linux-base", "4.12", "4.11"),
				inst(IMAGE, NEW),
				inst(META, NEW, OLD),
			),
		});
		refused(/would also install or change linux-base/);
	});

	test("the image at another version than the one asked for refuses the kernel", () => {
		kernel(META, IMAGE, {
			sim: simulation(inst(IMAGE, "6.12.49-1"), inst(META, NEW, OLD)),
		});
		refused(/would also install or change/);
	});

	test("a removal refuses the kernel", () => {
		kernel(META, IMAGE, {
			sim: simulation(
				`Remv ${OLD_IMAGE} [${OLD}]\n`,
				inst(IMAGE, NEW),
				inst(META, NEW, OLD),
			),
		});
		refused(/would remove a package/);
	});

	test("a kernel apt keeps back is not forced", () => {
		kernel(META, IMAGE, { sim: simulation() });
		refused(/does not upgrade linux-image-amd64/);
	});

	test("what the image needs at an exact version from its own source may be new; from another source it may not", () => {
		const modules = "linux-modules-6.12.48+deb13-amd64";
		kernel(META, IMAGE, {
			imageDepends: `${modules} (= ${NEW}), kmod`,
			sim: simulation(
				inst(modules, NEW),
				inst(IMAGE, NEW),
				inst(META, NEW, OLD),
			),
		});
		put(
			`show-${modules}=${NEW}`,
			stanza(modules, NEW, { source: "linux-signed-amd64" }),
		);
		put(
			`policy-${modules}`,
			policyOf(modules, "(none)", NEW, [{ version: NEW, sources: [SECURITY] }]),
		);
		expect(run("install").real).toHaveLength(1);

		put("argv.log", "");
		rmSync(join(root, "run"), { recursive: true });
		put(`show-${modules}=${NEW}`, stanza(modules, NEW, { source: "other" }));
		refused(/would also install or change linux-modules/);
	});

	test.each([
		["the meta package", META],
		["the new image", IMAGE],
	])("a hold on %s leaves the kernel as it is", (_label, name) => {
		put(
			"listing",
			name === META
				? installedLine(META, OLD, "hold")
				: `${installedLine(META, OLD)}${name} hold ok not-installed  amd64\n`,
		);
		refused(/is on hold \(apt-mark hold\)/);
	});

	test.each([
		"half-configured ok libfoo",
		"unpacked ok libfoo",
		"half-installed reinstreq libfoo",
		"triggers-pending ok libfoo",
		"installed reinstreq libfoo",
	])(
		"an unfinished dpkg (%s) refuses the kernel and names the command",
		(state) => {
			put("states", `installed ok bash\n${state}\n`);
			// apt-daily-upgrade at work looks the same from here, so the sentence says both
			// no promise: auto-update may be off, or not allowed to reboot
			refused(
				/did not finish, or another one is running.*sudo dpkg --configure -a.*the kernel can be installed\.$/,
			);
		},
	);

	test("a kernel install that was cut off (a power cut) is told, although nothing newer waits", () => {
		put(
			`policy-${META}`,
			policyOf(META, NEW, NEW, [
				{ version: NEW, sources: [SECURITY], installed: true },
			]),
		);
		put("listing", `${META} install ok unpacked ${NEW} amd64\n`);
		put("states", `unpacked ok ${IMAGE}\n`);
		const r = run("check");
		expect(r.lines).toEqual([
			`neo-kernel-waiting: ${META} ${NEW} ${NEW} ${IMAGE}`,
			expect.stringMatching(
				/^neo-kernel-held: .*another one is running.*sudo dpkg --configure -a.*older kernel/,
			),
		]);
		expect(run("install").real).toEqual([]);
	});

	test("modules built on this computer (dkms) refuse the kernel and are named", () => {
		mkdirSync(join(root, "var", "lib", "dkms", "r8125"), { recursive: true });
		writeFileSync(join(root, "var", "lib", "dkms", "mok.pub"), "x");
		refused(/dkms: r8125\)/);
	});

	test("too little room in /boot refuses the kernel", () => {
		put("free-boot", "100000");
		refused(/\/boot has 97 MB free and the new kernel needs about 150 MB/);
	});

	test("the room in /boot follows the size of the running kernel's files", () => {
		writeFileSync(
			join(root, "boot", "initrd.img-6.12.38+deb13-amd64"),
			Buffer.alloc(100 * 1024 * 1024),
		);
		put("free-boot", "180000");
		refused(/\/boot has 175 MB free and the new kernel needs about 200 MB/);
	});

	test("too little room on the system disk refuses the kernel", () => {
		put("free-usr", "500000");
		refused(/system disk has 488 MB free/);
	});

	test("an image that is overwritten in place needs another kernel to start from", () => {
		put("listing", installedLine(META, OLD) + installedLine(IMAGE, OLD));
		rmSync(join(root, "boot", "vmlinuz-6.12.38+deb13-amd64"));
		writeFileSync(join(root, "boot", "vmlinuz-6.12.48+deb13-amd64"), "k");
		kernel(META, IMAGE, {
			sim: simulation(inst(IMAGE, NEW, OLD), inst(META, NEW, OLD)),
		});
		refused(/overwrites the only installed kernel/);

		writeFileSync(join(root, "boot", "vmlinuz-6.12.38+deb13-amd64"), "k");
		expect(run("install").real).toHaveLength(1);
	});

	test("two kernels: each is judged alone", () => {
		put("listing", installedLine(META, OLD) + installedLine(CLOUD, OLD));
		kernel(CLOUD, CLOUD_IMAGE);
		const both = run("install");
		expect(both.lines).toEqual([
			`neo-kernel-installed: ${META} ${NEW} ${IMAGE}`,
			`neo-kernel-installed: ${CLOUD} ${NEW} ${CLOUD_IMAGE}`,
		]);
		expect(both.real).toEqual([
			`-y ${OPTIONS} install ${META}=${NEW}`,
			`-y ${OPTIONS} install ${CLOUD}=${NEW}`,
		]);

		put("argv.log", "");
		kernel(CLOUD, CLOUD_IMAGE, {
			sim: simulation(
				inst(CLOUD_IMAGE, NEW),
				inst("extra", "1"),
				inst(CLOUD, NEW, OLD),
			),
		});
		const one = run("install");
		expect(one.lines).toEqual([
			`neo-kernel-installed: ${META} ${NEW} ${IMAGE}`,
			expect.stringMatching(/^neo-kernel-held: linux-image-cloud-amd64 /),
		]);
		expect(one.real).toEqual([`-y ${OPTIONS} install ${META}=${NEW}`]);
	});

	test("only Debian's kernel meta packages of this architecture count", () => {
		put(
			"listing",
			[
				installedLine(OLD_IMAGE, OLD),
				installedLine("linux-image-evil-amd64", OLD),
				`linux-image-arm64 install ok installed ${OLD} arm64\n`,
				`${META} deinstall ok config-files ${OLD} amd64\n`,
			].join(""),
		);
		silent();
		expect(argv()).toEqual([]);
	});

	// The dependency lines the real archive ships (Pre-Depends, alternatives, a Built-Using with an exact version that is not
	// a dependency) must keep passing.
	test("the archive's own stanzas of linux-image-amd64 6.12.122-1 pass", () => {
		const version = "6.12.122-1";
		const image = "linux-image-6.12.122+deb13-amd64";
		for (const [name, installed, extra] of [
			[META, OLD, [{ version: OLD, sources: [MAIN], installed: true }]],
			[image, "(none)", []],
		] as const) {
			put(
				`policy-${name}`,
				policyOf(name, installed, version, [
					{ version, sources: [SECURITY] },
					...extra,
				]),
			);
		}
		put(`show-${META}=${version}`, ARCHIVE_META);
		put(`show-${image}=${version}`, ARCHIVE_IMAGE);
		put(
			`sim-${META}`,
			simulation(inst(image, version), inst(META, version, OLD)),
		);
		expect(run("install").lines).toEqual([
			`neo-kernel-installed: ${META} ${version} ${image}`,
		]);
	});

	test("a failing install says so, keeps the older kernel and leaves no restart flag", () => {
		put("run-exit", "100");
		const r = run("install");
		expect(r.code).toBe(100);
		// nothing is unfinished (a download that failed, a busy lock): no command to run
		expect(r.lines).toEqual([
			"neo-refused: the new kernel was not installed; an older kernel is still there. The next run tries again.",
		]);
		// short enough for a run's summary
		expect(r.lines[0]?.length).toBeLessThanOrEqual(140);
		expect(existsSync(flag())).toBe(false);
	});

	test("an install that leaves dpkg unfinished names the command", () => {
		// apt-get fails in the middle of the package's own scripts
		put("run-exit", "100");
		put("run-states", `half-configured ok ${IMAGE}\n`);
		const r = run("install");
		expect(r.lines).toEqual([
			"neo-refused: the new kernel was not installed. An older kernel is still there. Run sudo dpkg --configure -a",
		]);
		expect(r.lines[0]?.length).toBeLessThanOrEqual(140);
		expect(existsSync(flag())).toBe(false);
	});

	// A hook that skips silently (INITRD=No, no initramfs tool): the next start would have nothing to open the disk with.
	test.each([
		["no initramfs", ["vmlinuz"]],
		["an empty initramfs", ["vmlinuz", "initrd.img:"]],
		["no kernel file", ["initrd.img"]],
	])(
		"apt succeeds but leaves %s: a failure and no restart flag",
		(_l, files) => {
			writeFileSync(join(root, "boot", "initrd.img-6.12.38+deb13-amd64"), "i");
			put("hook-files", files.join(" "));
			const r = run("install");
			expect(r.code).toBe(1);
			expect(r.lines).toEqual([
				"neo-refused: the new kernel has no initramfs, do not reboot into it. Run sudo dpkg-reconfigure linux-image-6.12.48+deb13-amd64",
			]);
			// short enough for a run's summary, with the command whole
			expect(r.lines[0]?.length).toBeLessThanOrEqual(140);
			expect(existsSync(flag())).toBe(false);
		},
	);

	test("with a kernel and an initramfs in /boot the install counts", () => {
		writeFileSync(join(root, "boot", "initrd.img-6.12.38+deb13-amd64"), "i");
		put("hook-files", "vmlinuz initrd.img");
		expect(run("install").lines).toEqual([
			`neo-kernel-installed: ${META} ${NEW} ${IMAGE}`,
		]);
		expect(existsSync(flag())).toBe(true);
	});

	test.each(["boot/efi", "efi"])(
		"systemd-boot with a full EFI partition on /%s refuses the kernel",
		(mount) => {
			mkdirSync(join(root, mount, "loader", "entries"), { recursive: true });
			put("free-efi", "50000");
			refused(
				/EFI partition has 48 MB free and the new kernel needs about 100 MB/,
			);
		},
	);

	test("an EFI partition that only holds grub is not measured", () => {
		mkdirSync(join(root, "boot", "efi", "EFI", "debian"), { recursive: true });
		put("free-efi", "50000");
		expect(run("install").real).toHaveLength(1);
	});

	test("it takes no other argument", () => {
		const out = spawnSync("bash", [SCRIPT, "linux-image-evil"], {
			encoding: "utf8",
			env: env(),
		});
		expect(out.status).toBe(3);
		expect(argv()).toEqual([]);
	});
});

describe("neo-apt-upgrade-list.sh with a security kernel", () => {
	function runList(list: string) {
		put("upgrade-list.txt", list);
		put("sim-curl", simulation(inst("curl", "2", "1")));
		const out = spawnSync(
			"bash",
			[LIST_SCRIPT, join(dir, "upgrade-list.txt")],
			{
				encoding: "utf8",
				env: env(),
			},
		);
		return { code: out.status, out: out.stdout + out.stderr };
	}

	test("the marker installs the kernel after the list", () => {
		const r = runList("+security-kernel\ncurl\n");
		expect(r.code).toBe(0);
		expect(argv().filter((a) => a.startsWith("-y "))).toEqual([
			`-y ${OPTIONS} install curl`,
			`-y ${OPTIONS} install ${META}=${NEW}`,
		]);
		expect(r.out).toMatch(/^neo-kernel-begin$/m);
		expect(r.out).toMatch(/^neo-kernel-installed: /m);
	});

	test("the marker alone installs only the kernel", () => {
		expect(runList("+security-kernel\n").code).toBe(0);
		expect(argv().filter((a) => a.startsWith("-y "))).toEqual([
			`-y ${OPTIONS} install ${META}=${NEW}`,
		]);
	});

	test("without the marker no kernel is looked at", () => {
		expect(runList("curl\n").code).toBe(0);
		expect(argv().join("\n")).not.toContain("linux-image");
	});

	test.each([
		["not the first line", "curl\n+security-kernel\n"],
		["written twice", "+security-kernel\n+security-kernel\n"],
		["another word", "+kernel\n"],
	])("a marker that is %s refuses the list", (_label, list) => {
		const r = runList(list);
		expect(r.code).toBe(3);
		expect(argv()).toEqual([]);
	});

	test("a failing install of the list leaves the kernel alone", () => {
		put("run-exit", "100");
		expect(runList("+security-kernel\ncurl\n").code).toBe(100);
		expect(argv().join("\n")).not.toContain("linux-image");
	});
});
