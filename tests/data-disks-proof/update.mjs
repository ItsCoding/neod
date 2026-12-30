// The update of a server in use from a published release to this build, through the page's own way (upload, signature, install), then the
// first owner's way (the machines' disks home, a backup, the move tool's check), and the way back to that release (m6 U1 to U6).
// The image is one of its own: base.mjs with the published release (the workflow makes it as plain.qcow2 of this group alone).

import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { setUp, stack, waitDocker, waitState } from "./apps-kit.mjs";
import { content, fileOf, make, move, runsWith } from "./machines.mjs";
import { source } from "./moved.mjs";
import { disk, HERE, IMAGES, OWNER_PASSWORD, pause, Vm, WORK } from "./vm.mjs";

/** The published release this starts from; its image is the one the workflow made. */
const OLD = process.env.DATA_DISKS_PROOF_FROM || "0.1.0-beta.12";
/** Data disks came with beta.12. */
const KNOWS_DISKS = !/^0\.1\.0-beta\.(\d|1[01])$/.test(OLD);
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
	/** The same before the update, for the case that begins there again. */
	let heldFirst = "";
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
		heldFirst = held;
		before = untouched();
		group.note(before);
		group.note(
			`migrations: ${sql("select count(*) from __drizzle_migrations")}; tables: ${sql("select count(*) from sqlite_master where type = 'table'")}`,
		);
		vm.snap("used");
	});

	/** This build, sent and installed through the page. */
	const updateNow = () => {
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
	};

	group.case(
		"U2",
		"the update through the page: everything runs on, nothing else is changed",
		() => {
			updateNow();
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
			// neod looks into the repository after the job's end, and writes the run down then
			vm.until(
				"neod has written the backup of the app down",
				`[ "$(sqlite3 -readonly ${DB} "select count(*) from docker_backup_run r join stack s on s.id = r.stack_id where s.name = 'only' and r.result = 'succeeded'")" -gt 0 ]`,
				90,
			);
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

	const dbAnswers = () =>
		vm.until(
			"the database answers",
			"docker exec pg-db-1 pg_isready -h localhost -U postgres",
			120,
		);
	const only = () => vm.sh("docker exec only-only-1 cat /data/mine");
	const places = () =>
		vm.sh(
			"docker inspect pg-db-1 only-only-1 --format '{{.Name}} {{.State.Status}} since {{.State.StartedAt}}, {{range .Mounts}}{{.Name}}{{end}}'",
		);
	/** Goes to the release the page offers now, and signs in again when the database is an older one. */
	const goTo = (wanted) => {
		const { rollback } = state();
		group.note(`the page offers: ${JSON.stringify(rollback)}`);
		assert.equal(rollback?.version, wanted);
		const last = run(() =>
			vm.neod("mutate", "neoUpdate.rollback", {
				confirm: wanted,
				restoreDatabase: rollback.needsDatabaseCopy,
			}),
		);
		group.note(`the run: ${JSON.stringify(last)}`);
		vm.waitNeod(300);
		if (vm.neodTry("query", "neoUpdate.get").error) signIn();
		assert.equal(state().runningVersion, wanted);
	};

	group.case(
		"U4",
		`with nothing moved: back to ${OLD}, whose apps run and are deployed with their data, and forward again`,
		() => {
			vm.snap("home");
			const whole = (when) => {
				dbAnswers();
				group.note(`${when}: ${places()}`);
				assert.equal(rows(), held, when);
				assert.equal(only(), "mine", when);
				for (const [name] of MACHINES)
					assert.match(vm.sh(`virsh domstate ${name}`), /running/, when);
			};
			goTo(OLD);
			whole("right after it");
			for (const name of ["pg", "only"])
				done("stacks.deploy", { name, opId: "auto", acknowledge: [] });
			whole("after a deploy");
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			for (const [name] of MACHINES) runsWith(vm, 4, name, 300);
			whole("after a restart");
			goTo(version);
			whole("forward again");
		},
		{ needs: ["U3"] },
	);

	group.case(
		"U5",
		"an app's data was moved to a data disk, and back: Roll back is refused both times and names that app alone",
		() => {
			vm.back("home");
			vm.waitNeod();
			waitDocker(vm);
			dbAnswers();
			vm.plug(data);
			vm.dev("one");
			setUp(vm, "one", "Data one");
			waitState(vm, "ready");
			for (const to of ["disk1", "system"]) {
				done("stacks.data.move", { opId: "auto", name: "pg", to, stop: true });
				dbAnswers();
				assert.equal(rows(), held);
				add(1, `on ${to}`);
				held = rows();
				group.note(`on ${to}: ${places()}; ${held}`);
				vm.neod("confirm");
				const { runningVersion, rollback } = state();
				const r = vm.neodTry("mutate", "neoUpdate.rollback", {
					confirm: rollback.version,
					restoreDatabase: true,
				});
				group.note(`Roll back: ${JSON.stringify(r)}`);
				assert.equal(rollback.version, OLD);
				assert.match(
					r.error ?? "",
					/The data of pg was moved and lies in new volumes now, also when it is on the system disk again/,
				);
				assert.doesNotMatch(r.error, /only|alpha|beta/);
				pause(10_000);
				assert.equal(state().active, null);
				assert.equal(state().runningVersion, runningVersion);
				assert.equal(rows(), held);
				assert.equal(only(), "mine");
			}
		},
		{ needs: ["U4"] },
	);

	if (KNOWS_DISKS)
		group.case(
			"U6",
			`an app's data was on a data disk already with ${OLD}: the update, back and forward again leave it there`,
			() => {
				vm.unplug("one");
				vm.back("used");
				vm.waitNeod();
				waitDocker(vm);
				dbAnswers();
				held = heldFirst;
				assert.equal(rows(), held);
				vm.plug({ id: "two", file: disk("update-two", { gib: 4 }) });
				setUp(vm, "two", "Data two");
				const { diskId } = waitState(vm, "ready");
				done("stacks.data.move", {
					opId: "auto",
					name: "pg",
					to: "disk1",
					stop: true,
				});
				dbAnswers();
				assert.equal(rows(), held);
				add(1, "on the disk");
				held = rows();
				const mounted = () =>
					vm.sh("docker inspect pg-db-1 --format '{{json .Mounts}}'");
				const place = mounted();
				const whole = (when) => {
					assert.equal(waitState(vm, "ready").diskId, diskId, when);
					dbAnswers();
					group.note(`${when}: ${places()}`);
					assert.equal(rows(), held, when);
					assert.equal(only(), "mine", when);
					assert.equal(mounted(), place, when);
				};
				whole("before the update");
				updateNow();
				whole("after the update");
				vm.reboot();
				vm.waitNeod();
				waitDocker(vm);
				whole("after a restart");
				done("stacks.deploy", { name: "pg", opId: "auto", acknowledge: [] });
				whole("after a deploy");
				// the copy beta.12 left on the system disk; neod knew nothing then of whether a copy is whole
				const copy = () =>
					sql(
						"select id || ' ' || why || ' ' || ifnull(whole, 'not known') from stack_data_old",
					);
				const offered = () => {
					const v = vm.neod("query", "stacks.data.get", { name: "pg" });
					group.note(
						`${copy()}; the page: ${JSON.stringify({ away: v.away, other: v.other, old: v.old })}`,
					);
					assert.equal(v.old.length, 1, "it is still listed");
					assert(v.away, "the app waits for its disk");
					return v.other;
				};
				assert.match(copy(), / moved not known$/);
				const two = vm.unplug("two");
				waitState(vm, "missing");
				assert(offered(), "a copy the app was moved away from is offered");
				// as beta.12 lists a copy of a move that was ended in the middle
				const change = (why) =>
					vm.sh(`sqlite3 ${DB} "update stack_data_old set why = '${why}'"`);
				change("tried");
				assert.equal(offered(), null, "one that may be a part is not");
				change("moved");
				/** Plugged in, and "Look again" when neod did not connect it by itself. */
				const again = (when) => {
					const at = vm.sh("date '+%F %T'");
					vm.plug(two);
					vm.dev("two");
					pause(45_000);
					const { state: now } = vm
						.neod("query", "disk.data.list")
						.disks.find((d) => d.slot === "disk1");
					group.note(
						`${when}, 45 s after it was plugged in: ${now}\n${vm.sh(
							`journalctl --since '${at}' --no-pager -o short-precise | grep -v 'op=datadisk.status' | grep -i 'op=datadisk\\|did not connect\\|srv-disks\\|EXT4-fs\\|Attached SCSI disk' | cut -c1-300 | tail -n 20 || true`,
						)}`,
					);
					if (now !== "ready")
						vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
				};
				again("the app's container still had the dead mount open");
				whole("after its disk was away");
				const dev = vm.sh(
					'basename "$(readlink -f "$(findmnt -no SOURCE /srv/disks/disk1)")"',
				);
				vm.unplug("two");
				waitState(vm, "missing");
				vm.until("the dead mount is gone", `[ ! -e /sys/fs/ext4/${dev} ]`, 180);
				again("the dead mount was gone");
				whole("after its disk was away once more");
				goTo(OLD);
				whole(`back to ${OLD}`);
				done("stacks.deploy", { name: "pg", opId: "auto", acknowledge: [] });
				whole("after a deploy there");
				goTo(version);
				whole("forward again");
				done("stacks.data.move", {
					opId: "auto",
					name: "pg",
					to: "system",
					stop: true,
				});
				dbAnswers();
				assert.equal(rows(), held, "after the move home");
			},
			{ needs: ["U5"] },
		);
}
