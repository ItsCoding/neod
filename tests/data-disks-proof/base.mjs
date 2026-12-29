// Builds the images every group of the proof starts from: Debian 13 with neod installed from this commit's release, the owner set up and the
// container images fetched (plain.qcow2), and the same system on an encrypted disk (encrypted.qcow2).
//   node tests/data-disks-proof/base.mjs plain <release tarball>
//   node tests/data-disks-proof/base.mjs encrypted          from plain.qcow2
//
// encrypted.qcow2 is NOT made by neod's own tool: a copy of the system on a LUKS volume that is open as `neo-root` (the name neod goes
// by), with its key in the initramfs, so that it starts without anybody at the lock page. What the data disks see of it is the same.

import {
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	disk,
	HERE,
	IMAGES,
	local,
	OWNER_PASSWORD,
	ROOT,
	Vm,
	WORK,
} from "./vm.mjs";

const step = (what, work) => {
	const from = Date.now();
	console.log(`==> ${what}`);
	work();
	console.log(`    ${Math.round((Date.now() - from) / 1000)} s`);
};

const keep = (from, to) =>
	step(`keep ${to}`, () => {
		const kept = join(IMAGES, to);
		local(
			"qemu-img",
			[
				...["convert", "-c", "-O", "qcow2", "-o", "compression_type=zstd"],
				...["-m", "8", "-W", from, `${kept}.part`],
			],
			{ timeoutS: 1200 },
		);
		renameSync(`${kept}.part`, kept);
		console.log(local("du", ["-h", kept]));
	});

