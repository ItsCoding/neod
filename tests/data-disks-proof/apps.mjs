// The data of apps on a data disk, with the real Docker, Compose and PostgreSQL (m6 cases A1 to A10, A13, S4).

import assert from "node:assert/strict";
import { join } from "node:path";
import {
	action,
	boot,
	listed,
	machine,
	setUp,
	stack,
	waitDocker,
	waitState,
} from "./apps-kit.mjs";
import { HERE, pause } from "./vm.mjs";

const APPS = "/srv/disks/disk1/neod/apps";
// a row five times a second, so that a database that came back older than it was shows
export const PG = `services:
  db:
    image: postgres:17-alpine
    restart: always
    environment: { POSTGRES_HOST_AUTH_METHOD: trust }
    volumes: ["db:/var/lib/postgresql/data"]
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U postgres"], interval: 2s, retries: 30 }
  writer:
    image: postgres:17-alpine
    restart: always
    depends_on: { db: { condition: service_healthy } }
    stop_grace_period: 1s
    command: >-
      sh -c "psql -h db -U postgres -c 'create table if not exists t (id bigserial primary key, at timestamptz default now(), pad text)';
      while :; do psql -q -h db -U postgres -c 'insert into t (pad) values (repeat(md5(random()::text), 20))' || sleep 1; sleep 0.2; done"
volumes: { db: {} }
`;
/** The same with a service that has no volume at all. The writer has one without a name: its image asks for it. */
const PG_IDLE = PG.replace(
	"volumes: { db: {} }",
	`  idle:
    image: busybox:1.37
    restart: always
    depends_on: [writer]
    command: sleep 86400
    stop_grace_period: 1s
volumes: { db: {} }`,
);
/** And with a service that was stopped on purpose, and one that ran once and ended. */
const PG_STOPPED = PG_IDLE.replace(
	"volumes: { db: {} }",
	`  halt:
    image: busybox:1.37
    restart: unless-stopped
    depends_on: { task: { condition: service_completed_successfully } }
    command: sleep 86400
    stop_grace_period: 1s
  task:
    image: busybox:1.37
    restart: "no"
    labels: { neo.oneshot: "1" }
    command: "true"
volumes: { db: {} }`,
);
const FILES = `services:
  files:
    image: busybox:1.37
    restart: always
    user: "1000:1000"
    command: sleep 86400
    stop_grace_period: 1s
    volumes: ["./files:/files", "many:/many"]
volumes: { many: {} }
`;

const rows = (vm) =>
	Number(
		vm.sh("docker exec pg-db-1 psql -U postgres -Atc 'select count(*) from t'"),
	);
/** The app's database by its labels: a cut in the middle of Compose's exchange of a container can leave it with Compose's name for the time between. */
const dbOf = (name) =>
	`$(docker ps -aq -f label=com.docker.compose.project=${name} -f label=com.docker.compose.service=db | head -n 1)`;
/** What the first 60,000 rows hold, as it was when it was first asked for: the same after every move, cut and start. */
const held = new Map();
const intact = (vm, name) => {
	const now = vm.sh(
		`docker exec ${dbOf(name)} psql -U postgres -Atc "select count(*) || ' ' || md5(string_agg(md5(id || pad), '' order by id)) from t where id <= 60000"`,
	);
	const key = `${vm.name}/${name}`;
	if (!held.has(key)) held.set(key, now);
	assert.equal(now, held.get(key), "the rows the database had");
};
const grows = (vm, from, limitS = 180, name = "pg") => {
	const end = Date.now() + limitS * 1000;
	let now = -1;
	while (Date.now() < end) {
		const r = vm.try(
			`docker exec ${dbOf(name)} psql -U postgres -Atc 'select count(*) from t'`,
		);
		now = r.code === 0 ? Number(r.out) : -1;
		if (now > from) {
			if (now > 60_000) intact(vm, name);
			return now;
		}
		pause(2000);
	}
	throw new Error(
		`the database does not go on: ${now} rows, ${from} were there`,
	);
};
/** The volumes of the app's container, each with the folder it is bound to. */
const placeOf = (vm, name = "pg") =>
	vm.sh(
		`for v in $(docker inspect ${name === "files" ? "files-files-1" : dbOf(name)} --format '{{range .Mounts}}{{.Name}} {{end}}'); do docker volume inspect "$v" --format '{{.Name}} {{index .Options "device"}}'; done`,
	);
export const view = (vm, name = "pg") =>
	vm.neod("query", "stacks.data.get", { name });
