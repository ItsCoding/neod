// The update of a server in use from the published 0.1.0-beta.11 to this build, through the page's own way (upload, signature, install), then the
// first owner's way (the machines' disks home, a backup, the move tool's check), and the way back to beta.11 with an app on a data disk (m6 U1 to U5).
// The image is one of its own: base.mjs with the published release (the workflow makes it as plain.qcow2 of this group alone).

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { picture, setUp, stack, waitDocker, waitState } from "./apps-kit.mjs";
import { content, fileOf, make, move, runsWith } from "./machines.mjs";
import { source } from "./moved.mjs";
import { disk, HERE, IMAGES, OWNER_PASSWORD, pause, Vm, WORK } from "./vm.mjs";

const OLD = "0.1.0-beta.11";
const DB = "/var/lib/neo/neo.db";
const TARGET = { mount: "proofshare", folder: "neo-backups" };
const PG = `services:
  db:
    image: postgres:17-alpine
    restart: always
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    volumes: ["db:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U postgres"], interval: 2s, retries: 30 }
volumes: { db: {} }
`;
/** An app whose old copy is deleted after its move: its data is on the disk only. */
const ONLY = `services:
  only:
    image: busybox:1.37
    restart: always
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["data:/data"]
volumes: { data: {} }
`;
/** Two machines whose disks lie outside neod's folders, as somebody made them who never used neod. */
const MACHINES = [
	["alpha", "/srv/old-machines/alpha.qcow2"],
	["beta", "/mnt/disks/beta.qcow2"],
];

