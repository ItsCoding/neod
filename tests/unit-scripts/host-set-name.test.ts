import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { TEST_BASH } from "./test-bash.js";

// install/host/set-name.sh, the script neo-helper starts to rename the server, on a fake /etc with stand-ins for
// hostnamectl and findmnt. Nothing of this computer is read or changed.

const SCRIPT = fileURLToPath(
	new URL("../../install/host/set-name.sh", import.meta.url),
);

const HOSTS = [
	"127.0.0.1\tlocalhost",
	"127.0.1.1\tneo-host.lan\tneo-host",
	"192.168.1.30\tnas",
	"",
	"# The following lines are desirable for IPv6 capable hosts",
	"::1     localhost ip6-localhost ip6-loopback",
	"",
].join("\n");

const BY_ADDRESS = "http://192.168.1.20:8080";
const LOCAL = "http://localhost:8080";
/** An https name of the owner's own: it does not follow the server's name. */
const OWN_HTTPS = "https://neo-host.example.com";

const envWith = (origins: string) =>
	[
		"# written by the installer",
		"NEO_PORT=8080",
		`NEO_ORIGINS=${origins}`,
		"NEO_FEATURES=home,settings",
		"",
	].join("\n");

const OLD_ORIGINS = [BY_ADDRESS, "http://neo-host:8080", LOCAL, OWN_HTTPS];
/** The new address stands before the old one, so that what takes the first of its kind takes the new name. */
const NEW_ORIGINS = [
	BY_ADDRESS,
	"http://attic:8080",
	"http://neo-host:8080",
	LOCAL,
	OWN_HTTPS,
];
const ENV = envWith(OLD_ORIGINS.join(","));

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function host(
	opts: {
		hosts?: string;
		env?: string | null;
		name?: string;
		/** The `awk` the script runs. */
		awk?: string;
	} = {},
) {
	const root = mkdtempSync(join(tmpdir(), "neo-set-name-"));
	made.push(root);
	const at = (name: string) => join(root, name);
	const bin = at("bin");
	for (const dir of ["bin", "tmp", "cloud/cloud.cfg.d", "binds"])
		mkdirSync(at(dir), { recursive: true });
	writeFileSync(at("marker"), "neo-name-test-only\n");
	writeFileSync(at("hosts"), opts.hosts ?? HOSTS);
	writeFileSync(at("hostname"), `${opts.name ?? "neo-host"}\n`);
	if (opts.env !== null) {
		writeFileSync(at("neo.env"), opts.env ?? ENV);
		chmodSync(at("neo.env"), 0o640);
	}

	const stub = (name: string, script: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
		chmodSync(join(bin, name), 0o755);
	};
	// set-hostname -- <name>; fails while `hostnamectl.fails` exists, and notes what the other files held at that moment
	stub(
		"hostnamectl",
		`echo "hostnamectl $*" >>"${at("calls")}"\n[ -e "${at("hostnamectl.fails")}" ] && { echo "hostnamectl: refused" >&2; exit 1; }\ncp "${at("hosts")}" "${at("hosts.at-rename")}"\n[ -e "${at("neo.env")}" ] && cp "${at("neo.env")}" "${at("env.at-rename")}"\nfor last; do :; done\necho "$last" >"${at("hostname")}"`,
	);
	// which files count as mount points (a container, or neo.env on an encrypted server)
	stub(
		"findmnt",
		`for last; do :; done\ngrep -qxF "$last" "${at("mounts")}" 2>/dev/null`,
	);
	// The write into a mounted file is `cat <copy> >file`: while `cut` exists the script is killed in the middle of it, while
	// `full` exists the disk is full there.
	stub(
		"cat",
		`case "$1" in *.neo-keep)\n\t[ -e "${at("cut")}" ] && { head -c 10 "$1"; kill -9 $PPID; exit 1; }\n\t[ -e "${at("full")}" ] && { head -c 10 "$1"; echo "cat: write error: No space left on device" >&2; exit 1; }\nesac\nexec /usr/bin/cat "$@"`,
	);
	// while `nocp` exists no copy with owner and mode can be made
	stub(
		"cp",
		`[ "$1" = -p ] && [ -e "${at("nocp")}" ] && { echo "cp: cannot create" >&2; exit 1; }\nexec /usr/bin/cp "$@"`,
	);
	if (opts.awk) stub("awk", `exec ${opts.awk} "$@"`);

	const run = (name: string, extra: Record<string, string> = {}) =>
		spawnSync(TEST_BASH, [SCRIPT, name], {
			encoding: "utf8",
			env: {
				PATH: `${bin}:/usr/bin:/bin`,
				TMPDIR: at("tmp"),
				NEO_NAME_TEST_MARKER: at("marker"),
				NEO_NAME_HOSTS: at("hosts"),
				NEO_NAME_HOSTNAME: at("hostname"),
				NEO_NAME_ENV_FILE: at("neo.env"),
				NEO_NAME_STATE: at("host-rename"),
				NEO_NAME_LOCK: at("lock"),
				NEO_NAME_CLOUD: at("cloud"),
				NEO_NAME_BINDS: at("binds"),
				NEO_NAME_LOCK_CONF: at("state-lock.conf"),
				...extra,
			},
		});
	const read = (name: string) => readFileSync(at(name), "utf8");
	const calls = () => (existsSync(at("calls")) ? read("calls") : "");
	const originsOf = (file = "neo.env") =>
		(/^NEO_ORIGINS=(.*)$/m.exec(read(file))?.[1] ?? "")
			.replace(/^["']|["']$/g, "")
			.split(",");
	/** The names the hosts file gives to 127.0.1.1. */
	const own = (file = "hosts") =>
		read(file)
			.split("\n")
			.filter((l) => /^127\.0\.1\.1\s/.test(l))
			.flatMap((l) => (l.split("#")[0] ?? "").trim().split(/\s+/).slice(1));
	const mounted = (...names: string[]) =>
		writeFileSync(at("mounts"), names.map((n) => `${at(n)}\n`).join(""));
	/** neo.env as on an encrypted server: its source lies in the volume and is mounted over the path. */
	const encrypted = () => {
		writeFileSync(at("state-lock.conf"), "\n");
		const source = join(at("binds"), at("neo.env"));
		mkdirSync(dirname(source), { recursive: true });
		linkSync(at("neo.env"), source);
		mounted("neo.env");
		return source;
	};
	return { root, at, run, read, calls, originsOf, own, mounted, encrypted };
}

type Host = ReturnType<typeof host>;

function untouched(h: Host) {
	expect(h.read("hosts")).toBe(HOSTS);
	expect(h.read("neo.env")).toBe(ENV);
	expect(h.read("hostname")).toBe("neo-host\n");
	expect(h.calls()).toBe("");
	expect(existsSync(h.at("host-rename"))).toBe(false);
}

describe("a rename", () => {
	test("writes both names, then renames, then drops the old one", () => {
		const h = host();
		const r = h.run("attic");
		expect(r.status, r.stderr).toBe(0);
		// when hostnamectl ran, the hosts file already had both names and neo.env the new address
		expect(h.own("hosts.at-rename")).toEqual([
			"attic.lan",
			"attic",
			"neo-host.lan",
			"neo-host",
		]);
		expect(h.originsOf("env.at-rename")).toEqual(NEW_ORIGINS);
		expect(h.own()).toEqual(["attic.lan", "attic"]);
		expect(h.read("hostname")).toBe("attic\n");
		expect(h.originsOf()).toEqual(NEW_ORIGINS);
		// neod is restarted by the helper, when the server asks for it
		expect(h.calls()).toBe("hostnamectl set-hostname -- attic\n");
		expect(existsSync(h.at("host-rename"))).toBe(false);
	});

	test("changes no other line of either file, and keeps the mode of neo.env", () => {
		const h = host();
		expect(h.run("attic").status).toBe(0);
		expect(h.read("hosts")).toBe(
			HOSTS.replace(
				"127.0.1.1\tneo-host.lan\tneo-host",
				"127.0.1.1\tattic.lan attic",
			),
		);
		expect(h.read("neo.env")).toBe(envWith(NEW_ORIGINS.join(",")));
		expect(statSync(h.at("neo.env")).mode & 0o777).toBe(0o640);
		expect(readdirSync(h.root).filter((f) => f.includes(".neo-"))).toEqual([]);
	});

	test("adds a 127.0.1.1 line where there is none", () => {
		const h = host({ hosts: "127.0.0.1\tlocalhost\n" });
		expect(h.run("attic").status).toBe(0);
		expect(h.read("hosts")).toBe("127.0.0.1\tlocalhost\n127.0.1.1\tattic\n");
	});

	test("keeps an alias and a comment on the own line", () => {
		const h = host({ hosts: "127.0.1.1 neo-host files # the server\n" });
		expect(h.run("attic").status).toBe(0);
		expect(h.read("hosts")).toBe("127.0.1.1\tattic files # the server\n");
	});

	test("leaves an https name of the owner's own on that line, also one that begins with the old name", () => {
		const h = host({
			hosts: "127.0.1.1 neo-host neo-host.example.com panel.example.com\n",
		});
		expect(h.run("attic").status).toBe(0);
		expect(h.own("hosts.at-rename")).toEqual([
			"attic",
			"neo-host",
			"neo-host.example.com",
			"panel.example.com",
		]);
		expect(h.own()).toEqual([
			"attic",
			"neo-host.example.com",
			"panel.example.com",
		]);
	});

	test("adds the new name for plain addresses and Tailscale names, not for other https names", () => {
		const h = host({
			env: envWith(
				`https://neo-host.example-tailnet.ts.net,${OWN_HTTPS},http://neo-host.lan:8080`,
			),
		});
		expect(h.run("attic").status).toBe(0);
		expect(h.originsOf()).toEqual([
			"https://attic.example-tailnet.ts.net",
			"https://neo-host.example-tailnet.ts.net",
			OWN_HTTPS,
			"http://attic.lan:8080",
			"http://neo-host.lan:8080",
		]);
	});

	test("leaves addresses of other names and of numbers alone", () => {
		const env =
			"NEO_ORIGINS=http://192.168.1.20:8080,http://nas:8080,http://[fd00::1]:8080,http://my-neo-host.lan\n";
		const h = host({ env });
		expect(h.run("attic").status).toBe(0);
		expect(h.read("neo.env")).toBe(env);
	});

	test("a name of digits never matches an address by its first part", () => {
		const env = "NEO_ORIGINS=http://192.168.1.20:8080\n";
		const h = host({ env, name: "192", hosts: "127.0.1.1\t192\n" });
		expect(h.run("attic").status).toBe(0);
		expect(h.read("neo.env")).toBe(env);
	});

	test("keeps the quotes of a quoted list and takes the names in any case", () => {
		const h = host({ env: 'NEO_ORIGINS="http://Neo-Host:8080"\n' });
		expect(h.run("attic").status).toBe(0);
		expect(h.read("neo.env")).toBe(
			'NEO_ORIGINS="http://attic:8080,http://Neo-Host:8080"\n',
		);
	});

	test("adds no address twice", () => {
		const env = "NEO_ORIGINS=http://neo-host:8080,http://attic:8080\n";
		const h = host({ env });
		expect(h.run("attic").status).toBe(0);
		// the new name's address was there already: it moves ahead of the old one
		expect(h.read("neo.env")).toBe(
			"NEO_ORIGINS=http://attic:8080,http://neo-host:8080\n",
		);
	});

	test("writes a mounted file in place, so that the mount stays", () => {
		const h = host();
		h.mounted("neo.env", "hosts");
		const before = [statSync(h.at("neo.env")).ino, statSync(h.at("hosts")).ino];
		expect(h.run("attic").status).toBe(0);
		expect([
			statSync(h.at("neo.env")).ino,
			statSync(h.at("hosts")).ino,
		]).toEqual(before);
		expect(h.originsOf()).toEqual(NEW_ORIGINS);
		expect(h.own()).toEqual(["attic.lan", "attic"]);
		expect(existsSync(h.at("neo.env.neo-keep"))).toBe(false);
	});

	test("goes through without a neo.env", () => {
		const h = host({ env: null });
		expect(h.run("attic").status).toBe(0);
		expect(existsSync(h.at("neo.env"))).toBe(false);
		expect(h.read("hostname")).toBe("attic\n");
	});
});

describe("the addresses of earlier names", () => {
	test("two renames in a row: what answered before both still answers", () => {
		// the Tailscale name here was set by hand: it follows no rename
		const tailnet = "https://neo-host.example-tailnet.ts.net";
		const h = host({ env: envWith([...OLD_ORIGINS, tailnet].join(",")) });
		expect(h.run("attic").status).toBe(0);
		expect(h.run("shed").status).toBe(0);
		expect(h.originsOf()).toEqual([
			BY_ADDRESS,
			"http://shed:8080",
			"http://attic:8080",
			"http://neo-host:8080",
			LOCAL,
			OWN_HTTPS,
			"https://shed.example-tailnet.ts.net",
			"https://attic.example-tailnet.ts.net",
			tailnet,
		]);
		expect(h.own()).toEqual(["shed.lan", "shed"]);
	});

	test("back to an earlier name: its addresses stand first again, and none goes", () => {
		const h = host();
		expect(h.run("attic").status).toBe(0);
		expect(h.run("neo-host").status).toBe(0);
		expect(h.originsOf()).toEqual([
			BY_ADDRESS,
			"http://neo-host:8080",
			"http://attic:8080",
			LOCAL,
			OWN_HTTPS,
		]);
	});

	test("an http address gets the new name also where an https address of the owner's has its host", () => {
		const h = host({
			env: envWith("http://neo-host.lan:8080,https://neo-host.lan"),
		});
		expect(h.run("attic").status).toBe(0);
		expect(h.originsOf()).toEqual([
			"http://attic.lan:8080",
			"http://neo-host.lan:8080",
			"https://neo-host.lan",
		]);
	});
});

test("a copy that cannot be made with the file's owner and mode stops before anything is written", () => {
	const h = host();
	writeFileSync(h.at("nocp"), "");
	const r = h.run("attic");
	expect(r.status).not.toBe(0);
	expect(h.read("neo.env")).toBe(ENV);
	expect(statSync(h.at("neo.env")).mode & 0o777).toBe(0o640);
	expect(h.read("hosts")).toBe(HOSTS);
});

describe("a write of neo.env that stops half way", () => {
	/** Every file below `dir`. */
	const files = (dir: string): string[] =>
		readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
			e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)],
		);

	test.each([
		["a mounted file", false],
		["a file of the encrypted volume", true],
	])(
		"%s: a whole copy with the same mode lies beside it, and the next run finishes",
		(_, onVolume) => {
			const h = host();
			const source = onVolume ? h.encrypted() : null;
			if (!onVolume) h.mounted("neo.env");
			const copy = `${source ?? h.at("neo.env")}.neo-keep`;
			writeFileSync(h.at("cut"), "");
			expect(h.run("attic").signal).toBe("SIGKILL");
			expect(statSync(h.at("neo.env")).size).toBe(10);
			expect(readFileSync(copy, "utf8")).toBe(envWith(NEW_ORIGINS.join(",")));
			expect(statSync(copy).mode & 0o777).toBe(0o640);
			// the content of neo.env is written nowhere else: not off the volume, not into a folder for temporary files
			for (const file of files(h.at("tmp")))
				expect(readFileSync(file, "utf8")).not.toContain("NEO_");
			if (onVolume) expect(existsSync(h.at("neo.env.neo-keep"))).toBe(false);
			rmSync(h.at("cut"));
			const again = h.run("attic");
			expect(again.status, again.stderr).toBe(0);
			expect(h.originsOf()).toEqual(NEW_ORIGINS);
			expect(h.read("neo.env")).toContain("NEO_FEATURES=home,settings\n");
			expect(existsSync(copy)).toBe(false);
			if (source)
				expect(statSync(source).ino).toBe(statSync(h.at("neo.env")).ino);
		},
	);

	test("a full disk leaves the copy, and the next run finishes", () => {
		const h = host();
		h.mounted("neo.env");
		writeFileSync(h.at("full"), "");
		const r = h.run("attic");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("No space left");
		expect(existsSync(h.at("neo.env.neo-keep"))).toBe(true);
		rmSync(h.at("full"));
		expect(h.run("attic").status).toBe(0);
		expect(h.originsOf()).toEqual(NEW_ORIGINS);
		expect(existsSync(h.at("neo.env.neo-keep"))).toBe(false);
	});

	test("an emptied file gets its copy back before anything else is read", () => {
		const h = host();
		h.mounted("neo.env");
		writeFileSync(h.at("neo.env.neo-keep"), ENV);
		writeFileSync(h.at("neo.env"), "");
		const r = h.run("attic");
		expect(r.status, r.stderr).toBe(0);
		expect(h.read("neo.env")).toBe(envWith(NEW_ORIGINS.join(",")));
	});

	test("a copy beside a file that was written since is put aside, not thrown away", () => {
		const h = host();
		h.mounted("neo.env");
		writeFileSync(h.at("neo.env.neo-keep"), "NEO_PORT=1\n");
		writeFileSync(h.at("neo.env.neo-keep.part"), "NEO_");
		const r = h.run("attic");
		expect(r.status, r.stderr).toBe(0);
		expect(r.stderr).toContain("neo.env.neo-keep.aside");
		expect(h.read("neo.env")).toBe(envWith(NEW_ORIGINS.join(",")));
		// it may be the only whole copy, of a file that was cut and then written to
		expect(h.read("neo.env.neo-keep.aside")).toBe("NEO_PORT=1\n");
		expect(existsSync(h.at("neo.env.neo-keep"))).toBe(false);
		expect(existsSync(h.at("neo.env.neo-keep.part"))).toBe(false);
	});

	test("a copy of a write that had ended is taken away", () => {
		const h = host();
		h.mounted("neo.env");
		writeFileSync(h.at("neo.env.neo-keep"), ENV);
		expect(h.run("attic").status).toBe(0);
		expect(existsSync(h.at("neo.env.neo-keep"))).toBe(false);
		expect(existsSync(h.at("neo.env.neo-keep.aside"))).toBe(false);
	});

	test("on an encrypted server a neo.env that is not the volume's is left alone", () => {
		const h = host();
		writeFileSync(h.at("state-lock.conf"), "\n");
		const r = h.run("attic");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("encrypted volume");
		untouched(h);
	});
});

