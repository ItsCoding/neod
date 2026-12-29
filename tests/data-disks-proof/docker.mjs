// Docker's images on a data disk, with the real Docker and containerd (m6 cases D1 to D14 and S2).

import assert from "node:assert/strict";
import {
	action,
	boot,
	listed,
	machine,
	picture,
	samePicture,
	setUp,
	stack,
	waitDocker,
	waitState,
} from "./apps-kit.mjs";
import { pause } from "./vm.mjs";

const ON_DISK = "/srv/disks/disk1/neod/docker";
const SYSTEM = "/var/lib/containerd";

const WEB = `services:
  web:
    image: busybox:1.37
    restart: unless-stopped
    command: sh -c 'date >>/named/starts; sleep 86400'
    stop_grace_period: 1s
    volumes: ["named:/named", "/unnamed"]
volumes: { named: {} }
`;
const OFF = `services:
  off:
    image: debian:trixie-slim
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["/unnamed"]
`;
/** Everything a layer can hold that a plain copy would lose. */
const IMAGE = `FROM debian:trixie-slim AS tools
RUN apt-get update -qq && apt-get install -y -qq libcap2-bin attr >/dev/null
RUN cp /usr/bin/id /usr/local/bin/suid-id && chmod 4755 /usr/local/bin/suid-id
RUN cp /usr/bin/cat /usr/local/bin/cap-cat && setcap cap_dac_override+ep /usr/local/bin/cap-cat
RUN mkdir -p /w/dir && touch /w/gone /w/stays /w/dir/a /w/dir/b && ln /w/stays /w/hard && mknod /w/null c 1 3
RUN rm /w/gone && rm -r /w/dir && mkdir /w/dir && touch /w/dir/c
FROM scratch AS one
COPY --from=tools /usr/local/bin/ /
FROM tools
`;
const CHECK_CONTAINER = `docker run --rm --user 65534 proof/image sh -c '
[ "$(suid-id -u)" = 0 ] && echo setuid works
cap-cat /etc/shadow >/dev/null && echo file capability works
[ ! -e /w/gone ] && [ "$(ls /w/dir)" = c ] && echo whiteouts hold
[ "$(stat -c %h /w/hard)" = 2 ] && [ "$(stat -c %t:%T /w/null)" = 1:3 ] && echo links and devices are there
'`;
const FOUR = [
	"setuid works",
	"file capability works",
	"whiteouts hold",
	"links and devices are there",
].join("\n");
const buildOn = (tag) =>
	`mkdir -p /root/proof/${tag}; cat >/root/proof/${tag}/Dockerfile <<'PROOF'
${IMAGE}RUN --mount=from=one,target=/one setpriv --reuid=65534 --clear-groups /one/suid-id -u >/tmp/one && grep -qx 0 /tmp/one && echo ${tag} >/made
PROOF
docker build -q -t proof/${tag} /root/proof/${tag}`;

const store = (vm) => vm.neod("query", "disk.docker.get");
function move(vm, to) {
	const { jobId } = vm.neod("mutate", "disk.docker.move", {
		to,
		stopApps: true,
	});
	return vm.neod("job", jobId, "1500");
}
/** Waits until neod has put a move right that was cut off, and says how long that took. */
function settled(vm, limitS = 300) {
	const from = Date.now();
	for (;;) {
		const now = store(vm);
		const s = Math.round((Date.now() - from) / 1000);
		if (now.refused === null && now.held === null && now.jobId === null)
			return { ...now, after: s };
		if (s > limitS)
			throw new Error(
				`neod still puts the move right after ${s} s: ${now.refused} / ${now.held}`,
			);
		pause(2000);
	}
}
/** Right after a move or a start something may still look at the drive, and neod says that it has to wait. */
function removeCopy(vm, place) {
	const end = Date.now() + 60_000;
	for (;;) {
		const r = vm.neodTry("mutate", "disk.docker.removeCopy", { place });
		if (!r.error) return;
		if (!/is running/.test(r.error) || Date.now() > end)
			throw new Error(`the copy at ${place}: ${r.error}`);
		pause(3000);
	}
}
const unnamed = (vm, container) =>
	vm.sh(`docker exec ${container} cat /unnamed/file`);
const waits = (vm) =>
	vm.sh(
		"systemctl is-active docker.service containerd.service docker.socket || true",
	);
