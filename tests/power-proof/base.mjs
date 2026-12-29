// Builds the image every group of the proof starts from: Debian 13 with neod installed from this commit's release, the owner set up, and the panel at
// https://neo.lab.example.test (Caddy with its own CA and a stand-in for Cloudflare's API, tests/fakes/fake-cloudflare.ts, inside the guest).
//   node tests/power-proof/base.mjs <release tarball>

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
	PANEL,
	ROOT,
	Vm,
	WORK,
} from "./vm.mjs";

const TARBALL = process.argv[2];
if (!TARBALL || !existsSync(TARBALL)) throw new Error("which release tarball?");

/** What the stand-in for Cloudflare takes; it opens nothing. */
const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";

const step = (what, work) => {
	const from = Date.now();
	console.log(`==> ${what}`);
	work();
	console.log(`    ${Math.round((Date.now() - from) / 1000)} s`);
};

// The dated build tests/apparmor-proof/run.sh is pinned to.
const pinned = readFileSync(join(ROOT, "tests/apparmor-proof/run.sh"), "utf8");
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

const system = disk("system", { on: cloud, gib: 40 });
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
apt-get install -y -qq attr acl jq sqlite3 psmisc nfs-kernel-server systemd-journal-remote >/dev/null
systemctl disable --now nfs-server systemd-journal-remote.socket >/dev/null 2>&1 || true
# Debian's own daily package runs are not to come between the cases: a restart is refused while one is on
systemctl disable --now apt-daily.timer apt-daily-upgrade.timer >/dev/null 2>&1
touch /etc/cloud/cloud-init.disabled
sed -i 's/^GRUB_CMDLINE_LINUX=.*/GRUB_CMDLINE_LINUX="console=tty0 console=ttyS0,115200"/' /etc/default/grub
update-grub 2>/dev/null
mkdir -p /etc/systemd/journald.conf.d && printf '[Journal]\\nStorage=persistent\\n' >/etc/systemd/journald.conf.d/proof.conf`,
		{ timeoutS: 600 },
	),
);
step("neod's release", () => {
	local("scp", [
		...["-q", "-i", key, "-P", String(vm.port)],
		...["-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null"],
		TARBALL,
		"user@127.0.0.1:neod.tar.gz",
	]);
	vm.sh(
		`mkdir -p /root/release && tar -xzf /home/user/neod.tar.gz -C /root/release && rm /home/user/neod.tar.gz
cd /root/release/neo
bash install/install.sh --allow-tcg --no-tailscale --no-cloudflared --no-virtio-win --skip-bridge --no-netflows --login-user user --yes >/root/install.log 2>&1 </dev/null || { tail -n 60 /root/install.log; exit 1; }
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
	console.log(
		vm.sh(
			`token="$(neo setup-token 2>&1 | grep -Eo '[A-Za-z0-9_-]{32,}' | tail -n 1)"
/opt/neo/node/bin/node /root/proof/neoapi.mjs setup "$token" '${OWNER_PASSWORD}'`,
		),
	);
});
step("the panel's https name", () => {
	vm.put(
		join(ROOT, "tests/fakes/fake-cloudflare.ts"),
		"/usr/local/lib/neo-proof/fake-cloudflare.ts",
	);
	vm.sh(
		`cat >/etc/systemd/system/proof-cloudflare.service <<'UNIT'
[Unit]
Description=Stand-in for Cloudflare's API (power proof)
Before=neo.service
[Service]
DynamicUser=yes
ExecStart=/opt/neo/node/bin/node /usr/local/lib/neo-proof/fake-cloudflare.ts --port 8788 --zone example.test --token ${TOKEN}
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload; systemctl enable --now proof-cloudflare
for i in $(seq 40); do curl -fsS -o /dev/null -H 'authorization: Bearer ${TOKEN}' http://127.0.0.1:8788/client/v4/user/tokens/verify && break; sleep 0.5; done
set_env() { sed -i "/^$1=/d" /etc/neo/neo.env; printf '%s=%s\\n' "$1" "$2" >>/etc/neo/neo.env; }
set_env NEO_GATEWAY_ISSUER internal
set_env NEO_CLOUDFLARE_API http://127.0.0.1:8788/client/v4
grep '^NEO_FEATURES=' /etc/neo/neo.env
systemctl restart neo`,
	);
	vm.waitNeod();
	vm.neod("confirm");
	vm.neod("mutate", "network.gateway.configure", {
		names: { base: "example.test", sub: "lab" },
		token: TOKEN,
	});
	for (let tries = 0; ; tries++) {
		const status = vm.neod("query", "network.gateway.status");
		if (status.certificate?.state === "valid") {
			console.log(`${status.panelUrl} ${JSON.stringify(status.certificate)}`);
			break;
		}
		if (tries === 60)
			throw new Error(`no certificate: ${JSON.stringify(status)}`);
		vm.sh("sleep 2");
	}
	vm.sh(
		`curl -fsSk --resolve ${PANEL}:443:10.0.2.15 https://${PANEL}/healthz >/dev/null`,
	);
});
step("container images", () =>
	vm.sh(
		"docker pull -q busybox:1.37 || { sleep 20; docker pull -q busybox:1.37; }",
		{ timeoutS: 600 },
	),
);
step("what a machine of the proof needs", () => {
	vm.put(
		join(HERE, "guest/make-machine.sh"),
		"/root/proof/make-machine.sh",
		"0755",
	);
	vm.sh(
		"DEBIAN_FRONTEND=noninteractive apt-get install -y -qq busybox-static cpio >/dev/null",
	);
});
console.log(vm.sh("systemctl --failed --no-legend; uname -r"));
vm.off();
step("keep plain.qcow2", () => {
	const kept = join(IMAGES, "plain.qcow2");
	local(
		"qemu-img",
		[
			...["convert", "-c", "-O", "qcow2", "-o", "compression_type=zstd"],
			...["-m", "8", "-W", system, `${kept}.part`],
		],
		{ timeoutS: 1200 },
	);
	renameSync(`${kept}.part`, kept);
	console.log(local("du", ["-h", kept]));
});
