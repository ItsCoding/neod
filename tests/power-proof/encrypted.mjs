// A server whose system disk neod itself encrypted (docs/encrypted-state.md): after a restart or a switch-off from the page it waits for its password
// on the unlock page, which has the panel's own address, so the open page has to become it by itself.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { backupShare } from "./busy.mjs";
import { eventually, Panel } from "./panel.mjs";
import { starts, switchedOff } from "./restart.mjs";
import { disk, IMAGES, PAGE_PORT, PANEL, pause, ROOT, Vm } from "./vm.mjs";

const PASSWORD = "a disk password for the proof";
const MOVE = "/root/release/neo/install/tools/system-move/move.sh";

/** Sends the disk password to the unlock page when it answers, without a browser. */
function unlockByCurl() {
	const at = `https://${PANEL}:${PAGE_PORT}`;
	spawnSync(
		"curl",
		[
			...["-sk", "--max-time", "120", "-X", "POST", `${at}/unlock`],
			...["--resolve", `${PANEL}:${PAGE_PORT}:127.0.0.1`],
			...["-H", "content-type: application/json", "-H", `Origin: ${at}`],
			...["--data-binary", "@-"],
		],
		{ encoding: "utf8", input: JSON.stringify({ password: PASSWORD }) },
	);
}

/** The plain image as a system neod's tool can move: UEFI with a boot entry, UUIDs, the unlock environment, a repository on a share. */
function source(vm, group) {
	vm.start();
	vm.waitSsh(300);
	vm.waitNeod();
	vm.sh(
		`export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq cryptsetup-bin efibootmgr dosfstools grub-efi-amd64-bin gdisk parted >/dev/null; apt-get clean
root="$(findmnt -no SOURCE /)"; esp="$(findmnt -no SOURCE /boot/efi)"
printf 'UUID=%s / ext4 defaults,errors=remount-ro 0 1\\nUUID=%s /boot/efi vfat umask=0077 0 1\\n' "$(blkid -s UUID -o value "$root")" "$(blkid -s UUID -o value "$esp")" >/etc/fstab
printf 'GRUB_DISABLE_LINUX_UUID=false\\nGRUB_DISABLE_LINUX_PARTUUID=true\\n' >/etc/default/grub.d/99-proof.cfg
grub-install --target=x86_64-efi --efi-directory=/boot/efi --bootloader-id=debian 2>&1 | tail -n 1
update-grub 2>&1 | tail -n 1; systemctl daemon-reload`,
		{ timeoutS: 400 },
	);
	vm.reboot();
	vm.waitNeod();
	vm.put(
		join(ROOT, "install/tools/state-lock/qemu/guest/fake-cert.sh"),
		"/root/proof/fake-cert.sh",
	);
	group.note(
		vm.sh(
			`if [ -s /etc/neo/unlock-tls/cert.pem ]; then echo "neod has put the panel's certificate there"; else bash /root/proof/fake-cert.sh ${PANEL}; fi
neo-preboot prepare --tailscale off`,
			{ timeoutS: 400 },
		),
	);
	// the preparation has started neod again
	vm.waitNeod();
	backupShare(vm);
}