const topOf = (vm) =>
	vm.sh(`findmnt -no SOURCE,OPTIONS ${SYSTEM} || echo none`);

export function fixtures(vm, group) {
	stack(vm, "web", WEB);
	stack(vm, "off", OFF);
	vm.sh(
		`docker exec web-web-1 sh -c 'echo web >/unnamed/file'; docker exec off-off-1 sh -c 'echo off >/unnamed/file'`,
	);
	action(vm, "off", "stop");
	vm.sh(`docker run -d --name byhand --restart unless-stopped -v /unnamed busybox:1.37 sleep 86400 >/dev/null
docker exec byhand sh -c 'echo byhand >/unnamed/file; echo layer >/layer'
docker run -d --name shaky --restart always busybox:1.37 sh -c 'sleep 2; exit 1' >/dev/null`);
	const said = vm.sh(buildOn("image"), { timeoutS: 600 });
	group?.note(said);
	// an image keeps no attribute of a user's own; the layer of a container does
	vm.sh(`docker run -d --name attrs --restart unless-stopped proof/image sleep 86400 >/dev/null
docker exec attrs setfattr -n user.proof -v yes /w/stays`);
}

function everyday(group, image) {
	const id = (n) => (image === "plain" ? n : `S2.${n}`);
	const { vm, data } = machine(group, `docker-${image}`, image, {
		memory: 6144,
	});
	let before = "";

	group.case(
		id("D2"),
		"moved to the data disk: the same images and containers, unnamed volumes kept",
		() => {
			boot(vm);
			waitDocker(vm);
			setUp(vm, "one", "Data one");
			assert.equal(waitState(vm, "ready").encrypted, image === "encrypted");
			fixtures(vm, group);
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR, "the image itself is right");
			before = picture(vm);
			group.note(before);
			const view = store(vm);
			assert.equal(view.refused, null);
			const job = move(vm, "disk1");
			group.note(job.log.join("\n"));
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			samePicture(vm, before);
			assert.equal(store(vm).place, "disk1");
			group.note(topOf(vm));
			assert.doesNotMatch(topOf(vm), /nosuid|nodev/);
			assert.match(
				vm.sh("findmnt -no OPTIONS /srv/disks/disk1"),
				/nosuid,nodev/,
			);
			assert.equal(unnamed(vm, "web-web-1"), "web");
			assert.equal(vm.sh("docker exec byhand cat /layer"), "layer");
			assert.equal(
				vm.sh(
					"docker exec attrs getfattr --only-values -n user.proof /w/stays",
				),
				"yes",
			);
		},
	);

	group.case(
		id("D1"),
		"setuid, file capabilities, whiteouts, devices and one-layer mounts on the moved store",
		() => {
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
			// a build on top of the moved layers, and one without the cache
			vm.sh(buildOn("again"), { timeoutS: 600 });
			vm.sh(`docker build -q --no-cache -t proof/fresh /root/proof/again`, {
				timeoutS: 600,
			});
			const counts = (root) =>
				vm.sh(
					`cd ${root}; getfattr -R -h -m- -d . 2>/dev/null | grep -c '^security.capability' || true; getfattr -R -h -m- -d . 2>/dev/null | grep -c '^trusted.overlay' || true; find . -type c | wc -l`,
					{ timeoutS: 300 },
				);
			group.note(
				`attributes, old copy:\n${counts(`${SYSTEM}.neo-old`)}\non the disk (with two more builds):\n${counts(`${ON_DISK}/containerd`)}`,
			);
			vm.sh("docker rmi proof/again proof/fresh >/dev/null");
		},
		{ needs: [id("D2")] },
	);

	group.case(
		id("D4"),
		"a restart with the disk",
		() => {
			group.note(`ssh after ${vm.reboot()} s`);
			vm.waitNeod();
			waitDocker(vm);
			samePicture(vm, before);
			assert.notEqual(topOf(vm), "none");
			assert.equal(
				vm.sh("journalctl -b --no-pager | grep -i 'ordering cycle' || true"),
				"",
			);
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
			group.note(
				vm.sh(
					"systemd-analyze time | head -n 1; systemd-analyze verify neo-docker-store.service docker.service containerd.service 2>&1 | head -n 20",
				),
			);
		},
		{ needs: [id("D2")] },
	);

	group.case(
		id("D5"),
		"a restart without the disk: Docker waits, the rest runs",
		() => {
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			group.note(`ssh after ${boot(vm)} s`);
			waitState(vm, "missing");
			pause(20_000);
			group.note(
				vm.sh(
					"systemd-analyze time | head -n 1; systemctl show ssh.service neo.service libvirtd.service -p Id,ActiveState,ActiveEnterTimestampMonotonic --value | paste -sd' '; journalctl -b --no-pager -u neo-docker-store -u containerd -u docker | tail -n 12",
				),
			);
			assert(!waits(vm).split("\n").includes("active"), waits(vm));
			assert.equal(
				vm.sh("ls -A /srv/disks/disk1; ls -A /var/lib/containerd"),
				"",
			);
			const view = store(vm);
			group.note(JSON.stringify(view));
			assert.equal(view.diskGone, true);
			assert.match(view.held ?? "", /Data one/);
			assert(
				Number(
					vm.sh(
						"systemctl show neo.service -p ActiveEnterTimestampMonotonic --value",
					),
				) < 75_000_000,
			);
		},
		{ needs: [id("D4")] },
	);

	group.case(
		id("D6"),
		"the disk comes later: Docker starts by itself",
		() => {
			vm.plug(data);
			vm.dev("one");
			pause(20_000);
			if (listed(vm).state !== "ready") {
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
				group.note("connected by 'Try again'");
			}
			waitState(vm, "ready");
			waitDocker(vm, 180);
			samePicture(vm, before);
			assert.equal(unnamed(vm, "web-web-1"), "web");
		},
		{ needs: [id("D5")] },
	);

	group.case(
		id("D11"),
		"the disk is pulled while containers run, and comes back",
		() => {
			vm.unplug("one");
			waitState(vm, "missing");
			pause(30_000);
			group.note(
				vm.sh(
					`systemctl is-active docker containerd neo-docker-store || true; findmnt ${SYSTEM} || echo 'nothing at the store'; ls /dev/mapper`,
				),
			);
			group.note(JSON.stringify(store(vm)));
			vm.plug(data);
			vm.dev("one");
			pause(20_000);
			if (listed(vm).state !== "ready")
				group.note(
					JSON.stringify(
						vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" }),
					),
				);
			waitState(vm, "ready");
			waitDocker(vm, 240);
			samePicture(vm, before);
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
		},
		{ needs: [id("D6")] },
	);

	group.case(
		id("D2b"),
		"back to the system disk, with the bind in place",
		() => {
			const refused = vm.neodTry("mutate", "disk.docker.move", {
				to: "system",
				stopApps: true,
			});
			group.note(`with the old copy still there: ${JSON.stringify(refused)}`);
			assert(refused.error, "refused while the old copy is there");
			removeCopy(vm, "system");
			const job = move(vm, "system");
			group.note(job.log.join("\n"));
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			samePicture(vm, before);
			assert.equal(store(vm).place, "system");
			assert.equal(topOf(vm), "none");
			assert.equal(
				vm.sh(
					"ls /etc/systemd/system/neo-docker-store.service /etc/systemd/system/*.d/60-neo-docker-store.conf 2>/dev/null || true",
				),
				"",
			);
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
			assert.equal(unnamed(vm, "web-web-1"), "web");
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			samePicture(vm, before);
		},
		{ needs: [id("D2")] },
	);

	if (image !== "plain") return;

	group.case(
		"D14",
		"the page cache is dropped all the time while the copy is compared",
		() => {
			removeCopy(vm, "disk1");
			vm.sh(
				"systemd-run --quiet --unit=proof-drop bash -c 'while :; do echo 3 >/proc/sys/vm/drop_caches; sleep 0.3; done'",
			);
			const job = move(vm, "disk1");
			vm.try("systemctl stop proof-drop");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			samePicture(vm, before);
			removeCopy(vm, "system");
		},
		{ needs: ["D2b"] },
	);

	group.case(
		"D9",
		"the system disk again without a copy: apps come back with their unnamed volumes, a build works",
		() => {
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			boot(vm);
			waitState(vm, "missing");
			pause(5000);
			const view = store(vm);
			group.note(JSON.stringify(view.loss));
			assert.equal(view.loss?.oldCopy, false);
			assert.deepEqual([...view.loss.byHand].sort(), [
				"attrs",
				"byhand",
				"shaky",
			]);
			group.note(JSON.stringify(vm.neod("mutate", "disk.docker.useSystem")));
			waitDocker(vm);
			vm.until(
				"the stack web runs again",
				"docker exec web-web-1 true",
				300,
				3000,
			);
			assert.equal(unnamed(vm, "web-web-1"), "web", "its unnamed volume");
			vm.until(
				"the stack off is made",
				"docker inspect off-off-1 >/dev/null",
				120,
				3000,
			);
			pause(10_000);
			assert.equal(
				vm.sh("docker inspect -f '{{.State.Running}}' off-off-1"),
				"false",
			);
			vm.sh("docker start off-off-1 >/dev/null");
			assert.equal(unnamed(vm, "off-off-1"), "off");
			vm.sh(buildOn("image"), { timeoutS: 600 });
			assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
			group.note(vm.sh("docker ps -a --format '{{.Names}} {{.Status}}'"));
			// the disk with the other store comes back: nothing changes by itself
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			assert.equal(store(vm).place, "system");
			assert.deepEqual(
				store(vm).copies.map((c) => c.place),
				["disk1"],
			);
		},
		{ needs: ["D14"] },
	);

	group.case(
		"D13",
		"the target turns read-only in the middle of the copy: Docker is back within three minutes",
		() => {
			removeCopy(vm, "disk1");
			const now = picture(vm);
			vm.sh(
				`systemd-run --quiet --unit=proof-ro bash -c 'until [ -d ${ON_DISK}/containerd.neo-part ] && [ "$(du -sm ${ON_DISK}/containerd.neo-part | cut -f1)" -gt 60 ]; do sleep 0.02; done; echo 1 >/sys/fs/ext4/$(basename $(readlink -f $(findmnt -no SOURCE /srv/disks/disk1)))/trigger_fs_error'`,
			);
			const from = Date.now();
			const job = move(vm, "disk1");
			group.note(
				`${job.state} after ${(Date.now() - from) / 1000} s: ${job.message}\n${job.log.join("\n")}`,
			);
			assert.equal(job.state, "failed");
			assert(Date.now() - from < 180_000);
			waitDocker(vm, 10);
			samePicture(vm, now, 60);
			group.note(
				`${vm.sh("findmnt -no OPTIONS /srv/disks/disk1")} ${JSON.stringify(listed(vm))}`,
			);
		},
		{ needs: ["D9"] },
	);
}
export const docker = (group) => everyday(group, "plain");
export const dockerEnc = (group) => everyday(group, "encrypted");

