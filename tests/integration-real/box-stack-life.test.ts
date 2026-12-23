import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { boxInput } from "../../apps/server/src/stacks/box-test-support.js";
import { opId } from "../../apps/server/src/stacks/test-support.js";
import {
	type BoxStackHost,
	bootBoxStack,
	JOURNAL,
	MINUTES,
	onBox,
	unitEvidence,
	unitStarts,
	until,
} from "./box-stack-host.js";
import { skipRealHost } from "./helpers.js";
import { runSecond } from "./second-target.js";

// The rest of a stack's life on a second box, on real hosts (see box-stack.test.ts for the deploy): stop, start, an
// update, a rollback that puts files back, an update of the box while the app runs, and the delete. The ssh connection is
// killed while the box's unit works; every action starts one unit, once, and settles from the box's word.
//
// The delete meets the two things a real host does its own way: a volume that was there before the app (kept from an
// earlier app of this name) stays while the ones the app made go, and a folder the container wrote as root is not removed.

const SECRET = "neo-real-box-secret-2";
const NAME = "neo-life";
const DIR = `/srv/stacks/${NAME}`;
// the shell ignores TERM, so a stop, a restart and a delete take the grace period: long enough to cut the connection
// while they run. Healthy after 15 seconds, for the same reason.
const COMPOSE = `services:
  web:
    image: busybox:1.37
    stop_grace_period: 20s
    command: sh -c "trap '' TERM; mkdir -p /files/sub; touch /files/sub/by-root /data/written; sleep 15; touch /tmp/ready; while true; do sleep 1; done"
    healthcheck:
      test: ["CMD", "test", "-f", "/tmp/ready"]
      interval: 1s
      retries: 60
    volumes:
      - data:/data
      - kept:/kept
      - /cache
      - ./data:/files
volumes:
  data:
  kept:
`;

