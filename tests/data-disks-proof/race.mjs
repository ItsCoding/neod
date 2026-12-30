// Who writes on the copy an app leaves (m6 cases A16 and A17): Docker, or somebody at the shell, starts the app's old containers while neod is about
// to go on with the other copy. What is written then has to be in the app in the end.

import assert from "node:assert/strict";
import { join } from "node:path";
import {
	move,
	noStreamLeft,
	PG,
	startWith,
	view,
	volumeNow,
	written,
} from "./apps.mjs";
import { action, listed, stack, waitDocker, waitState } from "./apps-kit.mjs";
import { HERE, pause } from "./vm.mjs";

const PLACE = "/srv/disks/disk1";
const HOLD = "/root/proof/hold";

/** The app on both places, each as a snapshot, and a neod that does not start while HOLD is there. */
function base(group, id, name, compose, more = () => {}) {
	const ctx = {};
	group.case(`${id}.0`, "PostgreSQL on the system disk and on the disk", () => {
		Object.assign(ctx, startWith(group, name, "plain"));
		const { vm } = ctx;
		stack(vm, "pg", compose);
		vm.put(join(HERE, "guest/see-rows.sh"), "/root/proof/see-rows.sh", "0755");
		vm.sh(`/root/proof/see-rows.sh install pg
mkdir -p /etc/systemd/system/neo.service.d
printf '[Unit]\\nConditionPathExists=!${HOLD}\\n' >/etc/systemd/system/neo.service.d/proof.conf
systemctl daemon-reload`);
		more(vm);
		pause(10_000);
		vm.snap("system");
		const job = move(vm, "disk1");
		assert.equal(job.state, "succeeded", JSON.stringify(job));
		for (const one of view(vm).old)
			vm.neod(
				"job",
				vm.neod("mutate", "stacks.data.deleteCopy", { id: one.id }).jobId,
			);
		pause(5000);
		vm.snap("disk1");
		ctx.override = vm.sh(
			"find / -xdev -name override.yaml -path '*neo*' 2>/dev/null | head -n 1",
		);
		assert.notEqual(ctx.override, "");
	});
	/** What cut-when.py waits for: the app is switched to `to`. */
	ctx.switched = (to) =>
		to === "disk1"
			? `says('${ctx.override}', 'neod/apps')`
			: `there('${ctx.override}') and not says('${ctx.override}', 'neod/apps')`;
	return ctx;
}
const between = "container('[0-9a-f]{12}_pg-db-1')";
const begin = (vm, to) =>
	vm.neod("mutate", "stacks.data.move", {
		opId: "auto",
		name: "pg",
		to,
		stop: true,
	});
const hold = (vm) => vm.sh(`touch ${HOLD}; sync`);
const release = (vm) => {
	vm.sh(`rm ${HOLD}; systemctl start neo`);
	vm.waitNeod();
};
/** Until neod is done with the move, or for so long. */
function settled(vm, limitS) {
	const from = Date.now();
	let v = view(vm);
	while ((v.jobId || v.blocked) && Date.now() - from < limitS * 1000) {
		pause(3000);
		v = view(vm);
	}
	return `after ${Math.round((Date.now() - from) / 1000)} s: ${JSON.stringify({ place: v.place, blocked: v.blocked, away: v.away, other: v.other, old: v.old })}`;
}
const said = (vm) =>
	vm.sh(
		"journalctl -b -u neo --no-pager -o short-precise | grep -i 'the move\\|settle\\|place' | grep -v 'incoming request\\|request completed' | cut -c1-420 | tail -n 14 || true",
	);
const query = (vm, sql) =>
	vm.try(
		`docker exec $(docker ps -q -f label=com.docker.compose.project=pg -f label=com.docker.compose.service=db) psql -U postgres -Atc "${sql}"`,
	);