function plain() {
	const TARBALL = process.argv[3];
	if (!TARBALL || !existsSync(TARBALL))
		throw new Error("which release tarball?");

	// The dated build tests/apparmor-proof/run.sh is pinned to.
	const pinned = readFileSync(
		join(ROOT, "tests/apparmor-proof/run.sh"),
		"utf8",
	);
	const IMAGE_URL = /^IMAGE_URL="(.+)"$/m.exec(pinned)[1];
	const IMAGE_SHA512 = /^IMAGE_SHA512="(.+)"$/m.exec(pinned)[1];

	const cloud = join(WORK, "debian.qcow2");
	step("Debian 13", () => {
		local("curl", ["-fsSL", "--retry", "3", "-o", cloud, IMAGE_URL]);
		local("sha512sum", ["-c", "--quiet", "-"], {
			input: `${IMAGE_SHA512}  ${cloud}\n`,
		});
	});

	const key = join(IMAGES, "ssh_key");
	const seed = join(WORK, "seed.iso");
	rmSync(key, { force: true });
	local("ssh-keygen", [
		"-q",
		"-t",
		"ed25519",
		"-N",
		"",
		"-C",
		"proof",
		"-f",
		key,
	]);
	writeFileSync(
		join(WORK, "meta-data"),
		"instance-id: proof\nlocal-hostname: neo-host\n",
	);
	writeFileSync(
		join(WORK, "user-data"),
		`#cloud-config
users:
  - name: user
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys:
      - ${readFileSync(`${key}.pub`, "utf8").trim()}
ssh_pwauth: false
package_update: false
`,
	);
	local("cloud-localds", [
		seed,
		join(WORK, "user-data"),
		join(WORK, "meta-data"),
	]);

	const system = disk("system", { on: cloud, gib: 24 });
	const vm = new Vm("base", { disks: [{ id: "sys", file: system }], seed });

	step("first start", () => {
		vm.start();
		vm.waitSsh(300);
		vm.sh("cloud-init status --wait >/dev/null || true");
	});
	step("packages of the proof", () =>
		vm.sh(
			`export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq attr acl jq sqlite3 gdisk parted psmisc nfs-kernel-server >/dev/null
systemctl disable --now nfs-server >/dev/null 2>&1 || true
touch /etc/cloud/cloud-init.disabled
# the console says what the start waits for
sed -i 's/^GRUB_CMDLINE_LINUX=.*/GRUB_CMDLINE_LINUX="console=tty0 console=ttyS0,115200"/' /etc/default/grub
update-grub 2>/dev/null
mkdir -p /etc/systemd/journald.conf.d && printf '[Journal]\\nStorage=persistent\\n' >/etc/systemd/journald.conf.d/proof.conf`,
			{ timeoutS: 600 },
		),
	);
	step("neod's release", () => {
		local("scp", [
			...["-q", "-i", key, "-P", String(vm.port)],
			...[
				"-o",
				"StrictHostKeyChecking=no",
				"-o",
				"UserKnownHostsFile=/dev/null",
			],
			TARBALL,
			"user@127.0.0.1:neod.tar.gz",
		]);
		vm.sh(
			`mkdir -p /root/release && tar -xzf /home/user/neod.tar.gz -C /root/release && rm /home/user/neod.tar.gz
cd /root/release/neo
bash install/install.sh --allow-tcg --no-tailscale --no-cloudflared --no-virtio-win --skip-bridge --skip-gateway --no-netflows --login-user user --yes >/root/install.log 2>&1 </dev/null || { tail -n 60 /root/install.log; exit 1; }
tail -n 5 /root/install.log`,
			{ timeoutS: 1500 },
		);
		vm.waitNeod();
	});
	step("the owner", () => {
		vm.put(
			join(ROOT, "install/tools/state-lock/qemu/guest/neoapi.mjs"),
			"/root/proof/neoapi.mjs",
		);
		vm.put(join(HERE, "guest/neod.mjs"), "/root/proof/neod.mjs");
		console.log(
			vm.sh(
				`token="$(neo setup-token 2>&1 | grep -Eo '[A-Za-z0-9_-]{32,}' | tail -n 1)"
/opt/neo/node/bin/node /root/proof/neoapi.mjs setup "$token" '${OWNER_PASSWORD}'`,
			),
		);
	});
	step("container images", () =>
		vm.sh(
			`for i in busybox:1.37 debian:trixie-slim postgres:17-alpine; do docker pull -q "$i" || { sleep 20; docker pull -q "$i"; }; done
docker version --format 'Docker {{.Server.Version}}'; containerd --version; docker compose version; cryptsetup --version || true; rsync --version | head -n 1; virsh --version`,
			{ timeoutS: 600 },
		),
	);
	console.log(
		vm.sh(
			"docker info 2>/dev/null | grep -i 'storage\\|driver-type\\|version' ; systemctl --failed --no-legend; uname -r",
		),
	);
	vm.off();
	keep(system, "plain.qcow2");
}

