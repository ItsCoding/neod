// A plain server: a service is restarted, the server is restarted and switched off from the page, a machine is shut down cleanly first.

import assert from "node:assert/strict";
import { join } from "node:path";
import { eventually, Panel } from "./panel.mjs";
import { disk, IMAGES, PAGE_PORT, Vm } from "./vm.mjs";

const MACHINE = "/var/lib/libvirt/images/neo-vms/proof.qcow2";
const LOG = "/var/log/libvirt/qemu/proof.log";

/** The plain image, started, with neod answering. */
export function plainVm(name, group, options = {}) {
	const vm = new Vm(name, {
		disks: [
			{ id: "sys", file: disk(name, { on: join(IMAGES, "plain.qcow2") }) },
		],
		page: PAGE_PORT,
		...options,
	});
	group.vms.push(vm);
	vm.start();
	vm.waitSsh(300);
	vm.waitNeod();
	return vm;
}

/** An emulated machine that counts its own starts and powers off when it is asked to. */
export function makeMachine(vm) {
	vm.sh(
		`mkdir -p "$(dirname ${MACHINE})"; bash /root/proof/make-machine.sh proof ${MACHINE}; virsh -q autostart proof; virsh -q start proof`,
		{ timeoutS: 400 },
	);
	machineIsUp(vm, 1);
}

/** Its start number, once it writes the time to its disk, which it does after it listens to the power button. */
export function machineIsUp(vm, starts) {
	const sector = (at) =>
		`qemu-img convert -U -O raw --image-opts driver=raw,offset=${at * 512},size=512,file.driver=qcow2,file.file.filename=${MACHINE} /run/proof-sector; tr -d '\\0' </run/proof-sector`;
	vm.until(
		`the machine runs for the ${starts}. time`,
		`virsh domstate proof | grep -q running
[ "$(${sector(2048)})" = ${starts} ]
a="$(${sector(4096)})"; sleep 3; b="$(${sector(4096)})"; [ -n "$b" ] && [ "$a" != "$b" ]`,
		300,
		2000,
	);
}

/** How often the machine ended by itself, and how often it was switched off. */
export const machineEnds = (vm) => ({
	clean: Number(vm.sh(`grep -c 'reason=shutdown' ${LOG} || true`)),
	hard: Number(vm.sh(`grep -c 'reason=destroyed' ${LOG} || true`)),
});

/** How many starts of the server its journal knows. */
export const starts = (vm) =>
	Number(vm.sh("journalctl --list-boots --no-pager -q | wc -l"));

/** Waits until QEMU is gone, as it is when the guest has switched itself off. */
export async function switchedOff(vm, limitS = 400) {
	await eventually(
		`${vm.name} switched itself off`,
		() => !vm.running(),
		limitS,
	);
}

