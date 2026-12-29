// The first owner's way to the move of the system (docs/system-disk-move.md): the new disk is an SSD that is in use, with a line in /etc/fstab. It is
// emptied by the steps of the docs, and the system moves to it. And what happens with a line that stays. m6 cases W1 to W6.

import assert from "node:assert/strict";
import { join } from "node:path";
import { source } from "./moved.mjs";
import { disk, IMAGES, pause, Vm } from "./vm.mjs";

const TOOLS = "/root/release/neo/install/tools";
const SERIAL = "NEOPROOFSSD";

function host(group, name) {
	const ssd = { id: "ssd", file: disk(`${name}-ssd`, { gib: 80 }), fast: true };
	const old = {
		id: "sys",
		file: disk(`${name}-sys`, { on: join(IMAGES, "plain.qcow2") }),
		fast: true,
	};
	const vm = new Vm(name, { disks: [old, ssd], efi: true, memory: 6144 });
	group.vms.push(vm);
	const tool = (what, answers = [], tools = TOOLS) => {
		const r = vm.ssh(`sudo bash ${tools}/system-move/move.sh ${what} 2>&1`, {
			input: answers.map((a) => `${a}\n`).join(""),
			timeoutS: 1500,
			ok: true,
		});
		group.note(`move.sh ${what}: exit ${r.code}\n${r.out.slice(-2500)}`);
		return r;
	};
	const both = () =>
		`--from /dev/${vm.dev("sys")} --to /dev/${vm.dev("ssd")} --plain`;
	return { vm, old, ssd, tool, both };
}
/** The SSD with a file system, files, and a line in fstab as an owner writes it: no nofail. */
function inUse(vm) {
	vm.sh(`d=/dev/${vm.dev("ssd")}
printf '%s\\n' 'label: gpt' 'type=0FC63DAF-8483-4772-8E79-3D69D8477DE4' | sfdisk -q "$d"; udevadm settle
mkfs.ext4 -q "\${d}1"; mkdir -p /mnt/ssd
echo "UUID=$(blkid -s UUID -o value "\${d}1") /mnt/ssd ext4 defaults,noatime 0 2" >>/etc/fstab
systemctl daemon-reload; mount /mnt/ssd; echo mine >/mnt/ssd/mine`);
}
/** Whether ssh answers after a start; what the console says when it does not. */
function comesUp(vm, group, before = null, limitS = 260) {
	try {
		const s = vm.waitSsh(limitS, before);
		group.note(`ssh after ${s} s`);
		return true;
	} catch {
		const end = vm.consoleEnd(60);
		group.note(`no ssh within ${limitS} s; the console:\n${end}`);
		assert.match(end, /emergency/i, "it ended in emergency mode");
		return false;
	}
}
/** Restarts it; the id of the start that ends. */
const restart = (vm) => {
	const before = vm.bootId();
	vm.ssh("sudo systemctl reboot", { ok: true });
	return before;
};
/** Only with `disks`, from their own boot entries. */
const startWith = (vm, disks) => {
	if (vm.running()) vm.cutPower();
	vm.disks = disks;
	vm.start();
};
const off = (vm) => {
	if (vm.running()) vm.try("systemctl poweroff");
	for (let i = 0; i < 120 && vm.running(); i++) pause(1000);
	if (vm.running()) vm.cutPower();
};