/** Starts the app when it is off, and waits until its database answers. */
function up(vm, group) {
	if (query(vm, "select 1").code !== 0) {
		const r = vm.neodTry("mutate", "stacks.action", {
			name: "pg",
			action: "up",
			opId: "auto",
		});
		const job = r.answer?.jobId ? vm.neod("job", r.answer.jobId) : r;
		group.note(`Start: ${JSON.stringify(job).slice(0, 600)}`);
	}
	const end = Date.now() + 120_000;
	while (query(vm, "select 1").code !== 0) {
		assert(Date.now() < end, "the database does not answer");
		pause(2000);
	}
}

/**
 * "Go on with it…" while the disk with the newest data is away: the app runs on the other copy, the one on the disk is kept, and nothing brings the
 * two together when the disk is back.
 */
function goesOn(vm, group, { data, volume, row }) {
	const before = view(vm);
	group.note(
		`the page: ${JSON.stringify({ away: before.away, other: before.other, old: before.old })}`,
	);
	assert.equal(before.other?.placeName, "System disk");
	// both are true sentences here; after a cut in the exchange neod may not know
	group.note(
		`it says of the other one: ${before.other.older ? "older than the data the app waits for" : "which may be older"}`,
	);
	if (before.running) action(vm, "pg", "stop");
	group.note(
		`the answer: ${JSON.stringify(vm.neod("mutate", "stacks.data.useOther", { name: "pg" }))}`,
	);
	up(vm, group);
	const after = view(vm);
	const has = () => volumeNow(vm);
	const missing = () =>
		query(
			vm,
			`select count(*) from t where id = ${row.id} and extract(epoch from at) = ${row.rowAt}`,
		).out.trim();
	group.note(
		`the app has ${has()}; the list: ${JSON.stringify(after.old)}; the row of the disk is there: ${missing()}`,
	);
	assert.equal(after.place, "system");
	assert.notEqual(has(), volume);
	assert.equal(missing(), "0", "that copy is the older one");
	const kept = after.old.find((o) => o.place === "disk1");
	assert(kept, "the copy on the disk is on the list");
	const used = has();
	vm.plug(data);
	vm.dev("one");
	pause(15_000);
	if (listed(vm).state !== "ready")
		vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" });
	waitState(vm, "ready", 180);
	pause(30_000);
	const back = view(vm);
	group.note(
		`with the disk: ${JSON.stringify({ place: back.place, away: back.away, other: back.other, old: back.old })}; the app has ${has()}`,
	);
	assert.equal(has(), used, "it stays on the copy that was chosen");
	assert(
		back.old.some((o) => o.id === kept.id && !o.gone),
		"the copy on the disk is still kept",
	);
	const path = vm.sh(
		`docker volume inspect ${volume} --format '{{index .Options "device"}}'`,
	);
	const files = vm.try(`ls ${path}/PG_VERSION && du -sm ${path}`);
	group.note(`on the disk: ${files.out}${files.err}`);
	assert.equal(files.code, 0, "its files are there");
}