export function update(group) {
	const data = { id: "one", file: disk("update-one", { gib: 4 }) };
	const ssd = { id: "ssd", file: disk("update-ssd", { gib: 80 }), fast: true };
	const vm = new Vm("update", {
		disks: [
			{
				id: "sys",
				file: disk("update-sys", { on: join(IMAGES, "plain.qcow2") }),
			},
			ssd,
		],
		efi: true,
		memory: 7168,
	});
	group.vms.push(vm);
	const psql = (sql) =>
		vm.sh(`docker exec pg-db-1 psql -h localhost -U postgres -Atc "${sql}"`);
	const rows = () =>
		psql(
			"select count(*) || ' ' || md5(string_agg(md5(id || pad), '' order by id)) from t",
		);
	const add = (n, word) =>
		psql(
			`insert into t (pad) select repeat('${word}', 10) || g from generate_series(1, ${n}) g`,
		);
	const done = (path, input) => {
		const answer = vm.neod("mutate", path, input);
		const job = vm.neod("job", answer.jobId);
		assert.equal(job.state, "succeeded", `${path}: ${JSON.stringify(job)}`);
		return answer;
	};
	const sql = (text) => vm.sh(`sqlite3 -readonly ${DB} "${text}"`);
	const state = () => vm.neod("query", "neoUpdate.get");
	/** Waits for the end of the run that `start` begins; neod restarts in the middle. */
	const run = (start, limitS = 900) => {
		vm.neod("confirm");
		const { id } = start();
		const end = Date.now() + limitS * 1000;
		for (;;) {
			pause(5000);
			const r = vm.neodTry("query", "neoUpdate.get");
			if (r.answer && !r.answer.active && r.answer.last?.id === id)
				return r.answer.last;
			// a rollback with the database signs everybody out
			if (/sign in|UNAUTHORIZED|signed out/i.test(r.error ?? "")) return null;
			if (Date.now() > end)
				throw new Error(
					`the run did not end: ${JSON.stringify(r).slice(0, 800)}\n${vm.try("tail -n 30 /var/lib/neo-update/install.log").out}`,
				);
		}
	};
	const signIn = () =>
		vm.sh(
			`/opt/neo/node/bin/node /root/proof/neoapi.mjs login '${OWNER_PASSWORD}'`,
			{ timeoutS: 200 },
		);
	/** What nobody asked to change, line by line. */
	const untouched = () =>
		vm.sh(`for m in alpha beta; do echo "$m $(virsh dumpxml --inactive $m | sha256sum) pid $(cat /run/libvirt/qemu/$m.pid) autostart $(virsh dominfo $m | grep Autostart)"; done
docker inspect pg-db-1 only-only-1 --format 'container {{.Id}} {{.State.StartedAt}} {{json .Mounts}}'
docker volume ls -q | sort | tr '\\n' ' '; echo
find /srv/old-machines /mnt/disks /home/user /srv/mine -printf '%p %i %m %u:%g %y\\n' | sort
sha256sum /etc/fstab /etc/exports /srv/mine/* $(find /etc/network /etc/netplan /etc/systemd/network -type f 2>/dev/null | sort)
for d in $(lsblk -dno NAME | grep -v loop); do sfdisk -d /dev/$d 2>/dev/null | sha256sum; done
virsh pool-list --all --name | sort | tr '\\n' ' '; echo; virsh net-list --all --name | sort | tr '\\n' ' '`);
	let before = "";
	let held = "";
	const has = {};
	let version = "";

	group.case("U1", `a server in use with the published ${OLD}`, () => {
		source(vm, group, { plain: true });
		assert.equal(state().runningVersion, OLD);
		for (const [name, file] of MACHINES) {
			make(vm, name, file);
			vm.sh(`virsh -q autostart ${name}; virsh -q start ${name}`);
			runsWith(vm, 1, name);
			has[name] = content(vm, file);
		}
		stack(vm, "pg", PG);
		// the copy of the database that goes back is from before the update: it has to know this app
		stack(vm, "only", ONLY);
		vm.sh("docker exec only-only-1 sh -c 'echo mine >/data/mine; sync'");
		waitDocker(vm);
		vm.until(
			"the database answers",
			"docker exec pg-db-1 pg_isready -h localhost -U postgres",
			90,
		);
		psql("create table t (id bigserial primary key, pad text)");
		add(20_000, "first");
		vm.sh(
			"mkdir -p /srv/mine; echo mine >/srv/mine/file; chown -R user:user /srv/mine",
		);
		const items = vm.neod("query", "backups.items.list");
		done("backups.items.runNow", {
			id: items.find((o) => o.kind === "stack" && o.name === "pg").id,
		});
		const refused = vm.neodTry("mutate", "backups.machine.run", {
			name: "alpha",
			target: TARGET,
		});
		assert.match(refused.error ?? "", /outside neod's machine storage/);
		held = rows();
		before = untouched();
		group.note(before);
		group.note(
			`migrations: ${sql("select count(*) from __drizzle_migrations")}; tables: ${sql("select count(*) from sqlite_master where type = 'table'")}`,
		);
	});

	group.case(
		"U2",
		"the update through the page: everything runs on, nothing else is changed",
		() => {
			const dir = join(WORK, "release");
			const file = readdirSync(dir).find((f) => f.endsWith(".tar.gz"));
			vm.put(join(dir, file), `/root/proof/${file}`);
			vm.put(join(HERE, "guest/send-release.mjs"), "/root/proof/send.mjs");
			const all = vm.sh(
				`/opt/neo/node/bin/node /root/proof/send.mjs /root/proof/${file} 2>&1`,
				{ timeoutS: 400 },
			);
			group.note(all);
			version = all.trim().split("\n").at(-1);
			vm.sh("touch /root/proof/before-the-update");
			const last = run(() =>
				vm.neod("mutate", "neoUpdate.install", { confirm: version }),
			);
			group.note(JSON.stringify(last));
			vm.waitNeod();
			assert.equal(state().runningVersion, version);
			group.note(
				`migrations: ${sql("select count(*) from __drizzle_migrations")}; ${sql("select group_concat(name, ' ') from sqlite_master where type = 'table' and (name like '%disk%' or name like 'stack_data%' or name like 'drop%')")}`,
			);
			assert.equal(sql("pragma integrity_check"), "ok");
			assert.equal(sql("pragma foreign_key_check"), "");
			const after = untouched();
			if (after !== before) group.note(`after:\n${after}`);
			assert.equal(after, before, "what nobody asked to change");
			assert.equal(rows(), held);
			group.note(
				`files of /etc that are newer: ${vm.sh("find /etc -newer /root/proof/before-the-update -type f | sort | tr '\\n' ' '")}`,
			);
			group.note(
				vm.sh(
					"ls -la /srv /srv/disks 2>&1 || true; lsattr -d /srv/disks/disk* 2>&1 || true",
				),
			);
			const verify = vm.try(
				"cd /root && tar -xzf /root/proof/neo-*.tar.gz neo && cd neo && bash install/verify.sh </dev/null 2>&1 | grep -E 'FAIL|WARN|summary|passed|failed' | tail -n 25",
				{ timeoutS: 400 },
			);
			group.note(`verify.sh:\n${verify.out}`);
			assert.doesNotMatch(verify.out, /^\s*FAIL/m);
			assert.equal(vm.neod("query", "disk.data.list").disks.length, 0);
			// and it is still so after a restart
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			for (const [name] of MACHINES) runsWith(vm, 2, name, 300);
			vm.until(
				"the database answers",
				"docker exec pg-db-1 pg_isready -h localhost -U postgres",
				90,
			);
			assert.equal(rows(), held);
		},
		{ needs: ["U1"] },
	);

	group.case(
		"U3",
		"the first owner's way: both machine disks home, a backup of everything, check of the move tool",
		() => {
			for (const [name, file] of MACHINES) {
				const job = move(vm, "system", name);
				group.note(`${name}: ${job.state}: ${job.message}`);
				assert.equal(job.state, "succeeded", JSON.stringify(job));
				const now = fileOf(vm, name);
				assert(now.startsWith("/var/lib/libvirt/images/neo-vms/"), now);
				runsWith(vm, 3, name, 300);
				assert.equal(content(vm, now), has[name], "what the machine has");
				assert.equal(content(vm, file), has[name], "the old file is whole");
				done("backups.machine.run", { name, target: TARGET });
			}
			const items = vm.neod("query", "backups.items.list");
			for (const name of ["pg", "only"])
				done("backups.items.runNow", {
					id: items.find((o) => o.kind === "stack" && o.name === name).id,
				});
			const r = vm.try(
				`bash /root/neo/install/tools/system-move/move.sh check --from /dev/${vm.dev("sys")} --to /dev/${vm.dev("ssd")} --plain 2>&1`,
				{ timeoutS: 400 },
			);
			group.note(`exit ${r.code}\n${r.out.slice(-3500)}`);
			assert.equal(r.code, 0);
			assert.match(r.out, /every stack and VM has a successful backup/);
		},
		{ needs: ["U2"] },
	);

	group.case(
		"U4",
		"an app's data goes to a data disk",
		() => {
			vm.plug(data);
			vm.dev("one");
			setUp(vm, "one", "Data one");
			waitState(vm, "ready");
			done("stacks.data.move", {
				opId: "auto",
				name: "pg",
				to: "disk1",
				stop: true,
			});
			vm.until(
				"the database answers",
				"docker exec pg-db-1 pg_isready -h localhost -U postgres",
				90,
			);
			assert.equal(rows(), held);
			add(5000, "on the disk");
			held = rows();
			done("stacks.data.move", {
				opId: "auto",
				name: "only",
				to: "disk1",
				stop: true,
			});
			for (const { id } of vm.neod("query", "stacks.data.get", {
				name: "only",
			}).old) {
				const r = vm.neod("mutate", "stacks.data.deleteCopy", { id });
				if (r?.jobId) vm.neod("job", r.jobId);
			}
			assert.equal(vm.sh("docker exec only-only-1 cat /data/mine"), "mine");
			group.note(`${held}\n${picture(vm)}`);
		},
		{ needs: ["U3"] },
	);

	group.case(
		"U5",
		`back to ${OLD} as the page offers it, with that app on the data disk (what happens, S2)`,
		() => {
			const { rollback } = state();
			group.note(`the page offers: ${JSON.stringify(rollback)}`);
			assert.equal(rollback?.version, OLD);
			const last = run(() =>
				vm.neod("mutate", "neoUpdate.rollback", {
					confirm: OLD,
					restoreDatabase: true,
				}),
			);
			group.note(`the run: ${JSON.stringify(last)}`);
			vm.waitNeod(300);
			signIn();
			assert.equal(state().runningVersion, OLD);
			const seen = () =>
				vm.sh(
					"docker inspect pg-db-1 only-only-1 --format '{{.Name}} {{.State.Status}} since {{.State.StartedAt}}, {{range .Mounts}}{{.Name}}{{end}}'; echo \"only has: $(docker exec only-only-1 cat /data/mine 2>&1)\"",
				);
			const count = () =>
				vm.try(
					"docker exec pg-db-1 psql -h localhost -U postgres -Atc \"select count(*), count(*) filter (where pad like 'on the disk%') from t\"",
				).out || "no answer";
			group.note(
				`right after it: ${seen()}; rows, of them written on the disk: ${count()}`,
			);
			group.note(
				`the machines: ${vm.sh("virsh list --all | tail -n +3")}\n${JSON.stringify(vm.neod("query", "machines.list")).slice(0, 1500)}`,
			);
			const deploy = () => {
				for (const name of ["pg", "only"]) {
					const r = vm.neodTry("mutate", "stacks.deploy", {
						name,
						opId: "auto",
						acknowledge: [],
					});
					const job = r.answer
						? vm.neod("job", r.answer.jobId)
						: { state: "refused", message: r.error };
					group.note(`deploy of ${name}: ${job.state}: ${job.message}`);
				}
				pause(20_000);
			};
			deploy();
			group.note(
				`after a deploy: ${seen()}; rows, of them written on the disk: ${count()}`,
			);
			const drives = JSON.stringify(vm.neodTry("query", "disk.drives"));
			group.note(`the drives as ${OLD} shows them: ${drives.slice(0, 3000)}`);
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			pause(30_000);
			group.note(
				`after a restart: ${seen()}; rows: ${count()}; ${vm.sh("findmnt /srv/disks/disk1 || echo 'disk1 is not mounted'")}`,
			);
			// forward again: are the apps' newer data found
			const forward = state().rollback;
			group.note(`forward the page offers: ${JSON.stringify(forward)}`);
			assert.equal(forward?.version, version);
			group.note(
				`the run: ${JSON.stringify(
					run(() =>
						vm.neod("mutate", "neoUpdate.rollback", {
							confirm: version,
							restoreDatabase: forward.needsDatabaseCopy,
						}),
					),
				)}`,
			);
			vm.waitNeod(300);
			if (vm.neodTry("query", "neoUpdate.get").error) signIn();
			assert.equal(state().runningVersion, version);
			pause(60_000);
			const all = () =>
				`${seen()}; rows: ${count()}\ndisks: ${JSON.stringify(vm.neod("query", "disk.data.list"))}\npg: ${JSON.stringify(vm.neodTry("query", "stacks.data.get", { name: "pg" }))}\nonly: ${JSON.stringify(vm.neodTry("query", "stacks.data.get", { name: "only" }))}\n${vm.sh("docker volume ls; ls -la /srv/disks/disk1/neod/apps/* 2>&1 || true")}`;
			group.note(`forward again: ${all()}`);
			deploy();
			group.note(`and deployed there: ${all()}`);
		},
		{ needs: ["U4"] },
	);
}