export async function encrypted(group) {
	const target = {
		id: "new",
		file: disk("encrypted-new", { gib: 80 }),
		fast: true,
	};
	const vm = new Vm("encrypted", {
		disks: [
			{
				id: "sys",
				file: disk("encrypted-old", { on: join(IMAGES, "plain.qcow2") }),
				fast: true,
			},
			target,
		],
		efi: true,
		page: PAGE_PORT,
	});
	group.vms.push(vm);
	const tool = (what, answers = []) => {
		// what it says goes to a file too, for progress.mjs
		const r = vm.ssh(
			`sudo bash -c 'set -o pipefail; bash ${MOVE} ${what} 2>&1 | tee /run/proof-progress.log'`,
			{
				input: answers.map((a) => `${a}\n`).join(""),
				timeoutS: 1500,
				ok: true,
			},
		);
		group.note(
			`move.sh ${what}: exit ${r.code}\n${`${r.out}${r.err}`.replaceAll(PASSWORD, "(password)").slice(-2500)}`,
		);
		assert.equal(r.code, 0, `move.sh ${what}`);
	};
	/** The server is up again, as itself: another start, from the encrypted disk. */
	const isBack = (boot) => {
		vm.waitSsh(400, boot);
		vm.waitNeod();
		assert.equal(vm.sh("findmnt -no SOURCE /"), "/dev/mapper/neo-root");
	};

	await group.case(
		"E0",
		"the system is moved to an encrypted disk by neod's own tool",
		async () => {
			source(vm, group);
			const from = `/dev/${vm.dev("sys")}`;
			const to = `/dev/${vm.dev("new")}`;
			tool(`check --from ${from} --to ${to} --encrypted`);
			tool(`prepare --from ${from} --to ${to} --encrypted`, [
				"NEOPROOFNEW",
				"encrypt the new disk",
				PASSWORD,
				PASSWORD,
			]);
			tool("copy", [PASSWORD]);
			tool("cutover", [PASSWORD, "stop neod and move"]);
			if (vm.running()) vm.try("systemctl poweroff");
			for (let i = 0; i < 120 && vm.running(); i++) pause(1000);
			if (vm.running()) vm.cutPower();
			// asked at every look for ssh (waitSsh)
			vm.unlock = unlockByCurl;
			vm.start();
			vm.waitSsh(600);
			vm.waitNeod();
			vm.unlock = undefined;
			tool("finish", ["finish the move"]);
			vm.off();
			vm.disks = [target];
			vm.unlock = unlockByCurl;
			vm.start();
			isBack(null);
			// from here on only the cases type the password
			vm.unlock = undefined;
		},
		{ limitS: 45 * 60 },
	);

	let panel;
	await group.case(
		"E1",
		"restart from the page: the page becomes the unlock page, takes the password, and neod is back",
		async () => {
			panel = await Panel.open(vm, group);
			const boot = vm.bootId();
			await panel.power();
			const dialog = await panel.ask();
			const text = await dialog.innerText();
			group.note(text);
			assert.match(
				text,
				/After that neod is back only when the password of the system disk has been typed\./,
			);
			const from = Date.now();
			await panel.order(dialog);
			const cover = await panel.cover();
			assert.match(await cover.innerText(), /then waits for its password/);
			await panel.unlock(PASSWORD);
			const asked = Math.round((Date.now() - from) / 1000);
			isBack(boot);
			// the unlock page opens neod again by itself
			await panel.opened();
			group.note(
				`unlock page after ${asked} s, neod's page after ${Math.round((Date.now() - from) / 1000)} s`,
			);
		},
		{ needs: ["E0"], limitS: 900 },
	);

	await group.case(
		"E2",
		"switched off from the page: at the next start the same page asks for the password",
		async () => {
			const boot = vm.bootId();
			const was = starts(vm);
			await panel.power();
			const dialog = await panel.ask("Shut down");
			group.note(await dialog.innerText());
			await panel.order(dialog, "Shut down");
			await panel.cover();
			await switchedOff(vm);
			vm.start();
			await panel.unlock(PASSWORD);
			isBack(boot);
			await panel.opened();
			assert.equal(starts(vm), was + 1);
		},
		{ needs: ["E1"], limitS: 900 },
	);

	await group.case(
		"E3",
		"restart from the plain address: the cover names the unlock page, and goes when neod is back",
		async () => {
			const plain = await Panel.open(vm, group, { plain: true });
			const boot = vm.bootId();
			await plain.power();
			await plain.order(await plain.ask());
			const cover = await plain.cover();
			const link = cover.getByRole("link", { name: "Open the unlock page" });
			await link.waitFor({ timeout: 120_000 });
			group.note(await cover.innerText());
			assert.equal(new URL(await link.getAttribute("href")).hostname, PANEL);
			await eventually(
				"the server is on its way down",
				() => vm.bootId() !== boot,
				300,
				1000,
			);
			vm.unlock = unlockByCurl;
			isBack(boot);
			vm.unlock = undefined;
			plain.tunnel();
			await plain.here(300);
		},
		{ needs: ["E1"], limitS: 900 },
	);
}