/** The disk the app leaves is gone, or read-only, once Docker has started the app there and it has written. */
export function away(group) {
	const ctx = base(group, "A16", "apps-away", PG);
	let n = 0;
	for (const [off, how, half, other] of [
		[true, "pulled", false],
		[true, "shut by an error", false],
		[true, "pulled", true],
		[true, "shut by an error", true],
		[false, "pulled", false],
		[false, "shut by an error", false],
		[true, "pulled", false, "goes on with the other copy"],
	])
		group.case(
			`A16.${++n}`,
			`power cut on the way to system (${half ? "the new db is made, the old one is there" : "every container is the old one"}), the app was ${off ? "off" : "on"}; Docker starts it on the disk, then that is ${how}${other ? `; the owner ${other}` : ""}`,
			() => {
				const { vm, data } = ctx;
				// from the start, for the disk may have been plugged in anew
				if (vm.running()) vm.cutPower();
				if (!vm.disks.includes(data)) vm.disks.push(data);
				vm.back("disk1");
				vm.waitNeod();
				waitDocker(vm);
				if (off) action(vm, "pg", "stop");
				hold(vm);
				const from = Number(vm.sh("date +%s"));
				assert(
					vm.cutWhen(
						`${ctx.switched("system")} and ${half ? "" : "not "}${between}`,
						() => begin(vm, "system"),
					),
					"the moment did not come",
				);
				waitDocker(vm);
				const end = Date.now() + 60_000;
				let seen = written(vm, from);
				while (seen.last.size === 0 && Date.now() < end) {
					pause(1000);
					seen = written(vm, from);
				}
				pause(3000);
				seen = written(vm, from);
				group.note(
					`before neod: the database started ${JSON.stringify(seen.starts)}, the last row on each: ${JSON.stringify([...seen.last])}`,
				);
				assert.equal(seen.last.size, 1, "Docker started the app and it wrote");
				const [[volume, row]] = seen.last;
				assert.match(volume, /disk1/, "on the copy it is to leave");
				if (how === "pulled") vm.unplug("one");
				else {
					vm.sh(
						`echo 1 >/sys/fs/ext4/$(basename "$(readlink -f "$(findmnt -no SOURCE ${PLACE})")")/trigger_fs_error`,
					);
					vm.until(
						"nothing can be written on the disk",
						`! touch ${PLACE}/proof-w 2>/dev/null`,
						20,
					);
					// Debian 13's kernel shuts the file system down after an error and goes on saying "rw" (A18)
					group.note(vm.sh(`grep ' ${PLACE} ' /proc/self/mountinfo; uname -r`));
				}
				release(vm);
				group.note(`without the disk, ${settled(vm, 180)}`);
				pause(20_000);
				group.note(`the disk: ${JSON.stringify(listed(vm)).slice(0, 300)}`);
				group.note(said(vm));
				const now = written(vm, from);
				group.note(
					`the database started ${JSON.stringify(now.starts)}; the app has ${volumeNow(vm)}`,
				);
				const elsewhere = now.starts.filter((s) => s.volume !== volume);
				if (other) return goesOn(vm, group, { data, volume, row });
				// neod goes back to the copy that was written and waits for its disk
				const without = view(vm);
				const start = vm.neodTry("mutate", "stacks.action", {
					name: "pg",
					action: "up",
					opId: "auto",
				});
				const started = start.answer?.jobId
					? vm.neod("job", start.answer.jobId)
					: start;
				group.note(
					`Start without the disk: ${JSON.stringify(started).slice(0, 500)}`,
				);
				if (how === "pulled") {
					vm.plug(data);
					vm.dev("one");
					pause(15_000);
					if (listed(vm).state !== "ready")
						vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" });
				} else {
					vm.reboot();
					vm.waitNeod();
					waitDocker(vm);
				}
				waitState(vm, "ready", 180);
				group.note(`with the disk, ${settled(vm, 420)}`);
				let byItself = false;
				for (let i = 0; i < 30 && !byItself; i++) {
					byItself = query(vm, "select 1").code === 0;
					if (!byItself) pause(3000);
				}
				group.note(`it runs again by itself: ${byItself}`);
				up(vm, group);
				const has = query(
					vm,
					`select count(*) from t where id = ${row.id} and extract(epoch from at) = ${row.rowAt}`,
				).out.trim();
				group.note(
					`row ${row.id}, written on ${volume}, is ${has === "1" ? "" : "NOT "}in what the app has (${volumeNow(vm)})`,
				);
				assert.equal(has, "1", "what was written is in the app");
				assert.deepEqual(
					elsewhere,
					[],
					"the app did not start on the older copy while the disk was away",
				);
				assert.equal(without.place, "disk1", "it stayed on that copy");
				assert.match(
					without.away ?? "",
					/Data one/,
					"it says what it waits for",
				);
				assert.notEqual(started.state, "succeeded", "Start waits for the disk");
				if (!off)
					assert(byItself, "an app that ran starts when the disk is back");
			},
			{ needs: ["A16.0"] },
		);
}

/**
 * The app is off and somebody starts its database at the shell after neod's last look at it, while Compose is about to make its containers anew.
 * Compose is made 3 s slower there, so that this moment can be hit.
 */
