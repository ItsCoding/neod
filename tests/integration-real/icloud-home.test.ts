// A folder of the iCloud archive in the login user's home folder (storage order M4), on the dev target: what the worker's
// container does there is the login user's uid and gid plus the group `neo-stacks`, set by `docker run --user ... --group-add`.
// This checks the file system facts that depend on (files belong to the login user, neo gains no way into the home folder,
// the job folder is shared with the group and with nobody else) with `setpriv`, which sets the same ids as Docker does, on a
// stand-in neo user and group of its own. The dev target is the only real host a test may touch.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ok, run, sh, skipRealHost } from "./helpers.js";

const LOGIN = process.env.NEO_DEV_TARGET_USER || "user";
const STAND_IN = "neom4";
const GROUP = "neom4stacks";
const JOB = "/var/tmp/neo-icloud-home-job";

describe.skipIf(skipRealHost)("an iCloud folder in the home folder", () => {
	beforeAll(() => {
		sh(
			`id -u ${STAND_IN} >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin ${STAND_IN}`,
		);
		sh(`getent group ${GROUP} >/dev/null || groupadd --system ${GROUP}`);
		sh(`usermod -aG ${GROUP} ${STAND_IN}`);
		sh(`rm -rf ${JOB} "$(getent passwd ${LOGIN} | cut -d: -f6)/iCloud Drive"`);
	});
	afterAll(() => {
		sh(`rm -rf ${JOB} "$(getent passwd ${LOGIN} | cut -d: -f6)/iCloud Drive"`);
		sh(`userdel ${STAND_IN} 2>/dev/null; groupdel ${GROUP} 2>/dev/null; true`);
	});

	const home = () => sh(`getent passwd ${LOGIN} | cut -d: -f6`).trim();
	const ids = () => ({
		uid: sh(`id -u ${LOGIN}`).trim(),
		gid: sh(`id -g ${LOGIN}`).trim(),
		stacks: sh(`getent group ${GROUP} | cut -d: -f3`).trim(),
	});

	it("is made by the login user, written as the login user, and not reachable by neo", () => {
		const { uid, gid, stacks } = ids();
		// the folder is made as the login user (the file helper does it; here the same account does)
		ok(["mkdir", `${home()}/iCloud Drive`], LOGIN);
		// what the container does: the login user's ids and the group neo-stacks
		const asWorker = (cmd: string) =>
			run([
				"setpriv",
				`--reuid=${uid}`,
				`--regid=${gid}`,
				`--groups=${stacks}`,
				"bash",
				"-c",
				cmd,
			]);
		expect(
			asWorker(
				`umask 027; mkdir '${home()}/iCloud Drive/Documents' && echo hi > '${home()}/iCloud Drive/Documents/a.txt'`,
			).status,
		).toBe(0);
		expect(
			sh(`stat -c %U:%G '${home()}/iCloud Drive/Documents/a.txt'`).trim(),
		).toBe(`${LOGIN}:${LOGIN}`);
		// the group neo-stacks gives no way into the home folder, and neither does neo's own account
		expect(
			run(["runuser", "-u", STAND_IN, "--", "ls", home()]).status,
		).not.toBe(0);
		expect(
			run([
				"runuser",
				"-u",
				STAND_IN,
				"--",
				"cat",
				`${home()}/iCloud Drive/Documents/a.txt`,
			]).status,
		).not.toBe(0);
	});

	it("shares the job folder with the group only: the worker writes its session there, neo reads it, nobody else does", () => {
		const { uid, gid, stacks } = ids();
		// neo makes the folder: mode 2770, group neo-stacks, nothing in it readable by others
		sh(`install -d -o ${STAND_IN} -g ${GROUP} -m 2770 ${JOB} ${JOB}/session`);
		sh(`install -o ${STAND_IN} -g ${GROUP} -m 660 /dev/null ${JOB}/input.json`);
		const worker = run([
			"setpriv",
			`--reuid=${uid}`,
			`--regid=${gid}`,
			`--groups=${stacks}`,
			"bash",
			"-c",
			`umask 027; echo cookie > ${JOB}/session/token && cat ${JOB}/input.json && rm ${JOB}/input.json`,
		]);
		expect(worker.status).toBe(0);
		// the file the worker wrote carries the folder's group (setgid), so neo (a member) reads it
		expect(sh(`stat -c %G ${JOB}/session/token`).trim()).toBe(GROUP);
		expect(
			run([
				"runuser",
				"-u",
				STAND_IN,
				"--",
				"cat",
				`${JOB}/session/token`,
			]).out.trim(),
		).toBe("cookie");
		// no entry of the job folder is readable, writable or searchable by others
		expect(sh(`find ${JOB} -perm /007 | wc -l`).trim()).toBe("0");
		// somebody who is neither neo nor in the group cannot look into it
		expect(
			run([
				"setpriv",
				"--reuid=65534",
				"--regid=65534",
				"--clear-groups",
				"ls",
				JOB,
			]).status,
		).not.toBe(0);
	});
});
