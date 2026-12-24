import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	APP_BUSY_TEXT,
	IMAGES_BUSY_TEXT,
} from "../../apps/server/src/agent/stack-locks.js";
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
import { container, skipRealHost } from "./helpers.js";
import { addressOf, SECOND_NAME } from "./second-target.js";

// A stack on a second box, on real hosts: the second dev-target container is installed as a worker, and this test process is
// box 1 (the stack service, the deploy job and the follower, over the real ssh transport). The deploy runs as a systemd unit
// there while the ssh connection is killed and box 1 is restarted, settles once, and the main dev target (standing in for a
// computer on the LAN) reaches the app on the box's address. Compose reads the file on this side with the local CLI (`config`
// only: nothing is started here).

const SECRET = "neo-real-box-secret-1";
const PORT = 18080;
// slow to become healthy, so that the connection can be cut while `up --wait` runs
const COMPOSE = `services:
  web:
    image: busybox:1.37
    command: sh -c "echo neo-box-hello >/tmp/index.html; sleep 45; touch /tmp/ready; exec httpd -f -p 8000 -h /tmp"
    healthcheck:
      test: ["CMD", "test", "-f", "/tmp/ready"]
      interval: 1s
      retries: 90
`;

describe.skipIf(skipRealHost)("a stack on a second box", () => {
	let host: BoxStackHost;

	beforeAll(async () => {
		host = await bootBoxStack();
	}, 45 * MINUTES);

	afterAll(async () => {
		await host?.stop();
	}, 5 * MINUTES);

	it(
		"deploys through a killed connection and a restart of box 1, settles once and is reachable",
		async () => {
			const { t } = host;
			await t.h.service.create(
				boxInput("neo-web", {
					compose: COMPOSE,
					env: [{ key: "TOKEN", value: SECRET, kind: "secret" }],
				}),
			);
			const stack = t.h.service.store.byName("neo-web");
			if (!stack) throw new Error("no stack");
			t.h.service.store.update(
				stack.id,
				{ direct: { service: "web", containerPort: 8000, hostPort: PORT } },
				t.h.now.value,
			);
			const started = await t.h.service.deploy({
				name: "neo-web" as never,
				opId: opId(),
				acknowledge: [],
			});
			const revision = () => t.h.service.store.revision(stack.id, started.rev);
			const job = () => t.h.jobs.get(started.jobId);
			const at = () =>
				job()?.steps.find((s) => s.state === "running")?.label ?? "";
			const seen = () =>
				`${revision()?.result} ${revision()?.note ?? ""} ${job()?.message ?? ""} ${at()}\n${t.h.jobs.logLines(started.jobId, 0, 200, true).lines.join("\n")}`;

			await until(
				() => t.h.jobs.row(started.jobId)?.remote === "pending",
				seen,
			);
			await until(
				() => ["Pull images", "Start", "Verify"].includes(at()),
				seen,
			);
			// the unit holds the app and the images with `flock`: the agent's sessions touch neither meanwhile
			const running = () =>
				onBox(
					`docker ps -q --no-trunc --filter label=dev.neo.stack=${stack.id}`,
				);
			await until(() => running() !== "", seen);
			const far = t.h.host.dockers.on(stack.box as never);
			await expect(
				far.containerAction(running(), "stop"),
			).rejects.toMatchObject({ code: "CONFLICT", message: APP_BUSY_TEXT });
			await expect(far.pruneImages({ all: false })).rejects.toMatchObject({
				code: "CONFLICT",
				message: IMAGES_BUSY_TEXT,
			});
			await host.cut(seen);
			await until(() => ["Start", "Verify"].includes(at()), seen);
			await host.cut(seen);
			await t.restart();
			await until(() => revision()?.result !== "running", seen, 5 * MINUTES);

			expect(revision()?.result, seen()).toBe("succeeded");
			await until(() => job()?.state === "succeeded", seen);
			// the box's Compose was limited, as the deploy log says (the second server is as protected as the first)
			expect(seen()).toContain(
				"Compose may open only this stack's own folder and what it needs to run",
			);
			// the unit of the deploy was started once (a second `up` would leave one container just the same)
			const unit = `neo-job-${started.jobId}.service`;
			expect(unitStarts(unit), unitEvidence(unit)).toBe("1");
			// one container, made once
			expect(
				onBox(
					`docker ps -a --filter label=dev.neo.stack=${stack.id} --format '{{.State}}'`,
				),
			).toBe("running");
			expect(
				execFileSync(
					"docker",
					[
						"exec",
						container,
						"curl",
						"-fsS",
						"--max-time",
						"20",
						`http://${addressOf(SECOND_NAME)}:${PORT}/`,
					],
					{ encoding: "utf8" },
				).trim(),
			).toBe("neo-box-hello");
			expect(
				onBox(`stat -c '%a %U' /var/lib/neo/stacks/${stack.id}/secrets.env`),
			).toBe("600 neo");
			expect(
				onBox("find /var/lib/neo/jobs -name input.json | wc -l").trim(),
			).toBe("0");
			expect(seen()).not.toContain(SECRET);
			// the same read found the unit's start above, so a "0" here is not a journal that shows nothing
			expect(onBox(`${JOURNAL} | grep -c '${SECRET}' || true`)).toBe("0");
		},
		15 * MINUTES,
	);
});