export function movedSsd(group) {
	const { vm, old, ssd, tool, both } = host(group, "moved-ssd");

	group.case(
		"W1",
		"the SSD is in use, with a line in fstab: check names the line and does nothing",
		() => {
			source(vm, group, { plain: true });
			inUse(vm);
			vm.reboot();
			vm.waitNeod();
			assert.equal(vm.sh("cat /mnt/ssd/mine"), "mine");
			const r = tool(`check ${both()}`);
			assert.equal(r.code, 1);
			assert.match(r.out, /lines for the new disk \S+: \/mnt\/ssd \(UUID=/);
			assert.equal(vm.sh("cat /mnt/ssd/mine"), "mine");
			vm.snap("in-use");
		},
	);

	group.case(
		"W2",
		"emptied with the line still in fstab: check refuses, and this server no longer starts",
		() => {
			vm.sh(
				`umount /mnt/ssd; d=/dev/${vm.dev("ssd")}; wipefs -q --all "\${d}1"; wipefs -q --all "$d"`,
			);
			const r = tool(`check ${both()}`);
			assert.equal(r.code, 1);
			assert.match(r.out, /for a disk that is not here: \/mnt\/ssd \(UUID=/);
			assert.equal(comesUp(vm, group, restart(vm)), false);
			vm.back("in-use");
			assert.equal(vm.sh("cat /mnt/ssd/mine"), "mine");
		},
		{ needs: ["W1"] },
	);

	group.case(
		"W3",
		"emptied by the steps of the docs: the server starts without it, and check is content",
		() => {
			// docs/system-disk-move.md, "Empty the new disk", as written there
			const run = (command) => {
				const r = vm.ssh(command, { ok: true });
				group.note(`$ ${command}\n${r.out}${r.err}`.trimEnd());
				assert.equal(r.code, 0, command);
				return r.out;
			};
			assert.match(
				run("lsblk -o NAME,SIZE,SERIAL,FSTYPE,UUID,MOUNTPOINTS"),
				new RegExp(SERIAL),
			);
			run("sudo umount /mnt/ssd");
			run("sudo cp /etc/fstab /etc/fstab.before-the-move");
			run("sudo sed -i '\\#[[:space:]]/mnt/ssd[[:space:]]#s/^/# /' /etc/fstab");
			assert.match(run("grep /mnt/ssd /etc/fstab"), /^# UUID=/);
			run("sudo systemctl daemon-reload");
			const s = vm.reboot();
			group.note(`ssh after the restart: ${s} s`);
			vm.waitNeod();
			// the name may be another one after a restart
			const d = `/dev/${vm.dev("ssd")}`;
			assert.match(
				run(`lsblk -o NAME,SERIAL,MOUNTPOINTS ${d}`),
				new RegExp(SERIAL),
			);
			run(`sudo wipefs --all ${d}1`);
			run(`sudo wipefs --all ${d}`);
			assert.doesNotMatch(run(`lsblk -f ${d}`), /ext4|└/);
			const r = tool(`check ${both()}`);
			assert.equal(r.code, 0, "check");
		},
		{ needs: ["W2"] },
	);

	group.case(
		"W4",
		"the system moves there, not encrypted, and starts; so does the old disk alone",
		() => {
			for (const [what, answers] of [
				[`prepare ${both()}`, [SERIAL]],
				["copy", []],
				["cutover", ["stop neod and move"]],
			])
				assert.equal(tool(what, answers).code, 0, what);
			off(vm);
			vm.start();
			assert.equal(comesUp(vm, group), true);
			vm.waitNeod();
			const root = () => vm.sh("lsblk -no PKNAME $(findmnt -no SOURCE /)");
			assert.equal(root(), vm.dev("ssd"));
			assert.equal(tool("finish", ["finish the move"]).code, 0, "finish");
			vm.reboot();
			vm.waitNeod();
			assert.equal(root(), vm.dev("ssd"));
			off(vm);
			startWith(vm, [old]);
			assert.equal(comesUp(vm, group), true, "the old disk alone starts");
			assert.equal(root(), vm.dev("sys"));
			off(vm);
			startWith(vm, [old, ssd]);
			assert.equal(comesUp(vm, group), true, "both");
			group.note(
				`with both disks: / is on ${root()} (${vm.sh("lsblk -dno SERIAL /dev/$(lsblk -no PKNAME $(findmnt -no SOURCE /))")})`,
			);
		},
		{ needs: ["W3"] },
	);
}

export function movedTrap(group) {
	const { vm, old, ssd, tool, both } = host(group, "moved-trap");
	const LET = "/root/old-neo/install/tools";

	group.case(
		"W5",
		"as it was before the check: the line goes over, and the new system does not start",
		() => {
			source(vm, group, { plain: true });
			inUse(vm);
			vm.sh(
				`umount /mnt/ssd; d=/dev/${vm.dev("ssd")}; wipefs -q --all "\${d}1"; wipefs -q --all "$d"
cp -al /root/release/neo /root/old-neo; sed -i 's/^\\tchk_fstab_references "$from" "$to"$/\\t:/' ${LET}/system-move/checks.sh; ! grep -q '^.chk_fstab_references "' ${LET}/system-move/checks.sh`,
			);
			for (const [what, answers] of [
				[`check ${both()}`, []],
				[`prepare ${both()}`, [SERIAL]],
				["copy", []],
				["cutover", ["stop neod and move"]],
			])
				assert.equal(tool(what, answers, LET).code, 0, what);
			off(vm);
			vm.start();
			assert.equal(comesUp(vm, group), false, "the new system hangs");
		},
	);
	group.case(
		"W6",
		"the old disk with that line, after the cut-over",
		() => {
			startWith(vm, [old]);
			const alone = comesUp(vm, group);
			startWith(vm, [old, ssd]);
			const both = comesUp(vm, group);
			group.note(
				`the old disk alone starts: ${alone}; with both disks: ${both}`,
			);
			assert.equal(
				alone,
				false,
				"the way back hangs too, as the review read it",
			);
		},
		{ needs: ["W5"] },
	);
}
