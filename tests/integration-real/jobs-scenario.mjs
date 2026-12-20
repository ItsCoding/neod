// Throwaway helper for jobs.test.ts. It is not shipped. It runs INSIDE the dev target, as the neo user, with the installed
// app's own code: a JobService over the real database and the SystemdRunner, as neo-server builds them. It starts one
// job and exits; the job then runs as its own unit (neo-job-<id>), independent of this process and of neo.service.
//
//   NEO_TEST_JOBS=1 node jobs-scenario.mjs start '{"ms":8000,"output":"hello"}'
//
// Prints `JOB <id>` and exits 0.

const app = "/opt/neo/current/app";
const [command, paramsJson = "{}"] = process.argv.slice(2);
if (command !== "start")
	throw new Error("usage: jobs-scenario.mjs start <params json>");

const { openDb } = await import(`${app}/dist/db/open.js`);
const { JobService } = await import(`${app}/dist/jobs/service.js`);
const { SystemdRunner } = await import(`${app}/dist/jobs/systemd-runner.js`);
const { enabledJobKinds } = await import(`${app}/dist/jobs/kinds/index.js`);
const { createHost } = await import(
	`${app}/node_modules/@neo/host/dist/index.js`
);

const root = "/var/lib/neo/jobs";
const service = new JobService({
	db: openDb("/var/lib/neo/neo.db"),
	root,
	clock: Date.now,
	mode: "runner",
	runner: new SystemdRunner({ root }),
	host: createHost({ NEO_HOST: "real" }, {}),
});
for (const impl of enabledJobKinds()) service.register(impl);
const job = await service.start("test.sleep", JSON.parse(paramsJson));
console.log(`JOB ${job.id}`);