export function move(vm, to, name = "pg") {
	const r = vm.neod("mutate", "stacks.data.move", {
		opId: "auto",
		name,
		to,
		stop: true,
	});
	const job = vm.neod("job", r.jobId);
	noStreamLeft(vm);
	return job;
}
/** neod listens to `docker events` while it switches an app (packages/host/src/docker/follow.ts); nothing of that is left after the move. */
export function noStreamLeft(vm) {
	vm.until(
		"neod's live look at Docker's events has ended",
		"! pgrep -f -- 'events --since 1970' >/dev/null",
		15,
	);
}
/** What Docker has of the app's data: every volume with its device and labels, what is mounted, what lies in each folder. */
const facts = (vm, name = "pg") =>
	vm.sh(`docker volume ls -q | grep -v '^[0-9a-f]\\{64\\}$' | while read -r v; do docker volume inspect "$v" --format '{{.Name}} at {{.CreatedAt}} options {{json .Options}} labels {{json .Labels}}'; done
docker ps -a --format '{{.Names}} {{.Status}}'
docker inspect ${name}-db-1 --format 'mounts {{json .Mounts}}'
docker exec ${name}-db-1 grep postgresql /proc/self/mountinfo || true
du -sm ${APPS}/${name}/* /var/lib/docker/volumes/*/_data 2>/dev/null || true`);
const watch = (vm) =>
	vm.sh(
		'systemctl is-active -q proof-events || systemd-run -q --unit proof-events sh -c "exec docker events --filter type=volume --filter type=container --format \'{{.Time}} {{.Type}} {{.Action}} {{.Actor.ID}} {{index .Actor.Attributes \\"name\\"}} {{index .Actor.Attributes \\"container\\"}}\' >/root/proof/events"',
	);
const watched = (vm) =>
	vm.try("grep -v -e exec_ -e health_status /root/proof/events | tail -n 120")
		.out;
const pgOnDisk = (vm, name = "pg") =>
	placeOf(vm, name).includes(`/neod/apps/${name}/`);

export function startWith(group, name, image) {
	const { vm, data } = machine(group, name, image, { gib: 4 });
	boot(vm);
	waitDocker(vm);
	setUp(vm, "one", "Data one");
	waitState(vm, "ready");
	return { vm, data };
}

