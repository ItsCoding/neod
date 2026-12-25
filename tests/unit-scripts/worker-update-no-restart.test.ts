import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// Machines on a second box keep running through an update (spec: "Updating must not stop machines or containers"). The installer runs
// again on the box with the worker role (update flags: `--role worker --skip-bridge`), so what it may do on such a run is read from the
// text of the stages a worker runs: none of them may restart, stop or reload libvirt, QEMU or anything that carries the network, or
// act on a running machine or a network. A change here that adds such a line must come with a reason this test can be told about.
// Docker is not in the list of units: stage 72 restarts it only when daemon.json changed (tests/unit-scripts/worker-docker-stage.test.ts).

const install = join(import.meta.dirname, "..", "..", "install");
const read = (path: string): string =>
	readFileSync(join(install, path), "utf8");

/** The stage numbers `neo_stage_runs` lets a worker run, read from lib.sh so the list cannot drift from this test. */
function workerStages(): string[] {
	const match = /neo_is_worker; then\n\s*case "\$number" in ([0-9 |]+)\)/.exec(
		read("lib.sh"),
	);
	if (!match?.[1]) throw new Error("the worker stage list was not found");
	return match[1].split("|").map((n) => n.trim());
}

function stageFile(number: string): string {
	const names = [
		"10-preflight",
		"20-user-dirs",
		"30-node",
		"40-app",
		"59-agent",
		"62-tailscale",
		"63-drives",
		"65-virtualization",
		"66-jobs",
		"67-helper",
		"69-apt",
		"70-network",
		"72-docker",
		"78-update",
	];
	const name = names.find((n) => n.startsWith(`${number}-`));
	if (!name) throw new Error(`stage ${number} is not known to this test`);
	return `stages/${name}.sh`;
}

/** The lines that run something: no comments, no blank lines. */
const code = (text: string): string[] =>
	text.split("\n").filter((l) => l.trim() !== "" && !/^\s*#/.test(l));

/** Units that carry a running machine or the network: touching them with these verbs interrupts what runs on the box. */
const UNITS =
	/(libvirt|virtqemud|virtlogd|virtlockd|virtnetworkd|virtstoraged|virtnodedevd|virtproxyd|qemu|NetworkManager|systemd-networkd|networking|wpa_supplicant|dnsmasq|systemd-resolved|neo-vm|ifup|br0)/;
const VERBS =
	/systemctl\s+(?:--[a-z-]+\s+)*(restart|stop|reload|try-restart|reload-or-restart|kill|disable|mask|isolate|reboot|poweroff|halt|suspend|hibernate)\b/;
const MACHINE_ACTIONS =
	/\bvirsh\b.*\b(destroy|shutdown|reboot|reset|suspend|managedsave|undefine|net-destroy|net-undefine|net-define|net-edit|pool-destroy|pool-undefine|restart)\b/;
const NETWORK_ACTIONS =
	/\b(nmcli\s+(?:-\S+\s+)*(?:connection|con|c|networking|general|device|d|radio)\s+(?:up|down|modify|delete|reload|add|edit|off|on|disconnect|connect)|ifup|ifdown|networkctl\s+(?:reload|reconfigure|renew)|netplan\s+(?:apply|try)|ip\s+(?:-\S+\s+)*(?:link|addr|address|route)\s+(?:set|add|del|delete|flush|replace)|brctl|resolvectl\s+(?:flush|revert))\b/;

describe("an update of a worker box", () => {
	test("the stages a worker runs are the ones this test looks at", () => {
		expect(workerStages()).toEqual([
			"10",
			"20",
			"30",
			"40",
			"59",
			"62",
			"63",
			"65",
			"66",
			"67",
			"69",
			"70",
			"72",
			"78",
		]);
	});

	test("none of them restarts, stops or reloads libvirt, QEMU or the network, or acts on a machine or a network", () => {
		for (const number of workerStages()) {
			const file = stageFile(number);
			let lines = code(read(file));
			// Stage 70 changes the network only after `--skip-bridge` is checked; an update always passes it (see update_flags below).
			if (number === "70") {
				const at = lines.findIndex((l) =>
					l.includes("if [ -d /sys/class/net/br0/bridge ]"),
				);
				expect(
					at,
					"stage 70 keeps the bridge change behind --skip-bridge",
				).toBeGreaterThan(0);
				const skip = lines.findIndex((l) =>
					l.includes('if [ "$SKIP_BRIDGE" -eq 1 ]'),
				);
				expect(skip).toBeGreaterThanOrEqual(0);
				expect(skip).toBeLessThan(at);
				expect(lines.slice(skip, skip + 4).join("\n")).toContain("return 0");
				lines = lines.slice(0, at);
			}
			for (const line of lines) {
				if (VERBS.test(line) && UNITS.test(line))
					throw new Error(
						`${file} touches a unit that carries machines or the network: ${line.trim()}`,
					);
				expect(MACHINE_ACTIONS.test(line), `${file}: ${line.trim()}`).toBe(
					false,
				);
				expect(NETWORK_ACTIONS.test(line), `${file}: ${line.trim()}`).toBe(
					false,
				);
			}
		}
	});

	test("the scripts of the update itself and install.sh touch neither, and never stop a unit by a wildcard", () => {
		for (const file of [
			"install.sh",
			"update/run.sh",
			"update/rollback.sh",
			"update/recover.sh",
			"update/lib.sh",
		]) {
			for (const line of code(read(file))) {
				if (VERBS.test(line) && UNITS.test(line))
					throw new Error(
						`${file} touches a unit that carries machines or the network: ${line.trim()}`,
					);
				expect(MACHINE_ACTIONS.test(line), `${file}: ${line.trim()}`).toBe(
					false,
				);
				expect(NETWORK_ACTIONS.test(line), `${file}: ${line.trim()}`).toBe(
					false,
				);
				// no `systemctl stop 'neo-*'` or `libvirt*`: the units are named
				expect(
					/systemctl\s+(?:stop|restart)\s+\S*\*/.test(line),
					`${file}: ${line.trim()}`,
				).toBe(false);
			}
		}
	});

	test("an update always skips the bridge and passes the role on", () => {
		const lib = read("update/lib.sh");
		expect(lib).toContain("--skip-bridge");
		expect(lib).toContain("--role worker");
	});

	test("the checks above do catch what they are for", () => {
		for (const bad of [
			"systemctl restart libvirtd.service",
			"systemctl --no-block stop virtqemud",
			"systemctl reload NetworkManager",
		]) {
			expect(VERBS.test(bad) && UNITS.test(bad), bad).toBe(true);
		}
		expect(MACHINE_ACTIONS.test("virsh -c qemu:///system destroy vm1")).toBe(
			true,
		);
		expect(
			MACHINE_ACTIONS.test("virsh -c qemu:///system pool-info --pool x"),
		).toBe(false);
		expect(NETWORK_ACTIONS.test("nmcli connection up uuid")).toBe(true);
		expect(
			NETWORK_ACTIONS.test("nmcli -t -g GENERAL.CONNECTION device show eth0"),
		).toBe(false);
		expect(NETWORK_ACTIONS.test("ip -4 route show default")).toBe(false);
		// what the stages do on an update: neo's own units and sshd's reload are fine
		for (const fine of [
			"systemctl stop neo-helper.service 2>/dev/null || true",
			"systemctl reload ssh.service",
			"systemctl restart polkit.service",
			"systemctl is-active --quiet libvirtd.service",
			"systemctl enable --now --quiet libvirtd.service",
		])
			expect(VERBS.test(fine) && UNITS.test(fine), fine).toBe(false);
	});
});