const UNITS = "/etc/systemd/system";
const AWAY = [
	["Docker is being stopped", "not on('containerd.service')", "system"],
	[
		"in the copy",
		`bytes_in('${ON_DISK}/containerd.neo-part') > 60_000_000`,
		"system",
	],
	["in the comparison", "runs('--out-format=%i')", "system"],
	["the copy has its name", `there('${ON_DISK}/containerd')`, "system"],
	[
		"the unit is written",
		`there('${UNITS}/neo-docker-store.service')`,
		"system",
	],
	[
		"containerd's drop-in is written",
		`there('${UNITS}/containerd.service.d/60-neo-docker-store.conf')`,
		null,
	],
	[
		"all drop-ins are written",
		`there('${UNITS}/docker.socket.d/60-neo-docker-store.conf') and there('${UNITS}/docker.service.d/60-neo-docker-store.conf')`,
		"disk1",
	],
	["the old store is set aside", `there('${SYSTEM}.neo-old')`, "disk1"],
	[
		"Docker starts on the disk",
		`there('${SYSTEM}.neo-old') and on('docker.service')`,
		"disk1",
	],
	[
		"Docker has run there for 6 s",
		`there('${SYSTEM}.neo-old') and on('docker.service')`,
		"disk1",
		6,
	],
];
const HOME = [
	["Docker is being stopped", "not on('containerd.service')", "disk1"],
	["in the copy", `bytes_in('${SYSTEM}.neo-part') > 60_000_000`, "disk1"],
	["in the comparison", "runs('--out-format=%i')", "disk1"],
	["the copy has its name", `there('${SYSTEM}.neo-new')`, "disk1"],
	[
		"the script exchanges the names",
		"runs('neo-docker-store.sh back new')",
		null,
	],
	[
		"the copy is in place",
		`seen(there('${SYSTEM}.neo-new')) and not there('${SYSTEM}.neo-new') and not there('${SYSTEM}.neo-part') and there('${UNITS}/docker.service.d/60-neo-docker-store.conf') and not runs('containerd.neo-')`,
		null,
	],
	[
		"the first drop-in is gone",
		`not (there('${UNITS}/docker.socket.d/60-neo-docker-store.conf') and there('${UNITS}/docker.service.d/60-neo-docker-store.conf'))`,
		null,
	],
	[
		"containerd's drop-in is gone",
		// a file that went is not gone on the disk yet: either end is right
		`not there('${UNITS}/containerd.service.d/60-neo-docker-store.conf')`,
		null,
	],
	[
		"the unit is gone",
		`not there('${UNITS}/neo-docker-store.service')`,
		"system",
	],
	[
		"Docker has run there for 6 s",
		`not there('${UNITS}/neo-docker-store.service') and on('docker.service')`,
		"system",
		6,
	],
];