function everyday(group, image) {
	const id = (n) => (image === "plain" ? n : `S4.${n}`);
	let vm;
	let data;
	let count = 0;

	/** One move, and the database goes on with every row it had; the old copy is deleted then. */
	const moved = (to, name = "pg") => {
		const job = move(vm, to, name);
		group.note(`to ${to}: ${job.state}\n${job.log.join("\n")}`);
		group.note(facts(vm, name));
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		try {
			count = grows(vm, count, 60, name);
		} catch (error) {
			group.note(`Docker's events:\n${watched(vm)}`);
			throw error;
		}
		group.note(placeOf(vm, name));
		assert.equal(pgOnDisk(vm, name), to === "disk1");
		const old = view(vm, name).old;
		group.note(`old copies: ${JSON.stringify(old)}`);
		for (const one of old) {
			const r = vm.neod("mutate", "stacks.data.deleteCopy", { id: one.id });
			if (r?.jobId) assert.equal(vm.neod("job", r.jobId).state, "succeeded");
		}
	};
	const fill = (name = "pg") =>
		vm.sh(
			`docker exec ${name}-db-1 psql -h localhost -U postgres -c "insert into t (pad) select repeat(md5(g::text), 40) from generate_series(1, 60000) g"`,
			{ timeoutS: 300 },
		);

	group.case(id("A2"), "PostgreSQL moved to the disk", () => {
		({ vm, data } = startWith(group, `apps-${image}`, image));
		stack(vm, "pg", PG);
		watch(vm);
		fill();
		count = grows(vm, 60_000);
		moved("disk1");
		assert.equal(
			vm.sh("docker exec pg-db-1 stat -c '%U %a' /var/lib/postgresql/data"),
			"postgres 700",
		);
		group.note(vm.sh(`ls -lan ${APPS}/pg`));
	});

	group.case(
		id("A1"),
		"a start without the disk: the app does not start, no folder is made",
		() => {
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			boot(vm);
			waitDocker(vm);
			waitState(vm, "missing");
			pause(40_000);
			group.note(vm.sh("docker ps -a --format '{{.Names}} {{.Status}}'"));
			const r = vm.try("docker start pg-db-1");
			group.note(`docker start by hand: exit ${r.code} ${r.err.trim()}`);
			assert.notEqual(r.code, 0);
			assert.equal(vm.sh("ls -A /srv/disks/disk1"), "");
			assert.equal(
				vm.sh("docker inspect -f '{{.State.Running}}' pg-db-1"),
				"false",
			);
			const up = vm.neodTry("mutate", "stacks.action", {
				name: "pg",
				action: "up",
				opId: "auto",
			});
			const upJob = up.answer?.jobId ? vm.neod("job", up.answer.jobId) : up;
			group.note(`up in the panel: ${JSON.stringify(upJob).slice(0, 500)}`);
			assert.notEqual(upJob.state, "succeeded");
			assert.equal(vm.sh("ls -A /srv/disks/disk1"), "");
		},
		{ needs: [id("A2")] },
	);

	group.case(
		id("A6"),
		"the disk comes late: the app is started once, with all its data",
		() => {
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready") {
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
				group.note("connected by 'Try again'");
			}
			waitState(vm, "ready");
			count = grows(vm, count, 240);
			const started = vm.sh("docker inspect -f '{{.State.StartedAt}}' pg-db-1");
			pause(60_000);
			assert.equal(
				vm.sh(
					"docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' pg-db-1",
				),
				`${started} 0`,
				"started once",
			);
			// a restart with the disk there: Docker's own restart policy
			vm.reboot();
			vm.waitNeod();
			waitDocker(vm);
			count = grows(vm, count, 240);
			assert(pgOnDisk(vm));
		},
		{ needs: [id("A1")] },
	);

	group.case(
		id("A7"),
		"pulled while the app runs, and back: the app has the new mount",
		() => {
			vm.unplug("one");
			waitState(vm, "missing");
			pause(40_000);
			group.note(
				vm.sh(
					"docker ps -a --format '{{.Names}} {{.Status}}'; findmnt -l | grep -e disk1 -e pg_ -e volumes || echo 'no mount is left'",
				),
			);
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				group.note(
					JSON.stringify(
						vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" }),
					),
				);
			waitState(vm, "ready");
			// what was not flushed when it was pulled may be gone, no more than that
			const now = grows(vm, count, 240);
			group.note(`${count} rows before, ${now} now`);
			const same = vm
				.sh(
					"stat -c %d /srv/disks/disk1; docker exec pg-db-1 stat -c %d /var/lib/postgresql/data | tr -d '\\r'",
				)
				.split("\n");
			assert.equal(
				same[0],
				same[1],
				"the container sees the disk that is mounted now",
			);
			count = now;
		},
		{ needs: [id("A6")] },
	);

	if (image !== "plain") return;

	group.case(
		"A9",
		"links, access lists, attributes, holes and odd names survive a move",
		() => {
			stack(vm, "files", FILES);
			vm.sh(`d=/srv/stacks/files/files; m="$(docker volume inspect files_many -f '{{.Mountpoint}}')"
for t in "$d" "$m"; do
cd "$t"; mkdir -p a/b; echo one >a/one; ln a/one a/b/hard; ln -s ../nowhere a/link; truncate -s 200M sparse; printf x | dd of=sparse bs=1 seek=100M conv=notrunc status=none
setfacl -m u:1234:rwx a/one; setfattr -n user.k -v v a/one; mkfifo pipe; touch "$(printf 'odd\\nname')" 'b\\\\ack' -d @1.123456789; chown -R 1000:1000 .; chown 70:70 a/b; chmod 4711 a/b; chmod 0 sparse
done
cd "$m"; mkdir small; cd small; seq 1 20000 | xargs touch; chown -R 1000:1000 .`);
			// one line per name in the order of the names; the size of a folder is the file system's own business
			const shape = (root, to) =>
				vm.sh(
					`cd ${root}; { find . -type d -printf '%P|%y|%m|%U:%G|%n|%T@\\0' -o -printf '%P|%y|%m|%U:%G|%s|%n|%l|%T@\\0' | sort -z | tr '\\0\\n' '\\n?'
find . ! -type l -print0 | sort -z | xargs -0 getfacl -n -p; find . -print0 | sort -z | xargs -0 getfattr -h -d -m user; find . -type f -print0 | sort -z | xargs -0 sha256sum
du -s --block-size=1M sparse; [ a/one -ef a/b/hard ] && echo hard; } >/root/proof/${to}; grep -c . /root/proof/${to}`,
				);
			action(vm, "files", "stop");
			shape("/srv/stacks/files/files", "was-dir");
			shape(
				"$(docker volume inspect files_many -f '{{.Mountpoint}}')",
				"was-vol",
			);
			const job = move(vm, "disk1", "files");
			group.note(`${job.state}\n${job.log.join("\n")}`);
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			group.note(vm.sh(`ls ${APPS}/files`));
			for (const kind of ["dir", "vol"]) {
				group.note(shape(`${APPS}/files/${kind}-*`, `now-${kind}`));
				assert.equal(
					vm.sh(
						`diff /root/proof/was-${kind} /root/proof/now-${kind} | head -n 40 || true`,
					),
					"",
				);
			}
			action(vm, "files", "up");
			vm.sh(
				"docker exec files-files-1 sh -c 'echo w >/files/w && echo w >/many/w'",
			);
		},
		{ needs: ["A7"] },
	);

	group.case(
		"A8",
		"a mount below the app's folder is refused",
		() => {
			stack(
				vm,
				"below",
				FILES.replaceAll("files:", "below:").replace(
					"./below:/files",
					"./files:/files",
				),
			);
			vm.sh(
				"mkdir -p /srv/stacks/below/files/media; mount -t tmpfs none /srv/stacks/below/files/media; echo film >/srv/stacks/below/files/media/film",
			);
			const r = vm.neodTry("mutate", "stacks.data.move", {
				opId: "auto",
				name: "below",
				to: "disk1",
				stop: true,
			});
			const job = r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
			group.note(JSON.stringify(job).slice(0, 1200));
			vm.try("umount /srv/stacks/below/files/media");
			assert.notEqual(
				job.state,
				"succeeded",
				"the files below the mount are not in the copy, and nobody is told",
			);
		},
		{ needs: ["A7"] },
	);

	group.case(
		"A10",
		"docker volume prune with the app down leaves its data",
		() => {
			count = rows(vm);
			action(vm, "pg", "down");
			group.note(vm.sh("docker volume prune --all --force"));
			assert.equal(vm.sh(`ls ${APPS}/pg | wc -l`), "1");
			action(vm, "pg", "up");
			count = grows(vm, count - 1, 240);
		},
		{ needs: ["A7"] },
	);

	group.case(
		"A5",
		"the target is full in the middle of the copy: the app goes on where it was",
		() => {
			let job = move(vm, "system");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			for (const one of view(vm).old)
				vm.neod(
					"job",
					vm.neod("mutate", "stacks.data.deleteCopy", { id: one.id }).jobId,
				);
			count = grows(vm, rows(vm));
			vm.sh(
				`systemd-run --quiet --unit=proof-fill bash -c 'until ls -d ${APPS}/pg/* >/dev/null 2>&1; do sleep 0.01; done; fallocate -l $(( $(df -B1 --output=avail /srv/disks/disk1 | tail -n 1) - 20000000 )) /srv/disks/disk1/fill || dd if=/dev/zero of=/srv/disks/disk1/fill bs=1M'`,
			);
			job = move(vm, "disk1");
			group.note(`${job.state}: ${job.message}\n${job.log.join("\n")}`);
			vm.sh(
				"systemctl stop proof-fill 2>/dev/null || true; rm -f /srv/disks/disk1/fill",
			);
			assert.equal(job.state, "failed");
			count = grows(vm, count);
			assert(!pgOnDisk(vm));
			assert.equal(
				vm.sh(`ls -A ${APPS}/pg 2>/dev/null || true`),
				"",
				"nothing of the copy is left",
			);
			job = move(vm, "disk1");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			count = grows(vm, count);
		},
		{ needs: ["A10"] },
	);

	group.case(
		"A13",
		"Docker's images and app data on one disk: everything starts once when it is back",
		() => {
			const { jobId } = vm.neod("mutate", "disk.docker.move", {
				to: "disk1",
				stopApps: true,
			});
			const job = vm.neod("job", jobId);
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			count = grows(vm, count);
			vm.off();
			vm.disks = vm.disks.filter((d) => d !== data);
			boot(vm);
			waitState(vm, "missing");
			pause(10_000);
			vm.plug(data);
			vm.dev("one");
			pause(15_000);
			if (listed(vm).state !== "ready")
				vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			waitState(vm, "ready");
			waitDocker(vm);
			count = grows(vm, count, 300);
			const started = vm.sh("docker inspect -f '{{.State.StartedAt}}' pg-db-1");
			pause(90_000);
			assert.equal(
				vm.sh(
					"docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' pg-db-1",
				),
				`${started} 0`,
				"started once",
			);
		},
		{ needs: ["A5"] },
	);

	group.case(
		id("A2b"),
		"back to the system disk, and to the data disk a second time",
		() => {
			watch(vm);
			stack(vm, "twice", PG);
			fill("twice");
			count = grows(vm, 60_000, 180, "twice");
			for (const to of ["disk1", "system", "disk1"]) moved(to, "twice");
		},
		{ needs: [id("A2")] },
	);

	group.case(
		id("A2c"),
		"a volume of an older Compose (its labels, no hash of its configuration) moved to the disk",
		() => {
			watch(vm);
			vm.sh(
				"docker volume create --label com.docker.compose.project=older --label com.docker.compose.volume=db --label com.docker.compose.version=2.20.0 older_db",
			);
			stack(vm, "older", PG);
			fill("older");
			count = grows(vm, 60_000, 180, "older");
			moved("disk1", "older");
		},
		{ needs: [id("A2")] },
	);
}
export const apps = (group) => everyday(group, "plain");
export const appsEnc = (group) => everyday(group, "encrypted");