describe("two runs", () => {
	test("never overlap: while one holds the lock another changes nothing", async () => {
		const h = host();
		const holder = spawn("flock", [h.at("lock"), "/bin/cat"], {
			stdio: ["pipe", "ignore", "ignore"],
		});
		try {
			while (spawnSync("flock", ["-n", h.at("lock"), "true"]).status === 0)
				await new Promise((resolve) => setTimeout(resolve, 20));
			const r = h.run("attic");
			expect(r.status).toBe(4);
			expect(r.stderr).toContain("another rename is still running");
			untouched(h);
		} finally {
			holder.stdin.end();
		}
	});
});

describe("cloud-init", () => {
	test.each([
		[
			"the note of its template in the hosts file",
			"hosts",
			`# Your system has configured 'manage_etc_hosts' as True.\n${HOSTS}`,
		],
		["its configuration", "cloud/cloud.cfg", "manage_etc_hosts: true\n"],
		[
			"a file of cloud.cfg.d",
			"cloud/cloud.cfg.d/99_local.cfg",
			"manage_etc_hosts: localhost\n",
		],
	])(
		"where it writes the hosts file (%s) nothing is renamed",
		(_, file, text) => {
			const h = host();
			writeFileSync(h.at(file), text);
			const before = h.read("hosts");
			const r = h.run("attic");
			expect(r.status).toBe(5);
			expect(r.stderr).toContain("cloud-init");
			expect(h.read("hosts")).toBe(before);
			expect(h.read("neo.env")).toBe(ENV);
			expect(h.calls()).toBe("");
		},
	);

	test("where it leaves the hosts file alone the rename goes through", () => {
		const h = host();
		writeFileSync(h.at("cloud/cloud.cfg"), "manage_etc_hosts: false\n");
		expect(h.run("attic").status).toBe(0);
	});
});