function cuts(group, id, to, points) {
	const { vm } = machine(group, `docker-cut-${to}`, "plain", { memory: 5120 });
	let before = "";
	group.case(
		`${id}.0`,
		`the store at ${to === "disk1" ? "the system disk" : "Disk 1"}`,
		() => {
			boot(vm);
			waitDocker(vm);
			setUp(vm, "one", "Data one");
			fixtures(vm);
			if (to === "system") {
				const job = move(vm, "disk1");
				assert.equal(job.state, "succeeded", JSON.stringify(job));
				removeCopy(vm, "system");
			}
			before = picture(vm);
			vm.snap("before");
		},
	);
	for (const [i, [what, condition, place, delayS]] of points.entries())
		group.case(
			`${id}.${i + 1}`,
			`power cut: ${what}`,
			() => {
				vm.back("before");
				vm.waitNeod();
				waitDocker(vm);
				const begin = () =>
					vm.neod("mutate", "disk.docker.move", { to, stopApps: true });
				assert(
					vm.cutWhen(condition, begin, { delayS }),
					"the moment did not come",
				);
				vm.waitNeod();
				waitDocker(vm);
				samePicture(vm, before);
				const now = settled(vm);
				group.note(
					`right again ${now.after} s after the apps ran; ${now.place}, copies ${JSON.stringify(now.copies.map((c) => c.path))}`,
				);
				if (place) assert.equal(now.place, place);
				assert.equal(unnamed(vm, "web-web-1"), "web");
				assert.equal(vm.sh(CHECK_CONTAINER), FOUR);
				vm.until(
					"no part is left",
					`! ls -d ${SYSTEM}.neo-part ${SYSTEM}.neo-gone ${ON_DISK}/containerd.neo-part ${ON_DISK}/containerd.neo-gone 2>/dev/null | grep .`,
					120,
				);
				// and it can be moved from here, also with the empty folder that a cut right after the exchange of the names leaves (or not)
				if (now.place !== to) {
					if (what === "the copy is in place")
						group.note(
							`${vm.sh(`if [ -d ${SYSTEM}.neo-new ]; then echo "the cut left"; else mkdir -m 0700 ${SYSTEM}.neo-new; echo "made by hand:"; fi`)} an empty ${SYSTEM}.neo-new`,
						);
					for (const { place: at } of now.copies) removeCopy(vm, at);
					const job = move(vm, to);
					assert.equal(job.state, "succeeded", JSON.stringify(job));
					samePicture(vm, before);
				}
			},
			{ needs: [`${id}.0`] },
		);
}
export const dockerCutAway = (group) => cuts(group, "D7", "disk1", AWAY);
export const dockerCutHome = (group) => cuts(group, "D8", "system", HOME);