/**
 * Where the databases ran since `from` (the guest's clock, in seconds) and the last row seen on each volume (guest/see-rows.sh).
 */
export const written = (vm, from) => {
	const lines = vm
		.sh("cat /run/proof-rows.log 2>/dev/null || true")
		.split("\n")
		.map((l) => l.split(" "));
	const starts = lines
		.filter((l) => l[0] === "start" && Date.parse(l[1]) / 1000 > from)
		.map(([, at, id, volume]) => ({ at, id, volume }));
	const last = new Map();
	for (const [kind, at, volume, count, id, rowAt] of lines)
		if (kind === "rows" && Number(at) > from && Number(rowAt) > from)
			last.set(volume, { count, id, rowAt });
	return { starts, last };
};
/** The volume the app's database has, whether it runs or not. */
export const volumeNow = (vm) =>
	vm.sh(
		"docker ps -aq -f label=com.docker.compose.project=pg -f label=com.docker.compose.service=db | xargs -r docker inspect --format '{{range .Mounts}}{{.Name}}{{end}}'",
	);

/**
 * A3 and A4: the power, or neod, goes at each step of the move, both ways. `dirs`: one way only. `times`: how often each cut of the sorts with
 * Compose's name of the time between.
 */
function cuts(
	group,
	kill,
	sort = "",
	{ dirs, times = { made: 2, db: 2, writer: 5, idle: 5 } } = {},
) {
	const letter = `${kill ? "A4" : "A3"}${sort}`;
	const { vm } = machine(group, group.name, "plain", {
		gib: 4,
		memory: 5120,
	});
	let override = "";
	/** With services that do not run: `t` cuts while Compose makes those anew, `s` while it does so with the others. */
	const stopped = sort === "s" || sort === "t";
	/** The app is off when it is moved, and started by hand after the cut. */
	const off = sort === "o" || sort === "u";
	/** What is written while Docker, on its own, runs the app on one of the two copies: `r` is an app that ran before the move. */
	const watched = off || sort === "r";
	const named = ["n", "i"].includes(sort) || watched || stopped;
	let twins = 0;
	/** What Docker does at its start with this app when it was stopped, without any move. */
	let bySelf = "";
	const services = named ? "3" : "2";
	const APP = stopped
		? PG_STOPPED
		: sort === "u"
			? PG_IDLE.replaceAll("restart: always", "restart: unless-stopped")
			: named
				? PG_IDLE
				: PG;
	let strangers = "";
	/** What lies in the writer's volume without a name: Compose hands it on from container to container. */
	const carried = () =>
		vm.sh(
			"docker exec $(docker ps -q -f label=com.docker.compose.project=pg -f label=com.docker.compose.service=writer) cat /var/lib/postgresql/data/word",
		);
	/** The name of that volume, whatever state the containers of the writer are in (one line for each). */
	const volumeOf = () =>
		vm.sh(
			"docker ps -aq -f label=com.docker.compose.project=pg -f label=com.docker.compose.service=writer | xargs -r docker inspect --format '{{range .Mounts}}{{.Name}}{{end}}'",
		);
	/** The two services that do not run, and shall not: their containers and when they were started. */
	const resting = () =>
		stopped ? vm.sh("/root/proof/see-containers.sh resting pg") : "";
	const theirs = () =>
		vm.sh(
			"docker inspect pg-once other-never other-stopped --format '{{.Name}} {{.Id}} {{.State.Status}} {{.State.StartedAt}}'",
		);
	group.case(`${letter}.0`, "PostgreSQL on the system disk", () => {
		boot(vm);
		waitDocker(vm);
		setUp(vm, "one", "Data one");
		stack(vm, "pg", APP);
		vm.sh(
			'docker exec pg-db-1 psql -h localhost -U postgres -c "insert into t (pad) select repeat(md5(g::text), 40) from generate_series(1, 150000) g"',
			{ timeoutS: 300 },
		);
		grows(vm, 150_000);
		override = vm.sh(
			"find / -xdev -name override.yaml -path '*neo*' 2>/dev/null | head -n 1",
		);
		assert.notEqual(override, "");
		if (named) {
			vm.sh(
				"docker exec pg-writer-1 sh -c 'echo carried >/var/lib/postgresql/data/word; sync'",
			);
			// nobody's business but the owner's: one of this app that ran and ended, one of another project that never ran, one that was stopped
			vm.sh(`docker run --name pg-once --label com.docker.compose.project=pg --label com.docker.compose.service=once --label com.docker.compose.oneoff=True --label neo.oneshot=1 busybox:1.37 true
docker create --name other-never --label com.docker.compose.project=other --label com.docker.compose.service=never busybox:1.37 true
docker run -d --name other-stopped --label com.docker.compose.project=other --label com.docker.compose.service=stopped busybox:1.37 sleep 86400; docker stop -t 0 other-stopped; sync`);
			strangers = theirs();
			group.note(strangers);
			vm.put(
				join(HERE, "guest/see-containers.sh"),
				"/root/proof/see-containers.sh",
				"0755",
			);
			// what neod hears from Compose while it settles a move goes to its journal
			if (watched) {
				vm.put(
					join(HERE, "guest/see-rows.sh"),
					"/root/proof/see-rows.sh",
					"0755",
				);
				vm.sh("/root/proof/see-rows.sh install pg");
			}
			vm.sh(`/root/proof/see-containers.sh install pg
f="$(ls /opt/neo/releases/*/app/dist/stacks/data/move.js)"
sed -i 's/const log = opts.log ?? (() => { });/const log = opts.log ?? ((line) => console.error("settle:", line));/' "$f"; grep -q '"settle:"' "$f"
${
	// neod's watch starts a whole app on a data disk again when a part of it is down, on purpose or not; here only the settling is looked at
	stopped
		? `f="$(ls /opt/neo/releases/*/app/dist/stacks/nas-watch.js)"; sed -i 's/if (!bad && total > running)$/if (false)/' "$f"; grep -q 'if (false)' "$f"; docker stop pg-halt-1`
		: ""
}
systemctl restart neo; sync`);
			vm.waitNeod();
			group.note(resting());
		}
		vm.snap("system");
		const job = move(vm, "disk1");
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		for (const one of view(vm).old)
			vm.neod(
				"job",
				vm.neod("mutate", "stacks.data.deleteCopy", { id: one.id }).jobId,
			);
		grows(vm, 150_000);
		vm.snap("disk1");
	});
	const switched = (to) =>
		to === "disk1"
			? `says('${override}', 'neod/apps')`
			: `there('${override}') and not says('${override}', 'neod/apps')`;
	const points = (to) => [
		["in the copy", "runs('data_copy.py copy')", 0.3, "old"],
		["in the comparison", "runs('data_copy.py compare')", 0.1, "old"],
		["the override is written", switched(to), 0, null],
		["the containers are made anew", switched(to), 0.7, null],
		["just before the start", switched(to), 1.5, null],
		["the app starts there", `${switched(to)} and runs('postgres')`, 0, null],
		[
			"the app has run there for 5 s",
			`${switched(to)} and runs('postgres')`,
			5,
			"new",
		],
	];
	// closer together, where the containers are made anew
	const closer = (to) =>
		[0.2, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.1, 1.3].map((delayS) => [
			`${delayS} s after the override is written`,
			switched(to),
			delayS,
			null,
		]);
	const between = (service) => `container('[0-9a-f]{12}_pg-${service}-1')`;
	/** The new container is made beside the old one; and the old one is removed, and the new one still has the name of the time between (F7). */
	const names = (to) =>
		(sort === "i"
			? [["idle", times.idle, true]]
			: sort === "t"
				? [
						["halt", times.halt, false],
						["task", times.task, false],
					]
				: [
						["db", times.made, false],
						["db", times.db, true],
						["writer", times.writer, true],
					]
		).flatMap(([service, count, removed]) =>
			Array.from({ length: count }, (_, i) => [
				`${removed ? `the new ${service} has no name of its own yet` : `the new ${service} is made, the old one is there`} (${i + 1})`,
				`${switched(to)} and ${between(service)} and ${removed ? "not " : ""}container('pg-${service}-1')`,
				0,
				null,
			]),
		);
	/** The app's containers by their labels: each service once, running. After such a cut one may keep Compose's name of the time between. */
	const containers = () =>
		vm.sh(
			`docker ps -a --filter label=com.docker.compose.project=pg --format '{{.Label "com.docker.compose.service"}} {{.State}}' | grep -v '^once \\|^task \\|^halt ' | sort`,
		);
	const right = () =>
		["db", ...(named ? ["idle"] : []), "writer"]
			.map((service) => `${service} running`)
			.join("\n");
	const oddNames = () =>
		vm.sh(
			"docker ps -a --filter label=com.docker.compose.project=pg --format '{{.Names}}' | grep '^[0-9a-f]\\{12\\}_' || true",
		);
	/** With the power, and with a restart of Docker alone, while the app has two copies. */
	const both = (to) => [
		[
			"Docker restarts in the copy",
			"runs('data_copy.py copy')",
			0.3,
			null,
			"docker",
		],
		[
			"Docker restarts in the comparison",
			"runs('data_copy.py compare')",
			0.1,
			null,
			"docker",
		],
		["in the copy", "runs('data_copy.py copy')", 0.3, null],
		[
			"switched, every container is the old one",
			`${switched(to)} and not ${between("db")}`,
			0,
			null,
		],
		...names(to),
	];
	const all =
		{ "": points, f: closer, o: both, u: both, r: both }[sort] ?? names;
	if (off)
		group.case(
			`${letter}.off`,
			"without a move: the app is stopped and the system starts again",
			() => {
				vm.back("system");
				vm.waitNeod();
				waitDocker(vm);
				action(vm, "pg", "stop");
				vm.reboot();
				vm.waitNeod();
				waitDocker(vm);
				pause(60_000);
				bySelf = containers();
				group.note(bySelf);
			},
			{ needs: [`${letter}.0`] },
		);
	let n = 0;
	for (const to of dirs ?? (sort ? ["system", "disk1"] : ["disk1", "system"]))
		for (const i of all(to).keys()) {
			n++;
			const what = all(to)[i][0];
			group.case(
				`${letter}.${n}`,
				`${all(to)[i][4] ? "" : kill ? "neod killed " : "power cut "}on the way to ${to}: ${what}`,
				() => {
					const [, condition, delayS, side, how = kill ? "kill" : ""] =
						all(to)[i];
					vm.back(to === "disk1" ? "system" : "disk1");
					vm.waitNeod();
					waitDocker(vm);
					const before = grows(vm, 150_000);
					const volumeBefore = named ? volumeOf() : "";
					if (off) action(vm, "pg", "stop");
					let started;
					const begin = () => {
						started = vm.neod("mutate", "stacks.data.move", {
							opId: "auto",
							name: "pg",
							to,
							stop: true,
						});
					};
					const begun = Number(vm.sh("date +%s"));
					assert(
						vm.cutWhen(condition, begin, { delayS, how }),
						"the moment did not come",
					);
					vm.waitNeod();
					waitDocker(vm);
					// neod waits up to five minutes for an app to come up
					const from = Date.now();
					// five tries of five minutes and one between them at the most
					const end = from + (named ? 2_100_000 : 420_000);
					let v = view(vm);
					while ((v.jobId || v.blocked) && Date.now() < end) {
						pause(3000);
						v = view(vm);
					}
					const tookS = Math.round((Date.now() - from) / 1000);
					let there = "";
					let seen;
					if (watched) {
						there = containers();
						seen = written(vm, begun);
						group.note(
							`before Start:\n${there}\nthe app has: ${volumeNow(vm)}\nthe database started: ${JSON.stringify(seen.starts)}\nthe last row seen on each: ${JSON.stringify([...seen.last])}\nthe list: ${JSON.stringify(v.old)}`,
						);
						group.note(
							vm.sh(
								"journalctl -b -u neo --no-pager -o short-precise | grep -i 'settle\\|cut off\\|the move' | grep -v 'incoming request\\|request completed' | cut -c1-260 | tail -n 24 || true",
							),
						);
						if (how === "docker")
							group.note(
								`the job: ${JSON.stringify(vm.neod("job", started.jobId)).slice(0, 1200)}`,
							);
					}
					if (off) {
						assert.equal(
							there.split("\n").length,
							Number(services),
							"one container for each service",
						);
						action(vm, "pg", "up");
						assert.equal(containers(), right(), "after the first Start");
					}
					// not before: until it is settled neod may stop the database to finish the switch
					const now = grows(vm, before, 240);
					const at = pgOnDisk(vm) ? "disk1" : "system";
					group.note(
						vm.sh(
							"docker ps -a --format '{{.Names}} {{.Status}}'; docker inspect pg-db-1 --format 'pg-db-1 is there' || true",
						),
					);
					group.note(
						`${before} rows, now ${now}; at ${at}; blocked ${v.blocked}; old copies ${JSON.stringify(v.old)}`,
					);
					group.note(`settled ${tookS} s after neod answered`);
					if (watched) {
						const has = volumeNow(vm);
						const lost = [];
						for (const [volume, { id, rowAt, count }] of seen.last) {
							const there = vm.sh(
								`docker exec $(docker ps -q -f label=com.docker.compose.project=pg -f label=com.docker.compose.service=db) psql -U postgres -Atc "select count(*) from t where id = ${id} and extract(epoch from at) = ${rowAt}"`,
							);
							group.note(
								`row ${id} of ${count}, written on ${volume}, is ${there === "1" ? "" : "NOT "}in what the app has (${has})`,
							);
							if (there !== "1") lost.push(volume);
						}
						assert.deepEqual(lost, [], "what was written is in the app");
					}
					if (named) {
						group.note(
							`what Docker lost: ${vm.sh("journalctl -b -u docker --no-pager | grep -o 'RW layer for container [0-9a-f]*\\|RWLayer of container [0-9a-f]*' | sort -u || true") || "nothing"}`,
						);
						assert.equal(theirs(), strangers, "no other container is touched");
						if (stopped) {
							// finishing the switch may make them anew (move.ts, `forward`); started they must not be, and none may be missing
							const left = vm.sh("cat /run/proof-first").split("\n");
							const now = resting().split("\n");
							group.note(`${left.join("\n")}\n->\n${now.join("\n")}`);
							if (left.length > 2) twins++;
							for (const service of ["halt", "task"])
								assert.equal(
									now.filter((c) => c.startsWith(`${service} `)).length,
									1,
									`one container of ${service}`,
								);
							for (const c of now)
								assert(
									left.includes(c) || c.split(" ")[2].startsWith("0001-"),
									`what does not run is not started by the settling: ${c}`,
								);
						}
						const neod = vm.sh(
							"journalctl -b -u neo --no-pager -o short-precise | grep -i 'settle\\|never ran\\|cut off\\|the move' | grep -v 'incoming request\\|request completed' | cut -c8-420 | head -n 60 || true",
						);
						group.note(`neod: ${neod}`);
						group.note(
							`Docker since its start:\n${vm.sh("journalctl -b -u proof-see --no-pager -o short-precise | cut -c8-900 | head -n 90")}`,
						);
						group.note(
							`dockerd: ${vm.sh("journalctl -b -u docker --no-pager -o short-precise | grep 'level=\\(error\\|warning\\)' | cut -c8-420 | head -n 25 || true")}`,
						);
						group.note(
							`the writer's volume: ${volumeBefore} before, ${volumeOf()} now, it has: ${vm.try("cat /var/lib/docker/volumes/" + volumeBefore + "/_data/word").out || "nothing"}`,
						);
					}
					const up = () =>
						vm.sh(
							"docker ps -q -f label=com.docker.compose.project=pg | wc -l",
						);
					if (up() !== services) {
						const start = () => {
							const r = vm.neodTry("mutate", "stacks.action", {
								name: "pg",
								action: "up",
								opId: "auto",
							});
							const job = r.answer?.jobId
								? vm.neod("job", r.answer.jobId, "500")
								: r;
							group.note(
								`Start: ${JSON.stringify(job).slice(0, 2500)}\n${up()} of ${services} run`,
							);
						};
						start();
						group.note(
							vm.try(
								"docker ps -aq --filter status=created --filter label=com.docker.compose.project=pg | xargs -r docker rm 2>&1",
							).out,
						);
						group.note("the containers that never ran are removed by hand");
						start();
						grows(vm, now);
						if (named)
							group.note(`the writer has: ${carried()} (${volumeOf()})`);
						assert.fail(
							`a part of the app did not come up by itself; by hand ${up()} of ${services} run`,
						);
					}
					assert.equal(v.blocked, null);
					assert.equal(v.place, at);
					if (named) {
						assert.equal(volumeOf(), volumeBefore, "the writer's own volume");
						assert.equal(carried(), "carried");
					}
					if (side) assert.equal(at === to, side === "new");
					assert.equal(containers(), right(), "right after it was settled");
					if (named) {
						const odd = oddNames();
						const deploy = vm.neod("mutate", "stacks.deploy", {
							name: "pg",
							opId: "auto",
							acknowledge: [],
						});
						const deployed = vm.neod("job", deploy.jobId);
						group.note(
							`odd names: ${odd || "none"}; a deploy: ${deployed.state}: ${deployed.message}; then: ${oddNames() || "none"}`,
						);
						assert.equal(deployed.state, "succeeded", JSON.stringify(deployed));
						assert.equal(containers(), right(), "after a deploy");
						assert.equal(carried(), "carried", "after a deploy");
						grows(vm, now);
					}
					// it goes on, and can be moved again
					const job = move(vm, at === "disk1" ? "system" : "disk1");
					assert.equal(job.state, "succeeded", JSON.stringify(job));
					grows(vm, now);
					assert.equal(containers(), right(), "after one more move");
					// last, so that the rest is seen also when this is not so; that Docker cannot start it is no fault
					if (off && /running/.test(there))
						assert.match(
							bySelf,
							/running/,
							"it runs only when Docker starts it at any other start of the system too",
						);
				},
				{ needs: [off ? `${letter}.off` : `${letter}.0`] },
			);
		}
	if (sort === "t")
		group.case(
			`${letter}.twins`,
			"the cuts did leave two containers of a service that does not run",
			() => {
				group.note(`in ${twins} of ${n} cuts`);
				assert(twins > 0);
			},
		);
}
export const appsCut = (group) => cuts(group, false);
export const appsKill = (group) => cuts(group, true);
export const appsCutFine = (group) => cuts(group, false, "f");
export const appsCutName = (group) =>
	cuts(group, false, "n", { dirs: ["system"] });