describe("a name that is none", () => {
	test.each([
		"Attic",
		"at tic",
		"attic.lan",
		"-attic",
		"attic-",
		"at_tic",
		"a".repeat(64),
		"",
		"localhost",
		"ip6-localhost",
		"ip6-loopback",
		"1234",
		"0x1f",
		"attic\nevil",
		"attic;true",
		"$(true)",
	])("%j is refused and nothing is written", (name) => {
		const h = host();
		expect(h.run(name).status).toBe(2);
		untouched(h);
	});

	test("the overrides of a test count only with its marker", () => {
		const h = host();
		writeFileSync(h.at("marker"), "something else\n");
		// without the marker the script would work on /etc, which it may not as this user: it must not touch the fake one
		const r = h.run("Attic");
		expect(r.status).toBe(2);
		expect(h.read("hosts")).toBe(HOSTS);
	});
});

/** After any stop: sudo resolves the own name, and the panel still opens under the old name and the address. */
function stillSound(h: Host) {
	expect(h.own()).toContain(h.read("hostname").trim());
	const origins = h.originsOf();
	for (const origin of OLD_ORIGINS) expect(origins).toContain(origin);
}

function finished(h: Host) {
	expect(h.read("hostname")).toBe("attic\n");
	expect(h.own()).toEqual(["attic.lan", "attic"]);
	expect(h.originsOf()).toEqual(NEW_ORIGINS);
	expect(existsSync(h.at("host-rename"))).toBe(false);
}