export function race(group) {
	const ctx = base(
		group,
		"A17",
		"apps-race",
		PG.replaceAll("restart: always", "restart: unless-stopped"),
		(vm) => {
			vm.sh(`f="$(ls /usr/libexec/docker/cli-plugins/docker-compose /usr/lib/docker/cli-plugins/docker-compose 2>/dev/null | head -n 1)"
[ -n "$f" ]; mv "$f" /usr/local/lib/proof-compose
cat >"$f" <<'PROOF'
#!/bin/bash
case " $* " in *" --no-start "*) sleep 3; while [ -e /run/proof-busy ]; do sleep 0.1; done ;; esac
exec /usr/local/lib/proof-compose "$@"
PROOF
chmod 0755 "$f"; docker compose version
# Docker's answer to "what happened since", which neod asks with an end: none while /run/proof-no-events is there
mv /usr/bin/docker /usr/local/lib/proof-docker
cat >/usr/bin/docker <<'PROOF'
#!/bin/bash
if [ "$1" = events ] && [ -e /run/proof-no-events ] && [[ " $* " == *" --until "* ]]; then
	logger -t proof-docker asked # neod runs as a user that may not write to a file here
	echo "no events" >&2
	exit 1
fi
exec /usr/local/lib/proof-docker "$@"
PROOF
chmod 0755 /usr/bin/docker; docker version --format '{{.Server.Version}}'
cat >/root/proof/many.py <<'PROOF'
# more events than Docker keeps (256): volumes that come and go
import http.client, json, socket
class Docker(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.connect("/var/run/docker.sock")
docker = Docker("docker")
for i in range(300):
    for method, path, body in (("POST", "/volumes/create", json.dumps({"Name": f"proof-{i}"})), ("DELETE", f"/volumes/proof-{i}", None)):
        docker.request(method, path, body, {"Content-Type": "application/json"} if body else {})
        docker.getresponse().read()
print("600 events of others")
PROOF
cat >/root/proof/start-old.sh <<'PROOF'
#!/bin/bash
# the moment neod calls Compose to make the containers anew
until pgrep -f -- ' --no-start' >/dev/null; do sleep 0.01; done
touch /run/proof-busy; trap 'rm -f /run/proof-busy' EXIT
if [ "\${1:-}" = restart ]; then
	echo "$(date +%s.%N) started: $(systemctl restart docker 2>&1) by Docker's restart"
else
	echo "$(date +%s.%N) started: $(docker start pg-db-1 2>&1)"
fi
for _ in $(seq 300); do
	if id="$(docker exec pg-db-1 psql -U postgres -Atqc "insert into t (pad) values ('proof-b') returning id" 2>/dev/null)"; then
		echo "$(date +%s.%N) wrote row $id"
		[ "\${1:-}" != many ] || python3 -I /root/proof/many.py
		exit 0
	fi
	sleep 0.02
done
echo "wrote nothing"
PROOF`);
		},
	);
	let n = 0;
	for (const [cut, answer] of [
		[false, ""],
		[true, ""],
		[false, "gives no events"],
		[false, "has forgotten the start"],
		[false, "is restarted and starts it"],
	])
		for (const to of ["system", "disk1"])
			group.case(
				`A17.${++n}`,
				`the database is started by hand after neod's last look, on the way to ${to}${cut ? ", while neod settles it after a power cut" : ""}${answer ? `; Docker ${answer}` : ""}`,
				() => {
					const { vm } = ctx;
					let job;
					vm.back(to === "disk1" ? "system" : "disk1");
					vm.waitNeod();
					waitDocker(vm);
					action(vm, "pg", "stop");
					// Docker starts such a one at its own start, also when it was stopped
					if (answer === "is restarted and starts it")
						vm.sh("docker update --restart always pg-db-1");
					const old = volumeNow(vm);
					const oldId = vm.sh("docker inspect pg-db-1 --format '{{.Id}}'");
					const watch = () =>
						vm.sh(
							"rm -f /run/proof-old.log; systemctl reset-failed proof-old 2>/dev/null || true; systemd-run --quiet --unit=proof-old -p StandardOutput=file:/run/proof-old.log bash /root/proof/start-old.sh" +
								(answer === "has forgotten the start" ? " many" : "") +
								(answer === "is restarted and starts it" ? " restart" : ""),
						);
					if (cut) {
						hold(vm);
						assert(
							vm.cutWhen(`${ctx.switched(to)} and not ${between}`, () =>
								begin(vm, to),
							),
							"the moment did not come",
						);
						waitDocker(vm);
						watch();
						release(vm);
					} else {
						if (answer === "gives no events") vm.sh(": >/run/proof-no-events");
						watch();
						const { jobId } = begin(vm, to);
						job = vm.neod("job", jobId);
						group.note(
							`the job: ${job.state}: ${job.message}\n${job.log.slice(-25).join("\n").slice(0, 2500)}`,
						);
					}
					group.note(settled(vm, 420));
					const log = vm.sh("cat /run/proof-old.log");
					group.note(`by hand: ${log}`);
					group.note(said(vm));
					assert.match(log, /wrote row \d+/, "the moment was hit");
					// the question neod asks (packages/host/src/real/docker.ts, containerEvents): it has to know the start by hand, also when the
					// container is gone
					if (answer === "gives no events") {
						const asked = vm.sh(
							"journalctl -b -t proof-docker -o cat | grep -c asked || true",
						);
						group.note(`neod asked for events ${asked} times`);
						assert.notEqual(asked, "0", "neod asked and got nothing");
						vm.sh("rm /run/proof-no-events");
					}
					const [startedAt] = log.split(" ");
					const events = vm.sh(
						`docker events --since ${Number(startedAt) - 1} --until $(date +%s) --filter type=container --filter label=com.docker.compose.project=pg --format '{{.TimeNano}} {{.Action}} {{.Actor.ID}} {{index .Actor.Attributes "name"}}' | grep -vE ' (exec_|health_status)' || true`,
					);
					group.note(`Docker's events since then:\n${events}`);
					if (answer !== "is restarted and starts it")
						assert.equal(
							events.split("\n").some((l) => l.includes(` start ${oldId} `)),
							answer !== "has forgotten the start",
							"whether Docker's events name the start by hand",
						);
					group.note(
						`the old container now: ${vm.try(`docker inspect ${oldId} --format '{{.Name}} {{.State.Status}}'`).out || "gone"}`,
					);
					up(vm, group);
					const has = query(
						vm,
						"select count(*) from t where pad = 'proof-b'",
					).out.trim();
					group.note(
						`the row written on ${old} is ${has === "1" ? "" : "NOT "}in what the app has (${volumeNow(vm)})`,
					);
					assert.equal(has, "1", "what was written is in the app");
					assert.equal(volumeNow(vm), old, "it keeps its old place");
					if (job) {
						assert.equal(job.state, "failed", "the move is given up");
						const live = /pg was started (meanwhile|while it was switched)/;
						const compared = /pg wrote to its old place/;
						if (answer === "gives no events")
							assert.match(job.message, compared);
						else if (answer === "is restarted and starts it")
							assert(live.test(job.message) || compared.test(job.message));
						else assert.match(job.message, live);
					}
					noStreamLeft(vm);
				},
				{ needs: ["A17.0"] },
			);
	for (const to of ["system", "disk1"])
		group.case(
			`A17.${++n}`,
			`nothing is written on the way to ${to}, and Docker gives no events: the move succeeds after a comparison`,
			() => {
				const { vm } = ctx;
				vm.back(to === "disk1" ? "system" : "disk1");
				vm.waitNeod();
				waitDocker(vm);
				action(vm, "pg", "stop");
				const old = volumeNow(vm);
				vm.sh(": >/run/proof-no-events");
				const { jobId } = begin(vm, to);
				const job = vm.neod("job", jobId);
				vm.sh("rm /run/proof-no-events");
				group.note(
					`the job: ${job.state}: ${job.message}\n${job.log.slice(-25).join("\n").slice(0, 2500)}`,
				);
				const { place, old: olds } = view(vm);
				group.note(JSON.stringify(olds));
				assert.equal(job.state, "succeeded");
				assert.equal(place, to);
				assert.notEqual(volumeNow(vm), old);
				assert.deepEqual(
					olds.map((o) => o.why),
					["moved"],
					"it knows that the left copy is not the newer one",
				);
				up(vm, group);
				noStreamLeft(vm);
			},
			{ needs: ["A17.0"] },
		);
}