const INSTALL = `cd /root/release/neo && bash install/install.sh --allow-tcg --no-tailscale --no-cloudflared --no-virtio-win --skip-bridge --skip-gateway --no-netflows --login-user user --yes`;

/** D12, D15 and E18: a slow disk under Docker, the installer again with the disk away and there, and the uninstall. */
export function dockerMore(group) {
	const { vm, data } = machine(group, "docker-more", "encrypted", {
		memory: 5120,
	});
	let before = "";
	const without = () => {
		vm.off();
		vm.disks = vm.disks.filter((d) => d !== data);
		boot(vm);
		waitState(vm, "missing");
	};
	const back = () => {
		vm.plug(data);
		vm.dev("one");
		pause(15_000);
		if (listed(vm).state !== "ready")
			vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
		waitState(vm, "ready");
		waitDocker(vm);
		samePicture(vm, before);
	};
	const install = (what) => {
		const r = vm.try(`${INSTALL} >/root/again.log 2>&1 </dev/null`, {
			timeoutS: 900,
		});
		group.note(
			`the installer, ${what}: exit ${r.code}\n${vm.sh("grep -e FAIL -e WARN -i -e 'error' /root/again.log | tail -n 12; tail -n 6 /root/again.log; grep -i 'docker\\|disk\\|warn' /root/again.log | tail -n 12")}`,
		);
		assert.equal(r.code, 0);
		vm.waitNeod();
	};

	group.case("D12.0", "Docker's images on an encrypted data disk", () => {
		boot(vm);
		waitDocker(vm);
		setUp(vm, "one", "Data one");
		fixtures(vm);
		before = picture(vm);
		const job = move(vm, "disk1");
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		samePicture(vm, before);
	});
	group.case(
		"D15a",
		"the installer again with the disk there",
		() => {
			install("disk there");
			waitDocker(vm);
			samePicture(vm, before);
			assert.equal(store(vm).place, "disk1");
		},
		{ needs: ["D12.0"] },
	);
	group.case(
		"D15b",
		"the installer again with the disk away, then it comes back",
		() => {
			without();
			install("disk away");
			assert.equal(
				vm.sh("ls -A /srv/disks/disk1; ls -A /var/lib/containerd"),
				"",
			);
			back();
		},
		{ needs: ["D15a"] },
	);
	group.case(
		"D12",
		"a disk that hardly answers does not hold up ssh and neod longer than docs/disk.md says",
		() => {
			vm.off();
			data.iops = 2;
			vm.start();
			const ssh = vm.waitSsh(600);
			vm.waitNeod(400);
			const at = (unit) =>
				Number(
					vm.sh(
						`systemctl show ${unit} -p ActiveEnterTimestampMonotonic --value`,
					),
				) / 1e6;
			group.note(
				`ssh answers after ${ssh} s; after the kernel: ssh ${at("ssh.service")} s, neod ${at("neo.service")} s, basic.target ${at("basic.target")} s, local-fs.target ${at("local-fs.target")} s\n${JSON.stringify(listed(vm))}`,
			);
			group.note(
				vm.sh(
					"journalctl -b --no-pager -o short-monotonic -u srv-disks-disk1.mount -u neo-data-disk-open@disk1.service -u neo-docker-store -u docker.socket | tail -n 25; systemctl list-jobs --no-legend",
				),
			);
			assert(at("neo.service") < 135, "neod within the times of the docs");
			vm.cutPower();
			delete data.iops;
			boot(vm);
			waitState(vm, "ready");
			waitDocker(vm);
			samePicture(vm, before);
		},
		{ needs: ["D15b"] },
	);
	group.case(
		"E18",
		"uninstall while Docker's images are on the encrypted disk: volume closed, keys and files stay",
		() => {
			const r = vm.try(
				"cd /root/release/neo && bash install/uninstall.sh --purge-data --yes </dev/null 2>&1",
				{ timeoutS: 600 },
			);
			group.note(`exit ${r.code}\n${r.out.slice(0, 5000)}`);
			group.note(
				vm.sh(
					"ls /dev/mapper; ls -la /etc/neo/disk-keys; ls /srv/disks 2>&1 || true; ls -A /var/lib/containerd | head; systemctl is-active docker || true; ls /etc/systemd/system | grep -i neo || true",
				),
			);
			assert.equal(r.code, 0);
			assert.equal(vm.sh("ls /dev/mapper | paste -sd' '"), "control neo-root");
			const part = `/dev/${vm.dev("one")}1`;
			vm.sh(`cryptsetup open --key-file /etc/neo/disk-keys/disk1.key ${part} byhand; mkdir -p /mnt/byhand; mount -o ro /dev/mapper/byhand /mnt/byhand
ls /mnt/byhand/neod/docker/containerd | grep -q snapshotter; umount /mnt/byhand; cryptsetup close byhand`);
		},
		{ needs: ["D12"] },
	);
}