function encrypted() {
	step("the encrypted copy", () => {
		const encrypted = disk("encrypted", { gib: 24 });
		const vm = new Vm("copying", {
			disks: [
				{
					id: "sys",
					file: disk("source", { on: join(IMAGES, "plain.qcow2") }),
				},
			],
		});
		vm.start();
		vm.waitSsh(300);
		vm.plug({ id: "enc", file: encrypted });
		const dev = vm.dev("enc");
		vm.sh(
			"systemctl stop neo docker.socket docker containerd libvirtd 2>/dev/null || true; sync",
		);
		console.log(
			vm.sh(
				`export DEBIAN_FRONTEND=noninteractive
apt-get install -y -qq cryptsetup cryptsetup-initramfs >/dev/null
d=/dev/${dev}
printf '%s\\n' 'label: gpt' 'size=2M, type=21686148-6449-6E6F-744E-656564454649' 'size=1G, type=0FC63DAF-8483-4772-8E79-3D69D8477DE4' 'type=CA7D7CCB-63ED-4C53-861C-1742536059CC' | sfdisk -q "$d"
partprobe "$d" || true
for i in $(seq 50); do udevadm settle; [ -b "\${d}3" ] && break; sleep 0.2; done
lsblk "$d"
mkfs.ext4 -q "\${d}2"
mkdir -p /etc/proof-root && chmod 0700 /etc/proof-root
head -c 64 /dev/urandom >/etc/proof-root/root.key && chmod 0400 /etc/proof-root/root.key
cryptsetup luksFormat --batch-mode --type luks2 --pbkdf pbkdf2 --pbkdf-force-iterations 1000 --key-file /etc/proof-root/root.key "\${d}3"
printf '%s' '${OWNER_PASSWORD}' | cryptsetup luksAddKey --batch-mode --key-file /etc/proof-root/root.key --pbkdf pbkdf2 --pbkdf-force-iterations 1000 -- "\${d}3" -
cryptsetup open --type luks2 --key-file /etc/proof-root/root.key "\${d}3" neo-root
mkfs.ext4 -q /dev/mapper/neo-root
t=/mnt/enc; mkdir -p $t; mount /dev/mapper/neo-root $t; mkdir $t/boot; mount "\${d}2" $t/boot
rsync -aHAXSx --numeric-ids --exclude=/mnt/enc / $t/
rsync -aHAXSx --numeric-ids /boot/ $t/boot/ --exclude=/efi
# rsync does not carry it; neod's own move sets it again too (system-move/cutover.sh)
chattr +i $t/srv/disks/disk*
cp -a /etc/proof-root $t/etc/
cat >$t/etc/fstab <<EOT
/dev/mapper/neo-root / ext4 defaults,errors=remount-ro 0 1
UUID=$(blkid -s UUID -o value "\${d}2") /boot ext4 defaults 0 2
EOT
echo "neo-root UUID=$(blkid -s UUID -o value "\${d}3") /etc/proof-root/root.key luks,discard,initramfs" >$t/etc/crypttab
echo 'KEYFILE_PATTERN="/etc/proof-root/*.key"' >>$t/etc/cryptsetup-initramfs/conf-hook
echo 'UMASK=0077' >>$t/etc/initramfs-tools/initramfs.conf
# the cloud image names its root by the id of its partition, which a mapper has not: the kernel's line would say root=PARTUUID= and nothing
printf 'GRUB_DISABLE_LINUX_PARTUUID=true\\nGRUB_CMDLINE_LINUX="root=/dev/mapper/neo-root"\\n' >$t/etc/default/grub.d/99-proof.cfg
for m in dev proc sys run; do mount --rbind /$m $t/$m; mount --make-rslave $t/$m; done
chroot $t update-initramfs -u -k all 2>&1 | tail -n 3
chroot $t grub-install --target=i386-pc "$d" 2>&1 | tail -n 2
chroot $t update-grub 2>&1 | tail -n 2
grep -m 1 'vmlinuz.*root=' $t/boot/grub/grub.cfg
for m in run sys proc dev; do umount -R -l $t/$m; done
umount $t/boot $t
sync
# a service with a view of its own of the mounts may still hold it: the shutdown that follows lets go of it
cryptsetup close neo-root || true`,
				{ timeoutS: 900 },
			),
		);
		vm.off();
		const copy = new Vm("encrypted-base", {
			disks: [{ id: "sys", file: encrypted }],
		});
		copy.start();
		copy.waitSsh(300);
		copy.waitNeod();
		console.log(
			copy.sh(
				"findmnt -no SOURCE,FSTYPE /; dmsetup info -c --noheadings; systemctl --failed --no-legend",
			),
		);
		if (copy.sh("findmnt -no SOURCE /") !== "/dev/mapper/neo-root")
			throw new Error("the copy did not start from its encrypted disk");
		copy.sh("until docker info >/dev/null 2>&1; do sleep 1; done", {
			timeoutS: 120,
		});
		copy.off();
	});
	keep(join(WORK, "encrypted.qcow2"), "encrypted.qcow2");
}

({ plain, encrypted })[process.argv[2]]();
