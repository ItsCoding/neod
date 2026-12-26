import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { askHelper } from "./ask-helper.js";
import { run, sh, skipRealHost } from "./helpers.js";
import {
	installNeo,
	type NeoHost,
	PASSWORD,
	removeNeoHost,
} from "./neo-host.js";
import { waitFor } from "./vm-api.js";

// Renaming the server on a real host (Settings > Date, time & name): neo-helper runs the installed script, neod restarts by
// itself, sudo still works without a warning and the panel answers to the new name.

const remote = `/var/tmp/neo-name-test-${process.pid}`;
const NAME = "neo-attic";

interface TimeView {
	hostName: string;
	renameUnfinished: string | null;
	running: { id: string; hostName: string };
	helper: string;
}

describe.skipIf(skipRealHost)("renaming the server", () => {
	let host: NeoHost;
	let before = "";

	beforeAll(async () => {
		before = sh("hostname").trim();
		// Docker mounts its own file over /etc/hostname, and hostnamed replaces the file, which a mount does not allow
		sh(
			'if findmnt --mountpoint /etc/hostname >/dev/null; then name=$(cat /etc/hostname); umount /etc/hostname; echo "$name" >/etc/hostname; fi',
		);
		host = await installNeo(remote, ["home", "settings"]);
	}, 15 * 60_000);

	afterAll(() => {
		run(["bash", "/usr/local/lib/neo/host/set-name.sh", before]);
		if (host) removeNeoHost(host);
	}, 300_000);

	const view = () => host.api.query<TimeView>("host.time.get");
	const sudoSays = () => sh("sudo -n true 2>&1").trim();
	const statusFor = (name: string) =>
		sh(
			`curl -s -o /dev/null -w '%{http_code}' -H 'host: ${name}:8080' http://127.0.0.1:8080/`,
		).trim();

	it("starts from a helper that knows the change, and refuses what is no name", () => {
		expect(view()).toMatchObject({ hostName: before, helper: "ready" });
		expect(sudoSays()).toBe("");
		expect(statusFor(NAME)).not.toBe("200");
		host.api.do("auth.confirm", { password: PASSWORD });
		const answer = host.api.mutate("host.name.set", { name: "../etc" });
		expect(answer.error?.data?.code).toBe("BAD_REQUEST");
		expect(askHelper("host.name.set", { name: "../etc" })).toMatchObject({
			ok: false,
			error: { code: "INVALID" },
		});
		expect(sh("hostname").trim()).toBe(before);
	});

	it("renames: the host resolves its name, sudo is quiet and the panel answers to it", async () => {
		const started = view().running.id;
		host.api.do("auth.confirm", { password: PASSWORD });
		expect(host.api.do("host.name.set", { name: NAME })).toEqual({
			replaces: started,
		});
		const after = await waitFor(
			"neod to start again",
			() => {
				try {
					const now = view();
					return now.running.id === started ? null : now;
				} catch {
					return null;
				}
			},
			90_000,
		);
		expect(after).toMatchObject({
			hostName: NAME,
			running: { hostName: NAME },
			renameUnfinished: null,
		});
		expect(sh("hostname").trim()).toBe(NAME);
		expect(sh("cat /etc/hostname").trim()).toBe(NAME);
		expect(sudoSays()).toBe("");
		const loopback = sh("grep '^127\\.0\\.1\\.1' /etc/hosts");
		expect(loopback).toContain(NAME);
		expect(loopback).not.toContain(before);
		const origins = sh("grep '^NEO_ORIGINS=' /etc/neo/neo.env");
		expect(origins).toContain(`http://${NAME}:8080`);
		expect(origins).toContain(`http://${before}:8080`);
		expect(statusFor(NAME)).toBe("200");
	});
});