describe("a power cut", () => {
	test.each(["state", "hosts", "origins", "hostname", "clean"])(
		"right after the step %s leaves a sound server, and running it again finishes",
		(step) => {
			const h = host();
			expect(h.run("attic", { NEO_NAME_STOP_AFTER: step }).status).toBe(99);
			stillSound(h);
			const again = h.run("attic");
			expect(again.status, again.stderr).toBe(0);
			finished(h);
		},
	);
});

describe("a step that fails", () => {
	test("hostnamectl: the old name stays, the server is sound, and again finishes", () => {
		const h = host();
		writeFileSync(h.at("hostnamectl.fails"), "");
		const r = h.run("attic");
		expect(r.status).toBe(1);
		expect(r.stderr).toContain("hostnamectl: refused");
		expect(h.read("hostname")).toBe("neo-host\n");
		stillSound(h);
		rmSync(h.at("hostnamectl.fails"));
		expect(h.run("attic").status).toBe(0);
		finished(h);
	});

	test("a hosts file that cannot be written stops before anything else changes", () => {
		const h = host();
		rmSync(h.at("hosts"));
		mkdirSync(h.at("hosts"));
		expect(h.run("attic").status).not.toBe(0);
		expect(h.read("neo.env")).toBe(ENV);
		expect(h.read("hostname")).toBe("neo-host\n");
		expect(h.calls()).toBe("");
	});

	test("another name after a failed one takes the name that never took out of the hosts file", () => {
		const h = host();
		writeFileSync(h.at("hostnamectl.fails"), "");
		expect(h.run("attic").status).toBe(1);
		rmSync(h.at("hostnamectl.fails"));
		expect(h.run("shed").status).toBe(0);
		expect(h.own()).toEqual(["shed.lan", "shed"]);
		// neod may have answered under it since a restart: its address stays
		expect(h.originsOf()).toEqual([
			BY_ADDRESS,
			"http://shed:8080",
			"http://attic:8080",
			"http://neo-host:8080",
			LOCAL,
			OWN_HTTPS,
		]);
		expect(existsSync(h.at("host-rename"))).toBe(false);
	});

	test.each(["origins", "hostname"])(
		"taking a rename back that stopped after the step %s gives the old name back, and takes no address away",
		(step) => {
			const h = host();
			expect(h.run("attic", { NEO_NAME_STOP_AFTER: step }).status).toBe(99);
			const back = h.run("neo-host");
			expect(back.status, back.stderr).toBe(0);
			expect(h.own()).toEqual(["neo-host.lan", "neo-host"]);
			expect(h.read("hostname")).toBe("neo-host\n");
			expect(h.originsOf()).toEqual([
				BY_ADDRESS,
				"http://neo-host:8080",
				"http://attic:8080",
				LOCAL,
				OWN_HTTPS,
			]);
			expect(existsSync(h.at("host-rename"))).toBe(false);
		},
	);
});