describe.skipIf(skipRealHost)("the life of a stack on a second box", () => {
	let host: BoxStackHost;

	beforeAll(async () => {
		host = await bootBoxStack();
	}, 45 * MINUTES);

	afterAll(async () => {
		await host?.stop();
	}, 5 * MINUTES);

	it(
		"stops, starts, updates, rolls back and is deleted through killed connections",
		async () => {
			const { t } = host;
			await t.h.service.create(
				boxInput(NAME, {
					compose: COMPOSE,
					env: [{ key: "TOKEN", value: SECRET, kind: "secret" }],
				}),
			);
			const stack = t.h.service.store.byName(NAME);
			if (!stack) throw new Error("no stack");

			const seen = (jobId: string) => () => {
				const job = t.h.jobs.get(jobId);
				return `${job?.state} ${job?.message ?? ""}\n${t.h.jobs.logLines(jobId, 0, 200, true).lines.join("\n")}`;
			};
			const unitOf = (jobId: string) => `neo-job-${jobId}.service`;
			const cutWhileRunning = async (jobId: string) => {
				// the box's unit works: the cut is not before the hand-over and not after the end
				await until(
					() =>
						/^activ/.test(
							runSecond(["systemctl", "is-active", unitOf(jobId)]).out.trim(),
						),
					seen(jobId),
				);
				await host.cut(seen(jobId));
			};
			const succeeded = async (jobId: string) => {
				await until(
					() =>
						!["queued", "running"].includes(
							t.h.jobs.get(jobId)?.state ?? "queued",
						),
					seen(jobId),
					6 * MINUTES,
				);
				expect(t.h.jobs.get(jobId)?.state, seen(jobId)()).toBe("succeeded");
				const unit = unitOf(jobId);
				expect(unitStarts(unit), unitEvidence(unit)).toBe("1");
				await until(() => !t.h.service.busyByName().has(NAME), seen(jobId));
			};
			const deploy = async (cut: boolean) => {
				const started = await t.h.service.deploy({
					name: NAME as never,
					opId: opId(),
					acknowledge: [],
				});
				if (cut) await cutWhileRunning(started.jobId);
				await succeeded(started.jobId);
				return started;
			};
			const act = async (action: "stop" | "start", cut: boolean) => {
				const started = await t.h.service.action({
					name: NAME as never,
					action,
					opId: opId(),
				});
				if (cut) await cutWhileRunning(started.jobId);
				await succeeded(started.jobId);
			};
			const states = () =>
				onBox(
					`docker ps -a --filter label=dev.neo.stack=${stack.id} --format '{{.State}}'`,
				);
			const writeNote = (text: string) =>
				onBox(
					`echo ${text} >${DIR}/note.txt && chown --reference=${DIR} ${DIR}/note.txt`,
				);

			// left by an earlier app of this name, with Compose's own labels: the app reuses it and has not made it
			onBox(
				`docker volume create --label com.docker.compose.project=${NAME} --label com.docker.compose.volume=kept ${NAME}_kept >/dev/null`,
			);
			const unnamed = () =>
				onBox("docker volume ls -q | grep -cE '^[a-f0-9]{64}$' || true");

			await deploy(false);
			expect(unnamed()).toBe("1");
			await act("stop", true);
			expect(states()).toBe("exited");
			await act("start", false);
			expect(states()).toBe("running");

			// an update: deployed again, pulled again
			writeNote("first");
			const second = await deploy(true);
			expect(states()).toBe("running");

			writeNote("second");
			const compose = await t.h.service.composeGet(NAME);
			await t.h.service.composeSave({
				name: NAME as never,
				text: compose.text.replace(
					"    stop_grace_period: 20s\n",
					"    stop_grace_period: 20s\n    environment:\n      MARK: two\n",
				),
				baseSha256: compose.sha256,
			});
			await deploy(false);

			const back = await t.h.service.rollback({
				name: NAME as never,
				rev: second.rev,
				opId: opId(),
			});
			await cutWhileRunning(back.jobId);
			await succeeded(back.jobId);
			expect(onBox(`cat ${DIR}/note.txt`)).toBe("first");
			expect(onBox(`cat ${DIR}/compose.yaml`)).toBe(
				t.h.service.store.revision(stack.id, second.rev)?.composeText.trim(),
			);
			expect(
				t.h.service.store.revision(stack.id, back.rev)?.note ?? "",
			).not.toContain("were not on");

			// an update of the box installs its release again: the app is not restarted for it
			const startedAt = () =>
				onBox(
					`docker inspect --format '{{.State.StartedAt}}' $(docker ps -q --filter label=dev.neo.stack=${stack.id})`,
				);
			const before = startedAt();
			await host.install();
			expect(states()).toBe("running");
			expect(startedAt()).toBe(before);

			// what is not the app's stays
			onBox(
				"mkdir -p /srv/stacks/neo-keep && docker volume create neo-keep_data >/dev/null",
			);
			const remove = () =>
				t.h.service.delete({
					name: NAME as never,
					confirm: NAME,
					opId: opId(),
					removeVolumes: true,
					removeProjectDir: true,
				});
			const settled = (jobId: string) =>
				until(
					() =>
						!["queued", "running"].includes(
							t.h.jobs.get(jobId)?.state ?? "queued",
						),
					seen(jobId),
					6 * MINUTES,
				);
			const left = () => onBox("docker volume ls -q --filter name=neo-");
			const stayed = `${NAME}_kept (neod has no record that this app made it)`;

			// the folder holds what the container wrote as root: said, and the app is not forgotten
			const refused = await remove();
			await cutWhileRunning(refused.jobId);
			await t.restart();
			await settled(refused.jobId);
			expect(
				t.h.jobs.get(refused.jobId)?.message,
				seen(refused.jobId)(),
			).toContain("holds files that neod may not remove");
			expect(
				unitStarts(unitOf(refused.jobId)),
				unitEvidence(unitOf(refused.jobId)),
			).toBe("1");
			expect(t.h.service.store.byName(NAME)).not.toBeNull();
			// the containers and the volumes the app made are gone already, the one it did not make is not
			expect(states()).toBe("");
			expect(unnamed()).toBe("0");
			expect(left()).toBe(`neo-keep_data\n${NAME}_kept`);

			// what the text says: the folder is removed by hand, and the delete is asked for again
			onBox(`rm -rf ${DIR}/data`);
			await until(
				() => !t.h.service.busyByName().has(NAME),
				seen(refused.jobId),
			);
			const removed = await remove();
			await until(
				() => t.h.service.store.byName(NAME) === null,
				seen(removed.jobId),
				6 * MINUTES,
			);
			await succeeded(removed.jobId);
			expect(t.h.jobs.get(removed.jobId)?.message).toContain(stayed);
			expect(left()).toBe(`neo-keep_data\n${NAME}_kept`);
			expect(
				onBox(
					`ls -d ${DIR} /var/lib/neo/stacks/${stack.id} 2>/dev/null || true`,
				),
			).toBe("");
			expect(onBox("ls -d /srv/stacks/neo-keep")).toBe("/srv/stacks/neo-keep");
			expect(t.h.secrets.has(`stack/${stack.id}/env/TOKEN`)).toBe(false);
			// the units' starts were found above, so a "0" here is not a journal that shows nothing
			expect(onBox(`${JOURNAL} | grep -c '${SECRET}' || true`)).toBe("0");
		},
		30 * MINUTES,
	);
});