/**
 * "End the open move" while neod compares both copies after a cut: that can take long, so it is stopped, and the app goes back to its old place.
 * The program that compares is halted by a signal, as a comparison of much data would last.
 */
export function ended(group) {
	const ctx = base(
		group,
		"A19",
		"apps-end",
		PG.replaceAll("restart: always", "restart: unless-stopped"),
	);
	let n = 0;
	for (const [off, to, killed] of [
		[true, "system"],
		[false, "disk1"],
		[true, "system", true],
	])
		group.case(
			`A19.${++n}`,
			`power cut on the way to ${to} while the writer is replaced, the app was ${off ? "off" : "on"}; ${killed ? "the comparison is killed once" : "the owner ends the open move while neod compares"}`,
			() => {
				const { vm } = ctx;
				vm.back(to === "disk1" ? "system" : "disk1");
				vm.waitNeod();
				waitDocker(vm);
				const from = Number(vm.sh("date +%s"));
				pause(5000);
				const old = volumeNow(vm);
				if (off) action(vm, "pg", "stop");
				const row = written(vm, from).last.get(old);
				assert(row, "it wrote before the move");
				hold(vm);
				assert(
					vm.cutWhen(
						// the db is on the new place already: with an old one there neod goes back without comparing
						`${ctx.switched(to)} and container('[0-9a-f]{12}_pg-writer-1') and not ${between}`,
						() => begin(vm, to),
					),
					"the moment did not come",
				);
				waitDocker(vm);
				vm.sh(`cat >/root/proof/halt-compare.sh <<'PROOF'
#!/bin/bash
# the program itself, not the docker command that waits for it
while :; do
	pid="$(ps -eo pid,comm,args | awk '$2 ~ /^python/ && /data_copy.py compare/ { print $1; exit }')"
	[ -n "$pid" ] && kill -STOP "$pid" && echo "halted $pid" && exit 0
	sleep 0.01
done
PROOF
systemd-run --quiet --unit=proof-halt -p StandardOutput=file:/run/proof-halt.log bash /root/proof/halt-compare.sh`);
				release(vm);
				try {
					vm.until("neod compares", "grep -q halted /run/proof-halt.log", 120);
				} catch (error) {
					group.note(
						`it did not compare: ${settled(vm, 5)}\n${said(vm)}\n${vm.sh("docker ps -a --format '{{.Names}} {{.Status}}'")}`,
					);
					throw error;
				}
				pause(3000);
				const during = view(vm);
				group.note(
					`while it compares: ${JSON.stringify({ place: during.place, blocked: during.blocked, openMove: during.openMove, comparing: during.comparing, running: during.running })}`,
				);
				assert.equal(during.running, false, "it is off while neod compares");
				if (killed) {
					group.note(
						`killed: ${vm.sh("docker kill $(docker ps --format '{{.Names}}' | grep '^neo-data-.*-compare-')")}`,
					);
					const end = Date.now() + 300_000;
					while (view(vm).openMove && Date.now() < end) pause(3000);
					const now = view(vm);
					const names = vm
						.sh(
							`docker events --since ${from} --until $(date +%s) --filter type=container --filter event=create --format '{{index .Actor.Attributes "name"}}' | grep -- '-compare-' | sort -u`,
						)
						.split("\n");
					group.note(
						`${JSON.stringify({ place: now.place, openMove: now.openMove, old: now.old })}; compared by ${names}`,
					);
					group.note(said(vm));
					assert.equal(now.openMove, false, "the move is settled");
					assert(names.length > 1, "it was compared anew");
					assert.equal(now.place, to, "nothing was written: it goes on");
					up(vm, group);
					assert.equal(
						query(
							vm,
							`select count(*) from t where id = ${row.id} and extract(epoch from at) = ${row.rowAt}`,
						).out.trim(),
						"1",
						"its last row is there",
					);
					return;
				}
				const answer = vm.neodTry("mutate", "stacks.data.endMove", {
					name: "pg",
				});
				group.note(`End the open move: ${JSON.stringify(answer)}`);
				assert(!answer.error);
				group.note(settled(vm, 120));
				group.note(said(vm));
				vm.until(
					"nothing compares any more",
					"! ps -eo args | grep -q '[d]ata_copy.py'",
					30,
				);
				const after = view(vm);
				assert.equal(after.openMove, false);
				assert.equal(after.place, to === "disk1" ? "system" : "disk1");
				assert.equal(volumeNow(vm), old, "it is back on its old place");
				group.note(`the list: ${JSON.stringify(after.old)}`);
				assert.deepEqual(
					after.old.map((o) => [o.place, o.why]),
					[[to, "unused"]],
					"the copy that was made is listed as unused",
				);
				up(vm, group);
				const has = query(
					vm,
					`select count(*) from t where id = ${row.id} and extract(epoch from at) = ${row.rowAt}`,
				).out.trim();
				group.note(
					`row ${row.id}, the last one before the move, is ${has === "1" ? "" : "NOT "}in what the app has (${volumeNow(vm)})`,
				);
				assert.equal(has, "1", "its last row is there");
				const job = move(vm, to);
				assert.equal(job.state, "succeeded", "it can be moved again");
			},
			{ needs: ["A19.0"] },
		);
}