export async function restart(group) {
	const vm = plainVm("restart", group);
	const panel = await Panel.open(vm, group);

	const services = [
		["P1", "HTTPS gateway (Caddy)", "neo-caddy.service"],
		["P2", "Root helper", "neo-helper.service"],
		["P3", "neod", "neo.service"],
	];
	for (const [id, label, unit] of services)
		await group.case(id, `${label} is restarted from its row`, async () => {
			// one that was started a moment ago is not restarted
			vm.until(
				`${unit} has run for two minutes`,
				`[ $(($(cut -d. -f1 /proc/uptime) - $(systemctl show ${unit} -p ActiveEnterTimestampMonotonic --value) / 1000000)) -gt 120 ]`,
				180,
			);
			const run = () => vm.sh(`systemctl show ${unit} -p InvocationID --value`);
			const old = run();
			const boot = vm.bootId();
			await panel.power();
			const row = panel.settings.getByRole("listitem", {
				name: label,
				exact: true,
			});
			await row.getByRole("button", { name: `Restart ${label}` }).click();
			await panel.page
				.getByRole("dialog", { name: `Restart ${label}?` })
				.getByRole("button", { name: "Restart", exact: true })
				.click();
			await eventually(
				`${unit} is a new one`,
				() => {
					const now = vm.try(
						`systemctl is-active -q ${unit}; systemctl show ${unit} -p InvocationID --value`,
					);
					return now.code === 0 && now.out.trim() !== old;
				},
				120,
				1000,
			);
			vm.waitNeod();
			// the same page, not loaded again by the test: it has to find its way back
			await row
				.getByText("Running", { exact: true })
				.waitFor({ timeout: 90_000 });
			group.note(`the row says: ${await row.innerText()}`);
			assert.equal(vm.bootId(), boot);
			await panel.power();
		});

	await group.case(
		"P4",
		"the server restarts from the page, its machine is shut down cleanly first and starts again",
		async () => {
			makeMachine(vm);
			const before = machineEnds(vm);
			const boot = vm.bootId();
			await panel.power();
			const dialog = await panel.ask();
			const text = await dialog.innerText();
			group.note(text);
			assert.match(text, /1 machine is shut down first: proof/);
			assert.match(text, /neod is back in about 2 minutes/);
			const from = Date.now();
			const { name, said } = await panel.order(dialog);
			assert.ok(said.includes(`Restart ${name}`), said);
			const cover = await panel.cover();
			assert.match(await cover.innerText(), /is restarting/);
			const told = Date.now();
			vm.waitSsh(400, boot);
			// nobody loads the page again: the cover goes by itself
			await panel.here(300);
			assert.equal(await panel.page.locator(".pw-cover").count(), 0);
			group.note(
				`cover after ${Math.round((told - from) / 1000)} s, page back after ${Math.round((Date.now() - from) / 1000)} s`,
			);
			assert.notEqual(vm.bootId(), boot);
			machineIsUp(vm, 2);
			assert.deepEqual(machineEnds(vm), {
				clean: before.clean + 1,
				hard: before.hard,
			});
		},
	);

	await group.case(
		"P5",
		"Logs & audit names the restart, and the log of the start before can be chosen",
		async () => {
			await panel.page.goto(`${panel.at}/settings/logs`);
			const list = panel.settings.getByRole("list", { name: "Who did what" });
			await list
				.getByText("Asked for a restart")
				.first()
				.waitFor({ timeout: 60_000 });
			group.note((await list.innerText()).slice(0, 1500));
			const card = panel.settings.locator(".lg-card").first();
			await card.getByLabel("From", { exact: true }).selectOption("all");
			await card.getByLabel("How serious").selectOption("7");
			// refused by the browser while neod does not know of a start before
			await card.getByLabel("Time").selectOption("previous");
			// what this server's own systemd says last: only the start that was ended has it
			await card.getByLabel("Search").fill("Shutting down.");
			await card.getByRole("button", { name: "Search" }).click();
			await card
				.getByRole("list", { name: "System log" })
				.getByText("Shutting down.")
				.first()
				.waitFor({ timeout: 60_000 });
		},
		{ needs: ["P4"] },
	);

	await group.case(
		"P6",
		"the server is switched off from the page and comes back when it is switched on",
		async () => {
			const before = machineEnds(vm);
			const was = starts(vm);
			await panel.power();
			const dialog = await panel.ask("Shut down");
			group.note(await dialog.innerText());
			const { said, name } = await panel.order(dialog, "Shut down");
			assert.ok(said.includes(`Shut down ${name}`), said);
			const cover = await panel.cover();
			await switchedOff(vm);
			await cover.getByText(`${name} is off`).waitFor({ timeout: 120_000 });
			vm.start();
			vm.waitSsh(400);
			vm.waitNeod();
			await panel.here(300);
			machineIsUp(vm, 3);
			assert.deepEqual(machineEnds(vm), {
				clean: before.clean + 1,
				hard: before.hard,
			});
			// a restart more, which nobody asked for, would show here
			assert.equal(starts(vm), was + 1);
		},
		{ needs: ["P4"] },
	);
}
