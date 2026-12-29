// A server that is at work: a restart ends a backup cleanly, and is refused while packages are being installed.

import assert from "node:assert/strict";
import { Panel } from "./panel.mjs";
import { machineEnds, machineIsUp, makeMachine, plainVm } from "./restart.mjs";

const APP = "proofapp";
const PACKAGE = "/usr/local/lib/neo-proof/slow.deb";

/** A backup repository on a network share: one this machine exports to itself. */
export function backupShare(vm) {
	vm.sh(`mkdir -p /srv/proof-export; chmod 0777 /srv/proof-export
echo '/srv/proof-export 10.0.2.15(rw,sync,no_root_squash,no_subtree_check)' >/etc/exports
systemctl enable --now nfs-server; exportfs -ra`);
	vm.neod("mutate", "storage.mounts.add", {
		spec: {
			name: "proofshare",
			server: "10.0.2.15",
			export: "/srv/proof-export",
			version: "4.2",
			readOnly: false,
		},
		purposes: ["backups"],
	});
	vm.sh("findmnt -t nfs4 /mnt/neo/proofshare");
	vm.neod("mutate", "backups.docker.update", {
		target: { mount: "proofshare", folder: "neo-backups/docker" },
	});
	vm.neod("mutate", "backups.docker.initRepository", {});
}

const backUp = (vm) =>
	vm.neod("mutate", "backups.docker.runNow", { stack: APP, opId: "auto" })
		.jobId;

export async function busy(group) {
	const vm = plainVm("busy", group);
	const panel = await Panel.open(vm, group);
	const container = `docker ps -q --filter label=com.docker.compose.project=${APP}`;

	await group.case(
		"B1",
		"a restart while a backup runs: the backup is ended cleanly and works again afterwards",
		async () => {
			backupShare(vm);
			vm.neod("mutate", "stacks.create", {
				opId: "auto",
				name: APP,
				source: { kind: "inline" },
				compose: `services:
  app:
    image: busybox:1.37
    command: ["sleep", "1000000"]
    init: true
    restart: unless-stopped
    volumes: ["data:/data"]
volumes:
  data: {}
`,
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
			});
			const { jobId } = vm.neod("mutate", "stacks.deploy", {
				name: APP,
				opId: "auto",
				acknowledge: [],
			});
			const deployed = vm.neod("job", jobId);
			assert.equal(deployed.state, "succeeded", JSON.stringify(deployed));
			// random bytes, so that restic has minutes of work
			vm.sh(
				`docker exec "$(${container})" dd if=/dev/urandom of=/data/much bs=1M count=6000 2>/dev/null; sync`,
				{ timeoutS: 400 },
			);

			const boot = vm.bootId();
			await panel.power();
			const job = backUp(vm);
			vm.until(
				"restic reads the volume",
				"pgrep -f '^([^ ]*/)?restic .* backup ' >/dev/null",
				90,
				500,
			);
			const dialog = await panel.ask();
			// the dialog may begin with what the page knew a moment ago, and asks at once
			await dialog
				.getByText(/Ended cleanly first: /)
				.waitFor({ timeout: 10_000 });
			group.note(await dialog.innerText());
			assert.equal(vm.neod("query", "jobs.get", { id: job }).state, "running");
			await panel.order(dialog);
			await panel.cover();
			vm.waitSsh(600, boot);
			vm.waitNeod();
			await panel.here(300);

			const ended = vm.neod("query", "jobs.get", { id: job });
			group.note(`the backup: ${ended.state} ${ended.message ?? ""}`);
			assert.equal(ended.state, "cancelled");
			vm.until("the app runs again", `[ -n "$(${container})" ]`, 180);
			const again = vm.neod("job", backUp(vm), "1500");
			group.note(again.log.slice(-15).join("\n"));
			assert.equal(again.state, "succeeded", JSON.stringify(again.message));
		},
		{ limitS: 1200 },
	);

	await group.case(
		"B2",
		"a restart is not offered while neod's own package run is on",
		async () => {
			vm.sh(
				`d="$(mktemp -d)"; mkdir "$d/DEBIAN"
printf 'Package: proof-slow\\nVersion: 1\\nArchitecture: all\\nMaintainer: proof <proof@example.com>\\nDescription: takes its time\\n' >"$d/DEBIAN/control"
printf '#!/bin/sh\\nsleep 200\\n' >"$d/DEBIAN/postinst"; chmod 0755 "$d/DEBIAN/postinst"
dpkg-deb --root-owner-group -b "$d" ${PACKAGE} >/dev/null
# neod's own unit for its updates, with this package for its list
mkdir -p /run/systemd/system/neo-apt-upgrade-list.service.d
printf '[Unit]\\nConditionPathExists=\\n[Service]\\nExecStart=\\nExecStart=/usr/bin/apt-get install -y %s\\n' ${PACKAGE} >/run/systemd/system/neo-apt-upgrade-list.service.d/proof.conf
systemctl daemon-reload; systemctl start --no-block neo-apt-upgrade-list`,
			);
			slowPackageIsOn(vm);
			const boot = vm.bootId();
			await panel.power();
			const dialog = await panel.ask();
			const text = await dialog.innerText();
			group.note(text);
			assert.match(text, /It cannot be restarted now/);
			assert.match(text, /Wait until it is over/);
			const field = dialog.getByLabel(/^Type .+ to confirm$/);
			if (await field.count()) await field.fill("neo-host");
			assert.notEqual(
				await dialog
					.getByRole("button", { name: "Restart", exact: true })
					.getAttribute("aria-disabled"),
				null,
			);
			slowPackageIsDone(vm);
			assert.equal(vm.bootId(), boot);
			await panel.power();
			const later = await (await panel.ask()).innerText();
			assert.doesNotMatch(later, /It cannot be restarted now/);
		},
		{ limitS: 900 },
	);

	await group.case(
		"B3",
		"a package run typed in a terminal stops the restart too, and the machine runs again",
		async () => {
			makeMachine(vm);
			vm.sh("dpkg --purge proof-slow >/dev/null");
			vm.begin(`apt-get install -y ${PACKAGE}`);
			slowPackageIsOn(vm);
			const boot = vm.bootId();
			await panel.power();
			await panel.order(await panel.ask());
			await panel.page
				.getByText(/Packages are being installed/)
				.first()
				.waitFor({ timeout: 100_000 });
			const run = panel.page.getByRole("dialog", { name: /^Restart of / });
			if (await run.count()) group.note(await run.innerText());
			assert.notEqual(vm.sh("systemctl is-system-running || true"), "stopping");
			// it had been shut down for the restart, or it was left alone: it runs either way
			const { clean, hard } = machineEnds(vm);
			assert.equal(hard, 0);
			machineIsUp(vm, clean + 1);
			assert.match(vm.ended(300), /^exit 0/);
			assert.equal(vm.bootId(), boot);
			assert.equal(vm.sh("dpkg --audit"), "");
		},
		{ needs: ["B2"], limitS: 1200 },
	);
}

const slowPackageIsOn = (vm) =>
	vm.until(
		"the package's own script runs",
		"pgrep -f 'proof-slow.postinst' >/dev/null",
		60,
		500,
	);
const slowPackageIsDone = (vm) =>
	vm.until(
		"the package is installed",
		"dpkg -s proof-slow | grep -q '^Status: install ok installed'",
		300,
	);