export const appsCutNameBack = (group) =>
	cuts(group, false, "n", { dirs: ["disk1"] });
export const appsCutIdle = (group) => cuts(group, false, "i");
export const appsCutStopped = (group) =>
	cuts(group, false, "s", { times: { made: 1, db: 1, writer: 4 } });
export const appsCutTwin = (group) =>
	cuts(group, false, "t", { times: { halt: 3, task: 2 } });
export const appsCutOff = (group) =>
	cuts(group, false, "o", { times: { made: 1, db: 1, writer: 1 } });
/** The same with `restart: unless-stopped`: Docker does not start what was stopped. */
export const appsCutOffUnless = (group) =>
	cuts(group, false, "u", { times: { made: 1, db: 1, writer: 1 } });
/** An app that runs, with `restart: always`: Docker starts it by itself before neod has settled the move. */
export const appsCutRan = (group) =>
	cuts(group, false, "r", { times: { made: 1, db: 1, writer: 1 } });

/** A service the owner pauses while neod is away in the middle of a move: starting the app again lets it run again. */
export function appsPaused(group) {
	let vm;
	const idle = () =>
		vm.sh("docker inspect pg-idle-1 --format '{{.Id}} {{.State.Status}}'");
	const all = () =>
		vm.sh(
			"docker ps -a --filter label=com.docker.compose.project=pg --format '{{.Names}} {{.Status}}' | sort",
		);
	group.case(
		"A15",
		"a service is paused before neod is back and settles the move: it runs again with the rest",
		() => {
			({ vm } = startWith(group, "apps-paused", "plain"));
			stack(vm, "pg", PG_IDLE);
			const before = grows(vm, 0);
			// long enough for the hand that pauses it
			vm.sh(`mkdir -p /run/systemd/system/neo.service.d
printf '[Service]\\nRestartSec=120\\n' >/run/systemd/system/neo.service.d/proof.conf; systemctl daemon-reload`);
			const override = vm.sh(
				"find / -xdev -name override.yaml -path '*neo*' 2>/dev/null | head -n 1",
			);
			assert(
				vm.cutWhen(
					`says('${override}', 'neod/apps') and running('pg-idle-1') and running('pg-writer-1')`,
					() =>
						vm.neod("mutate", "stacks.data.move", {
							opId: "auto",
							name: "pg",
							to: "disk1",
							stop: true,
						}),
					{ how: "kill" },
				),
				"the moment did not come",
			);
			vm.sh("docker pause pg-idle-1");
			const was = idle();
			group.note(`paused: ${was}\n${all()}`);
			assert.match(was, / paused$/);
			vm.sh(
				"rm /run/systemd/system/neo.service.d/proof.conf; systemctl daemon-reload; systemctl restart neo",
			);
			vm.waitNeod();
			const from = Date.now();
			let v = view(vm);
			while ((v.jobId || v.blocked) && Date.now() - from < 900_000) {
				pause(5000);
				v = view(vm);
			}
			group.note(
				`after ${Math.round((Date.now() - from) / 1000)} s: ${JSON.stringify(v)}\n${all()}`,
			);
			group.note(
				vm.sh(
					"journalctl -b -u neo --no-pager -o short-precise | grep -i 'settle\\|cut off\\|the move\\|looked over' | grep -v 'incoming request\\|request completed' | tail -n 30 | cut -c1-600 || true",
				),
			);
			assert.equal(
				idle(),
				was.replace("paused", "running"),
				"the same container, and it runs",
			);
			grows(vm, before);
			assert(pgOnDisk(vm), "the app is on its new place");
			assert.equal(v.jobId, null);
			assert.equal(v.blocked, null);
			const job = move(vm, "system");
			assert.equal(job.state, "succeeded", JSON.stringify(job));
			grows(vm, before);
		},
	);
}
