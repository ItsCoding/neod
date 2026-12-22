import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The network stage compares words that nmcli prints ("running", "connected", "yes"). nmcli translates them into the system
// language, and systemd gives every unit the locale of /etc/locale.conf. Everything that reads nmcli reads it in C. The fake
// nmcli here answers in German unless LC_ALL=C is set, as the real one does on a host installed in German.

const root = fileURLToPath(new URL("../..", import.meta.url));
const read = (path: string) => readFileSync(join(root, path), "utf8");
// Lines of code that run a command named nmcli (not comments, not text that is printed for the owner).
const nmcliCalls = (src: string) =>
	src
		.split("\n")
		.filter((l) => !l.trim().startsWith("#"))
		.filter((l) => /(^|[\s$(`"'|&;])nmcli\s/.test(l));

describe("the network stage reads nmcli in the C locale", () => {
	it("apply.sh, rollback.sh and detect.sh export LC_ALL=C before they call nmcli", () => {
		for (const file of [
			"install/net/apply.sh",
			"install/net/rollback.sh",
			"install/net/detect.sh",
		]) {
			const src = read(file);
			const exportAt = src.search(/^export LC_ALL=C$/m);
			expect(exportAt, file).toBeGreaterThan(-1);
			const first = src.search(/^[^#\n]*\bnmcli\s/m);
			expect(first, file).toBeGreaterThan(exportAt);
		}
	});

	it("70-network.sh calls nmcli only through net_nmcli, which sets LC_ALL=C", () => {
		const stage = read("install/stages/70-network.sh");
		expect(stage).toMatch(/^net_nmcli\(\) \{ LC_ALL=C nmcli "\$@"; \}$/m);
		const bare = nmcliCalls(stage).filter(
			(l) => !/^net_nmcli\(\) \{ LC_ALL=C nmcli /.test(l),
		);
		expect(bare).toEqual([]);
	});

	it("neo-net-confirm and the boot unit do not call nmcli", () => {
		expect(nmcliCalls(read("install/bin/neo-net-confirm"))).toEqual([]);
		expect(read("install/units/neo-net-boot-rollback.service")).not.toContain(
			"nmcli",
		);
	});
});

describe("detect.sh on a host whose system language is German", () => {
	let work: string;
	beforeEach(() => {
		work = mkdtempSync(join(tmpdir(), "neo-net-detect-"));
		const fake = (name: string, body: string) => {
			writeFileSync(join(work, name), `#!/bin/bash\n${body}\n`);
			chmodSync(join(work, name), 0o755);
		};
		// ifupdown is not in use; NetworkManager is running
		fake("systemctl", 'case "$1" in is-enabled) exit 1 ;; *) exit 0 ;; esac');
		fake(
			"nmcli",
			`if [ "\${LC_ALL:-}" = C ]; then echo "eth0:connected"; else echo "eth0:verbunden"; fi`,
		);
	});
	afterEach(() => rmSync(work, { recursive: true, force: true }));

	it("finds the NIC connected through NetworkManager", () => {
		const r = spawnSync("bash", [join(root, "install/net/detect.sh"), "eth0"], {
			encoding: "utf8",
			env: {
				PATH: `${work}:${process.env.PATH ?? ""}`,
				LANG: "de_DE.UTF-8",
				LC_ALL: "de_DE.UTF-8",
			},
		});
		expect(r.status, r.stderr).toBe(0);
		expect(r.stdout.trim()).toBe("networkmanager");
	});
});
