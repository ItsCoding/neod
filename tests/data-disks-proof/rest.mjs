// What lies next to the moves (m6 cases R0 to R5, M6, A12 and A14): backups, snapshots and exports of what is on a data disk, Files on a disk that is pulled, a
// disk somebody else closed, and what neod's other tools say of a data disk.

import assert from "node:assert/strict";
import { boot, listed, machine, setUp, stack, waitState } from "./apps-kit.mjs";
import { content, fileOf, make, move, runsWith, stop } from "./machines.mjs";
import { disk, OWNER_PASSWORD, pause } from "./vm.mjs";

const PLACE = "/srv/disks/disk1";
const TARGET = { mount: "nas", folder: "neo-backups" };
const NAME = "proof";

/**
 * An NFS share of the machine itself, as neod's place for backups. Without root squash: with it systemd, as root, may not look into the
 * folder (0700, neod's) that it is to give a machine's backup job, and the job does not start.
 */
function share(vm) {
	vm.sh(`mkdir -p /export && chown nobody:nogroup /export && chmod 0777 /export
echo '/export 10.0.2.15(rw,sync,no_root_squash,no_subtree_check)' >/etc/exports; systemctl enable --now nfs-server; exportfs -ra`);
	vm.neod("mutate", "storage.mounts.add", {
		spec: {
			name: "nas",
			server: "10.0.2.15",
			export: "/export",
			version: "4.2",
			readOnly: false,
		},
		purposes: ["backups"],
	});
	vm.until(
		"the share is there",
		"ls /mnt/neo/nas >/dev/null && findmnt -t nfs4 /mnt/neo/nas",
		60,
	);
	vm.neod("mutate", "backups.docker.update", {
		target: { mount: "nas", folder: "neo-backups/docker" },
	});
	vm.neod("mutate", "backups.docker.initRepository", {});
}
const said = (job) =>
	`${job.state}: ${job.message}\n${(job.log ?? []).join("\n")}`;

