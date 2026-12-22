import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// install/net/render-ifupdown.sh with every awk this machine has: Debian's default is mawk, a Mac has the one-true-awk, and a
// host may have gawk. The fixtures are the ones of the real-host tests (tests/integration-real/fixtures/net), which run the
// renderer on the dev target, where awk is mawk.

const root = join(import.meta.dirname, "..", "..");
const script = join(root, "install", "net", "render-ifupdown.sh");
const fixtures = join(root, "tests", "integration-real", "fixtures", "net");
const fixture = (name: string) => readFileSync(join(fixtures, name), "utf8");
const MAC = "52:54:00:aa:bb:cc";

let work: string;
const awks: { name: string; bin?: string }[] = [{ name: "default awk" }];

function which(name: string): string | undefined {
	const r = spawnSync("which", [name], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

beforeAll(() => {
	work = mkdtempSync(join(tmpdir(), "neo-render-"));
	for (const name of ["mawk", "gawk", "original-awk"]) {
		const bin = which(name);
		if (!bin) continue;
		const dir = join(work, name);
		mkdirSync(dir);
		symlinkSync(bin, join(dir, "awk"));
		awks.push({ name, bin: dir });
	}
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

function render(
	awkDir: string | undefined,
	input: string,
	nic: string,
	mac = MAC,
) {
	const r = spawnSync("bash", [script, nic, mac], {
		input,
		encoding: "utf8",
		env: {
			PATH: `${awkDir ? `${awkDir}:` : ""}${process.env.PATH ?? ""}`,
		},
	});
	return { status: r.status, out: r.stdout, err: r.stderr };
}

describe.each(["default awk", "mawk", "gawk", "original-awk"])(
	"render-ifupdown.sh with %s",
	(awkName) => {
		const forAwk = () => awks.find((a) => a.name === awkName);
		const run = (input: string, nic = "enp1s0") => {
			const a = forAwk();
			if (!a) return undefined;
			return render(a.bin, input, nic);
		};

		it("renders the fixtures exactly", () => {
			if (!forAwk()) return;
			for (const [name, nic] of [
				["static", "neo-test0"],
				["dhcp", "neo-test0"],
				["debian13-inet6", "enp1s0"],
				["inet6-first", "enp1s0"],
				["inet6-first-gaps", "enp1s0"],
				["inet4-first-gaps", "enp1s0"],
			] as const) {
				const r = run(fixture(`${name}.interfaces`), nic);
				expect(r?.status, `${name}: ${r?.err}`).toBe(0);
				expect(r?.out, name).toBe(fixture(`${name}.expected`));
			}
		});

		it("keeps every option with its own stanza when blank or comment lines come inside it, in both orders", () => {
			if (!forAwk()) return;
			for (const name of ["inet6-first-gaps", "inet4-first-gaps"]) {
				const out = run(fixture(`${name}.interfaces`))?.out ?? "";
				const v4 = out.indexOf("iface br0 inet static");
				const v6 = out.indexOf("iface br0 inet6 auto");
				expect(v4, name).toBeGreaterThan(-1);
				expect(v6, name).toBeGreaterThan(v4);
				const v4block = out.slice(v4, v6);
				const v6block = out.slice(v6);
				expect(v4block, name).toContain("\tgateway 192.168.1.1\n");
				expect(v4block, name).toContain("\tdns-nameservers 192.168.1.1\n");
				expect(v4block, name).not.toContain("privext");
				expect(v4block, name).not.toContain("accept_ra");
				expect(v6block, name).toMatch(/^\tprivext 2\n/m);
				expect(v6block, name).toContain("\taccept_ra 1\n");
				expect(v6block, name).not.toContain("gateway");
			}
		});

		it("an option value with a trailing blank is not refused", () => {
			if (!forAwk()) return;
			const r = run(
				"auto enp1s0\niface enp1s0 inet dhcp\niface enp1s0 inet6 auto\n\tprivext 2 \n",
			);
			expect(r?.status, r?.err).toBe(0);
			expect(r?.out).toContain("\tprivext 2\n");
		});

		it("refuses what it does not move, and says why", () => {
			if (!forAwk()) return;
			const v4 = "iface enp1s0 inet dhcp\n";
			const refuse = (input: string, pattern: RegExp) => {
				const r = run(input);
				expect(r?.status, input).toBe(3);
				expect(r?.err, input).toMatch(pattern);
			};
			refuse(`${v4}iface enp1s0 inet6 dhcp\n`, /inet6 dhcp/);
			refuse(`${v4}iface enp1s0 inet6 static\n`, /inet6 static/);
			refuse(`${v4}iface enp1s0 inet6 auto\n\tdhcp 1\n`, /option "dhcp"/);
			refuse(`${v4}iface enp1s0 inet6 auto\n\tprivext 5\n`, /0, 1 or 2/);
			refuse(`${v4}iface enp1s0 inet6 auto\n\tpost-up x\n`, /post-up/);
			refuse(`${v4}iface enp1s0 inet6 manual\n\taccept_ra 0\n`, /manual/);
			refuse(
				`${v4}iface enp1s0 inet6 auto\niface enp1s0 inet6 auto\n`,
				/more than one inet6/,
			);
			refuse("iface enp1s0 inet6 auto\n", /no "iface enp1s0/);
			// A mapping that names the card would stay behind (nothing moves it), and ifupdown would still apply it.
			refuse(`${v4}mapping enp1s0\n\tscript /bin/true\n`, /mapping/);
			refuse(`mapping eth9 enp1s0\n\tscript /bin/true\n${v4}`, /mapping/);
		});

		it("leaves a mapping of another card alone", () => {
			if (!forAwk()) return;
			const r = run(
				"mapping eth9\n\tscript /bin/true\niface enp1s0 inet dhcp\n",
			);
			expect(r?.status, r?.err).toBe(0);
			expect(r?.out).toContain("mapping eth9\n\tscript /bin/true\n");
		});
	},
);