/**
 * What Debian's kernel and neod say of a data disk after an error of its file system (it is mounted with errors=remount-ro), and the ways back:
 * Stop using and Use again, a restart, and a Use again that fails. The kernel is the guest's, Debian 13's own.
 */
export function readOnly(group) {
	const ctx = {};
	// asked each time: after a restart the disk can have another name
	const device = () =>
		ctx.vm.sh(`basename "$(readlink -f "$(findmnt -no SOURCE ${PLACE})")"`);
	const look = (when) => {
		const { vm } = ctx;
		const dev = device();
		group.note(
			vm.sh(`echo '--- ${when}'; uname -r; grep PRETTY /etc/os-release
echo "mountinfo: $(grep ' ${PLACE} ' /proc/self/mountinfo)"
echo "statvfs says read-only: $(python3 -c 'import os; print(bool(os.statvfs("${PLACE}").f_flag & os.ST_RDONLY))')"
echo "errors_count of ${dev}: $(cat /sys/fs/ext4/${dev}/errors_count)"
echo "a new file: $(touch ${PLACE}/new 2>&1 && echo written)"
echo "an old file: $(cat ${PLACE}/old 2>&1), $(sha256sum ${PLACE}/big 2>&1 | cut -c1-12)"
dmesg | grep -iE '${dev}|ext4' | tail -n 8`),
		);
		const disk = listed(vm);
		group.note(`neod: ${disk.state}; ${JSON.stringify(disk).slice(0, 500)}`);
		return disk.state;
	};
	const told = () => {
		const text = JSON.stringify(ctx.vm.neodTry("query", "attention.list"));
		group.note(`what the owner is told: ${text.slice(0, 1200)}`);
		return text;
	};
	/** From the good state: an error, and what neod says of it. */
	const broken = () => {
		const { vm } = ctx;
		vm.back("good");
		vm.waitNeod();
		waitState(vm, "ready");
		vm.sh(`echo 1 >/sys/fs/ext4/${device()}/trigger_fs_error`);
		assert.notEqual(vm.try(`touch ${PLACE}/new-2`).code, 0, "no write");
		assert.notEqual(vm.try(`cat ${PLACE}/old`).code, 0, "and no read");
		waitState(vm, "errors");
	};
	const works = (when) => {
		const { vm } = ctx;
		waitState(vm, "ready", 180);
		look(when);
		assert.equal(vm.sh(`cat ${PLACE}/old`), "of the owner", when);
		vm.sh(`cd ${PLACE}; sha256sum -c --quiet big.sum; touch new-3; rm new-3`);
	};
	const stopUsing = () => {
		const r = ctx.vm.neodTry("mutate", "disk.data.stop", { slot: "disk1" });
		group.note(`Stop using: ${JSON.stringify(r)}`);
		assert(!r.error);
		waitState(ctx.vm, "stopped");
	};
	/** After an error and Stop using: the kernel refuses each mount until the restart, and so Use again fails. */
	const failsAgain = () => {
		const { vm } = ctx;
		broken();
		const dev = device();
		stopUsing();
		// held by another program: the drive is there with its file system
		vm.sh(
			`systemd-run --quiet --unit=proof-held python3 -I -c 'import os, time; os.open("/dev/${dev}", os.O_RDONLY | os.O_EXCL); print("held", flush=True); time.sleep(86400)'; for i in $(seq 50); do journalctl -u proof-held -o cat | grep -qx held && exit 0; sleep 0.1; done; exit 1`,
		);
		const r = vm.neodTry("mutate", "disk.data.retry", { slot: "disk1" });
		group.note(`Use again: ${JSON.stringify(r)}`);
		assert(r.error);
	};
	group.case("A18.0", "a data disk with files", () => {
		Object.assign(ctx, startWith(group, "read-only", "plain"));
		ctx.vm.sh(
			`cd ${PLACE}; echo 'of the owner' >old; head -c 8M /dev/urandom >big; sha256sum big >big.sum; sync; echo 3 >/proc/sys/vm/drop_caches`,
		);
		look("before");
		ctx.vm.snap("good");
	});
	group.case(
		"A18.1",
		"an error of the file system: neither read nor written, neod says so; Stop using and Use again bring it back",
		() => {
			broken();
			look("right after the error");
			pause(60_000);
			assert.equal(look("60 s later"), "errors");
			assert.doesNotMatch(told(), /Something else is at the place/);
			stopUsing();
			ctx.vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			works("after Stop using and Use again");
			ctx.vm.reboot();
			ctx.vm.waitNeod();
			works("and after a restart");
		},
		{ needs: ["A18.0"] },
	);
	group.case(
		"A18.2",
		"an error of the file system, then only a restart",
		() => {
			broken();
			ctx.vm.reboot();
			ctx.vm.waitNeod();
			works("after a restart");
		},
		{ needs: ["A18.0"] },
	);
	group.case(
		"A18.3",
		"after an error and Stop using, Use again fails, for the drive takes no mount: it is shown as not connected, and comes by itself after a restart",
		() => {
			const { vm } = ctx;
			failsAgain();
			pause(5000);
			const disk = listed(vm);
			group.note(`neod: ${JSON.stringify(disk).slice(0, 500)}`);
			const item = told();
			const unit = vm.try("systemctl is-enabled srv-disks-disk1.mount").out;
			group.note(`the unit: ${unit}`);
			assert.notEqual(vm.try(`mountpoint -q ${PLACE}`).code, 0, "not mounted");
			vm.reboot();
			vm.waitNeod();
			let after = listed(vm).state;
			for (let i = 0; i < 30 && after !== "ready"; i++) {
				pause(3000);
				after = listed(vm).state;
			}
			group.note(`after a restart: ${after}`);
			assert.equal(disk.state, "failed", "it is shown as not connected");
			assert.match(item, /data-disk-[a-z-]*:disk1/, "Home names it at once");
			assert.equal(unit.trim(), "enabled", "the system connects it again");
			assert.equal(after, "ready", "it comes by itself after a restart");
			works("after a restart");
		},
		{ needs: ["A18.0"] },
	);
	group.case(
		"A18.4",
		"Stop using a disk that is not connected: a restart leaves it alone, and Use again brings it back",
		() => {
			const { vm } = ctx;
			failsAgain();
			waitState(vm, "failed");
			stopUsing();
			vm.reboot();
			vm.waitNeod();
			pause(45_000);
			const state = listed(vm).state;
			group.note(`after a restart, with the drive fine: ${state}`);
			assert.equal(state, "stopped", "a restart leaves it alone");
			assert.notEqual(vm.try(`mountpoint -q ${PLACE}`).code, 0, "not mounted");
			vm.neod("mutate", "disk.data.retry", { slot: "disk1" });
			works("after Use again");
			vm.reboot();
			vm.waitNeod();
			works("and after one more restart");
		},
		{ needs: ["A18.0"] },
	);
}