// Debian's awk is mawk; this computer's may be another. The rewrites must come out the same with each that is here.
const AWKS = ["mawk", "gawk --posix", "busybox awk"].filter(
	(awk) =>
		spawnSync("sh", ["-c", `echo | ${awk} 'BEGIN { }'`], { stdio: "ignore" })
			.status === 0,
);

describe.each(AWKS)("with %s", (awk) => {
	test("two renames come out as with any other awk", () => {
		const h = host({
			awk,
			hosts:
				"127.0.1.1 neo-host.lan neo-host neo-host.example.com files # here\n",
		});
		expect(h.run("attic").status).toBe(0);
		expect(h.originsOf()).toEqual(NEW_ORIGINS);
		expect(h.run("shed").status).toBe(0);
		expect(h.read("hosts")).toBe(
			"127.0.1.1\tshed.lan shed neo-host.example.com files # here\n",
		);
		expect(h.originsOf()).toEqual([
			BY_ADDRESS,
			"http://shed:8080",
			"http://attic:8080",
			"http://neo-host:8080",
			LOCAL,
			OWN_HTTPS,
		]);
		// back to the first name: moved ahead, nothing twice, nothing gone
		expect(h.run("neo-host").status).toBe(0);
		expect(h.originsOf()).toEqual([
			BY_ADDRESS,
			"http://neo-host:8080",
			"http://shed:8080",
			"http://attic:8080",
			LOCAL,
			OWN_HTTPS,
		]);
	});
});