export function rest(group) {
	const { vm, data } = machine(group, "rest", "plain", {
		memory: 7168,
		gib: 12,
		extra: [{ id: "two", file: disk("rest-two", { gib: 2 }) }],
	});
	/** Starts something that answers with a job, waits, and wants it to have worked. */
	const done = (path, input) => {
		const answer = vm.neod("mutate", path, input);
		const job = vm.neod("job", answer.jobId);
		group.note(`${path}: ${said(job)}`);
		assert.equal(job.state, "succeeded", `${path}: ${JSON.stringify(job)}`);
		return answer;
	};
	let has = "";

	group.case("R0", "a machine on the data disk, a share for backups", () => {
		boot(vm);
		setUp(vm, "one", "Data one");
		share(vm);
		make(vm, NAME, "/var/lib/libvirt/images/neo-vms/proof.qcow2");
		vm.sh(`virsh -q start ${NAME}`);
		runsWith(vm, 1);
		has = content(vm, fileOf(vm));
		assert.equal(move(vm, "disk1").state, "succeeded");
		runsWith(vm, 2);
		assert(fileOf(vm).startsWith(`${PLACE}/`), fileOf(vm));
	});

	const off = () => {
		if (vm.sh(`virsh domstate ${NAME}`) === "running") stop(vm);
	};
	group.case(
		"R1",
		"a snapshot with memory and back, and an export, of a machine on the data disk",
		() => {
			const taken = vm.neodTry("mutate", "machines.snapshots.create", {
				name: NAME,
				snapshot: "with-memory",
				description: "",
				memory: true,
				opId: "auto",
			});
			group.note(`snapshot with memory: ${JSON.stringify(taken)}`);
			assert(taken.answer, taken.error);
			group.note(
				vm.sh(`virsh domblklist ${NAME}; ls -la ${PLACE}/neod/machines`),
			);
			const back = vm.neodTry("mutate", "machines.snapshots.revert", {
				name: NAME,
				snapshot: "with-memory",
				opId: "auto",
			});
			group.note(`back to it: ${JSON.stringify(back)}`);
			assert(back.answer, back.error);
			vm.neod("mutate", "machines.snapshots.delete", {
				name: NAME,
				snapshot: "with-memory",
				opId: "auto",
			});
			group.note(
				vm.sh(`virsh domblklist ${NAME}; ls -la ${PLACE}/neod/machines`),
			);
			off();
			assert.equal(content(vm, fileOf(vm)), has, "after the snapshot");

			done("machines.export", {
				name: NAME,
				target: "vda",
				format: "raw",
				destination: "exports",
				opId: "auto",
			});
			const exported = vm.neod("query", "machines.exports.list");
			group.note(JSON.stringify(exported));
			assert.equal(exported.length, 1);
		},
		{ needs: ["R0"] },
	);

	group.case(
		"R5",
		"a machine on the data disk is backed up and restored in place",
		() => {
			off();
			const { backupId } = done("backups.machine.run", {
				name: NAME,
				target: TARGET,
			});
			vm.sh(
				`qemu-io -f qcow2 -c 'write -P 0x5a 20M 8M' ${fileOf(vm)} >/dev/null`,
			);
			assert.notEqual(content(vm, fileOf(vm)), has);
			done("backups.restore", {
				backupId,
				mode: "overwrite",
				confirmName: NAME,
				safetySnapshot: false,
				opId: "auto",
			});
			const file = fileOf(vm);
			group.note(`restored to ${file}`);
			assert.equal(content(vm, file), has, "after the restore");
			assert(file.startsWith(`${PLACE}/`), `back on the disk: ${file}`);
			if (vm.sh(`virsh domstate ${NAME}`) !== "running")
				vm.sh(`virsh -q start ${NAME}`);
			vm.until("it runs", `virsh domstate ${NAME} | grep -q running`, 60);
			pause(15_000);
			stop(vm);
		},
		{ needs: ["R0"] },
	);

	group.case(
		"M6",
		"virsh start all the time during a move: one whole disk at the end, and the definition names it",
		() => {
			off();
			const { jobId } = vm.neod("mutate", "machines.disks.move", {
				opId: "auto",
				name: NAME,
				target: "vda",
				to: "system",
				shutDown: false,
			});
			// by hand, past neod
			vm.sh(
				`systemd-run -q --unit proof-start sh -c 'for i in $(seq 400); do virsh start ${NAME} && date +%T.%N && exit 0; sleep 0.2; done'`,
			);
			const job = vm.neod("job", jobId);
			group.note(`the move: ${said(job)}`);
			vm.until(
				"it was started",
				`virsh domstate ${NAME} | grep -q running`,
				90,
			);
			// its system has to be up before it hears that it is to go off
			pause(15_000);
			group.note(
				vm.sh(
					`journalctl -u proof-start --no-pager -o cat | sort | uniq -c | tail -n 12; virsh domblklist ${NAME}; ls -la ${PLACE}/neod/machines /var/lib/libvirt/images/neo-vms`,
				),
			);
			const live = vm.sh(
				`virsh dumpxml ${NAME} | sed -n "s/.*<source file='\\([^']*\\)'.*/\\1/p" | head -n 1`,
			);
			assert.equal(
				live,
				fileOf(vm),
				"it runs from the disk it is defined with",
			);
			assert.equal(
				live.startsWith(PLACE),
				job.state !== "succeeded",
				`${job.state}, and it runs from ${live}`,
			);
			assert.equal(content(vm, live), has);
			stop(vm);
		},
		{ needs: ["R0"] },
	);

	group.case(
		"A12",
		"an app whose data is on the disk: backup, its data lost, restore in place",
		() => {
			stack(
				vm,
				"box",
				`services:
  box:
    image: busybox:1.37
    restart: always
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["./files:/files", "many:/many"]
volumes: { many: {} }
`,
				{ place: "disk1" },
			);
			vm.sh(
				"docker exec box-box-1 sh -c 'for d in files many; do head -c 30000000 /dev/urandom >/$d/big; echo one >/$d/a; ln -s a /$d/link; chown 1234:55 /$d/a; done'",
			);
			const picture = () =>
				vm.sh(
					'docker exec box-box-1 sh -c \'cd /; find files many -name ".neo-before-restore*" -prune -o -print | sort | xargs stat -c "%n %u:%g %a %F"; md5sum files/big many/big files/a many/a\'',
				);
			const want = picture();
			const at = () =>
				vm.sh(
					"for v in $(docker inspect box-box-1 --format '{{range .Mounts}}{{.Name}} {{end}}'); do docker volume inspect $v --format '{{.Name}} {{.Options.device}}'; done",
				);
			const onDisk = (where) => {
				group.note(where);
				const lines = where.split("\n");
				assert.equal(lines.length, 2, where);
				for (const one of lines)
					assert(one.includes(` ${PLACE}/neod/apps/box/`), one);
			};
			onDisk(at());
			const items = vm.neod("query", "backups.items.list");
			const item = items.find(
				(one) => one.kind === "stack" && one.name === "box",
			);
			assert(item, JSON.stringify(items).slice(0, 800));
			done("backups.items.runNow", { id: item.id });
			const points = vm.neod("query", "backups.items.points", { id: item.id });
			const [point] = points;
			assert(point, JSON.stringify(points).slice(0, 800));
			vm.sh(
				"docker exec box-box-1 sh -c 'rm /files/big /many/big; echo two >/files/a; echo two >/many/a; echo new >/many/new'",
			);
			const answer = vm.neod("mutate", "backups.items.restore", {
				itemId: item.id,
				pointId: point.pointId,
				what: { kind: "whole" },
				where: "in-place",
				confirm: "box",
			});
			group.note(JSON.stringify(answer));
			if (answer.chain) {
				const end = Date.now() + 300_000;
				let chain;
				do {
					pause(2000);
					chain = vm.neod("query", "backups.items.restoreChain", {
						chain: answer.chain,
					});
				} while (chain.state === "running" && Date.now() < end);
				group.note(JSON.stringify(chain));
				assert.equal(chain.state, "succeeded");
			} else {
				const job = vm.neod("job", answer.jobId);
				group.note(said(job));
				assert.equal(job.state, "succeeded", JSON.stringify(job));
			}
			vm.until(
				"the app runs",
				"docker inspect box-box-1 --format '{{.State.Running}}' | grep -q true",
				60,
			);
			assert.equal(picture(), want);
			onDisk(at());
			// what was there before is not thrown away
			assert.equal(
				vm.sh(
					"docker exec box-box-1 sh -c 'cat /files/.neo-before-restore*/a /many/.neo-before-restore*/a | sort -u'",
				),
				"two",
			);
		},
		{ needs: ["R0"] },
	);

	/** `moved`: the first app began on the system disk, so its old volume `shop_data` is still there too, on the list of old copies. */
	const again = (moved) => () => {
		const compose = (more) => `services:
  shop:
    image: busybox:1.37
    restart: always
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["data:/data", "opt:/opt"]
volumes:
  data: {}
  opt: ${more}
`;
		const write = (word) =>
			vm.sh(
				`docker exec shop-shop-1 sh -c 'echo ${word} >/data/word; echo ${word} >/opt/word'`,
			);
		const volumes = () =>
			vm.sh(
				"docker volume ls -q | grep '^shop_' | while read -r v; do docker volume inspect $v --format '{{.Name}} {{json .Options}} {{json .Labels}}'; done",
			);
		const remove = (removeVolumes) => {
			const { id } = vm.neod("query", "stacks.get", { name: "shop" });
			done("stacks.delete", {
				name: "shop",
				id,
				confirm: "shop",
				removeVolumes,
				removeProjectDir: true,
				opId: "auto",
			});
		};
		if (moved) {
			stack(vm, "shop", compose("{}"));
			write("oldest");
			const { jobId } = vm.neod("mutate", "stacks.data.move", {
				opId: "auto",
				name: "shop",
				to: "disk1",
				stop: true,
			});
			const job = vm.neod("job", jobId);
			assert.equal(job.state, "succeeded", said(job));
		} else stack(vm, "shop", compose("{}"), { place: "disk1" });
		write("first");
		group.note(`on the disk:\n${volumes()}`);
		remove(false);
		const kept = volumes()
			.split("\n")
			.filter((line) => line.includes(PLACE));
		assert.equal(kept.length, 2, "both volumes on the disk are kept");
		group.note(`deleted, its data kept:\n${kept.join("\n")}`);

		vm.sh("mkdir -p /srv/proof-opt");
		stack(
			vm,
			"shop",
			// a volume that is there already keeps the options it was made with
			compose(
				moved
					? "{}"
					: "{ driver_opts: { type: none, o: bind, device: /srv/proof-opt } }",
			),
		);
		group.note(
			`what the new app found: ${vm.sh("docker exec shop-shop-1 sh -c 'cat /data/word /opt/word 2>/dev/null || true'").replaceAll("\n", " ") || "nothing"}`,
		);
		write("second");
		group.note(`made again on the system disk:\n${volumes()}`);
		const bad = [];
		const want = (what, is) => {
			if (!is) bad.push(what);
		};
		const labels = (name) =>
			JSON.parse(
				vm.sh(`docker volume inspect ${name} --format '{{json .Labels}}'`),
			) ?? {};
		for (const key of ["data", "opt"]) {
			const of = labels(`shop_${key}`);
			want(
				`shop_${key} has the labels of its app`,
				of["com.docker.compose.project"] === "shop" &&
					of["com.docker.compose.volume"] === key,
			);
		}
		if (!moved)
			want(
				"driver_opts of the owner's file count",
				vm.sh("cat /srv/proof-opt/word 2>/dev/null || true") === "second",
			);
		const seen = vm.neod("query", "docker.volumes.list");
		for (const name of ["shop_data", "shop_opt"])
			want(
				`neod counts ${name} to the app`,
				seen.find((v) => v.name === name)?.stack === "shop",
			);
		const items = vm.neod("query", "backups.items.list");
		const item = items.find((o) => o.kind === "stack" && o.name === "shop");
		want("the app is in the list of backups", item);
		if (item) {
			done("backups.items.runNow", { id: item.id });
			const points = vm.neod("query", "backups.items.points", {
				id: item.id,
			});
			const [point] = points;
			group.note(`in the backup: ${JSON.stringify(point?.volumes)}`);
			for (const key of ["data", "opt"])
				want(
					`shop_${key} is in the backup`,
					point?.volumes?.some((v) => v === `shop_${key}` || v === key),
				);
		}
		for (const line of kept) {
			const name = line.split(" ")[0];
			want(`${name} is still there`, volumes().includes(`${name} `));
		}
		remove(true);
		const after = volumes();
		group.note(`deleted with its volumes:\n${after}`);
		for (const name of ["shop_data", "shop_opt"])
			want(
				`${name} went with the app`,
				!after.split("\n").some((l) => l.startsWith(`${name} `)),
			);
		want(
			"the kept data of the first app is whole",
			vm.sh(`cat ${PLACE}/neod/apps/shop*/*/word | sort -u`) === "first",
		);
		// room for the other form
		for (const line of kept)
			vm.sh(`docker volume rm ${line.split(" ")[0]} >/dev/null`);
		vm.sh(`rm -rf ${PLACE}/neod/apps/shop* /srv/proof-opt`);
		assert.deepEqual(bad, [], `not so: ${bad.join("; ")}`);
	};
	group.case(
		"A14",
		"an app deleted with its data kept on the disk, and made again under its name on the system disk",
		again(false),
		{ needs: ["R0"] },
	);
	group.case(
		"A14b",
		"the same when its volume from before the move to the disk is still there",
		again(true),
		{ needs: ["R0"] },
	);

	group.case(
		"R2",
		"Files copies on the disk and lists it while it is pulled; it can be connected again",
		() => {
			vm.neodTry("mutate", "stacks.action", {
				name: "box",
				action: "stop",
				opId: "auto",
			});
			vm.sh(
				`install -d -o user -g user ${PLACE}/mine && head -c 1500000000 /dev/zero | tr '\\0' x >${PLACE}/mine/large && chown user:user ${PLACE}/mine/large; sync; echo 3 >/proc/sys/vm/drop_caches`,
			);
			const list = (path) => vm.neodTry("query", "files.list", { path });
			assert(list(`${PLACE}/mine`).answer);
			vm.sh(
				`systemd-run -q --unit proof-copy sh -c '/opt/neo/node/bin/node /root/proof/neod.mjs mutate files.copy '"'"'{"from":"${PLACE}/mine/large","to":"${PLACE}/mine/copy"}'"'"' >/root/proof/copy.out 2>&1; echo "exit $?" >>/root/proof/copy.out'`,
			);
			vm.until("the copy runs", `ls ${PLACE}/mine | grep -qv '^large$'`, 30);
			vm.unplug("one");
			const from = Date.now();
			const answers = [list(`${PLACE}/mine`), list("/home/user")];
			group.note(
				`${JSON.stringify(answers).slice(0, 1500)}\nafter ${Date.now() - from} ms`,
			);
			assert(answers[1].answer, "the home folder is listed as before");
			waitState(vm, "missing", 120);
			vm.until("the copy ended", "grep -q '^exit' /root/proof/copy.out", 120);
			group.note(vm.sh("cut -c1-600 /root/proof/copy.out"));
			// the dead file system may stay for as long as something holds it; connecting the disk again has to work either way
			group.note(
				vm.sh(
					`for i in $(seq 30); do findmnt ${PLACE} >/dev/null || break; sleep 1; done; findmnt ${PLACE} || echo "not mounted after $i s"; ls -A ${PLACE} | head -n 5; fuser -vm ${PLACE} 2>&1 | head -n 12 || true`,
				),
			);
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			group.note(vm.sh(`ls -la ${PLACE}/mine`));
			assert.equal(vm.sh(`stat -c %s ${PLACE}/mine/large`), "1500000000");
			assert(list(`${PLACE}/mine`).answer);
		},
		{ needs: ["R0"] },
	);

	group.case(
		"R3",
		"a kept disk whose top folder is root's alone",
		() => {
			const dev = vm.dev("two");
			vm.sh(
				`mkfs.ext4 -q -F /dev/${dev}; mount /dev/${dev} /mnt; echo theirs >/mnt/theirs; chmod 0700 /mnt; umount /mnt`,
			);
			const job = vm.neod("keep", dev, `/dev/${dev}`, "Closed");
			group.note(said(job));
			const at = `/srv/disks/${job.slot ?? "disk2"}`;
			group.note(
				`${JSON.stringify(vm.neod("query", "disk.data.list").disks)}\n${vm.sh(`stat -c '%a %U:%G' ${at}; ls -A ${at}`)}\nFiles: ${JSON.stringify(vm.neodTry("query", "files.list", { path: at }))}`,
			);
			// connected and as it was, or refused and as it was: never opened up without being asked
			vm.sh("umount /mnt 2>/dev/null || true");
			const seen = vm.sh(
				`m=$(findmnt -no TARGET /dev/${dev} || true); [ -n "$m" ] || { mount -o ro /dev/${dev} /mnt; m=/mnt; }; stat -c '%a %U:%G' $m; cat $m/theirs; umount /mnt 2>/dev/null || true`,
			);
			assert.equal(seen, "700 root:root\ntheirs");
		},
		{ needs: ["R0"] },
	);

	group.case(
		"R4",
		"the move of the system refuses a data disk as its target, connected and stopped; verify.sh says when a place is not protected",
		() => {
			const from = `/dev/${vm.sh("lsblk -no PKNAME $(findmnt -no SOURCE /) | head -n 1")}`;
			const check = () => {
				const dev = `/dev/${vm.dev("one")}`;
				const table = vm.sh(`sfdisk -d ${dev} | sha256sum`);
				const r = vm.try(
					`printf '%s' '${OWNER_PASSWORD}' | /root/release/neo/install/tools/system-move/move.sh check --from ${from} --to ${dev} --plain 2>&1`,
					{ timeoutS: 300 },
				);
				group.note(`exit ${r.code}\n${r.out.slice(-2500)}`);
				assert.notEqual(r.code, 0);
				assert.match(r.out, /is a data disk of neod/);
				assert.equal(vm.sh(`sfdisk -d ${dev} | sha256sum`), table);
			};
			check();
			const places = () =>
				vm.sh(
					"cd /root/release/neo; bash install/verify.sh 2>&1 </dev/null | grep -i 'data disks\\|/srv/disks' || true",
					{ timeoutS: 300 },
				);
			const before = places();
			vm.sh("chattr -i /srv/disks/disk5");
			const open = places();
			vm.sh("chattr +i /srv/disks/disk5");
			group.note(`${before}\n--\n${open}`);
			assert.match(before, /are protected/);
			assert.match(open, /disk5/);
			vm.neod("mutate", "disk.data.stop", { slot: "disk1" });
			check();
		},
		{ needs: ["R0"] },
	);
}
