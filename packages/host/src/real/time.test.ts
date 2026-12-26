import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createRealTime } from "./time.js";

const made: string[] = [];
afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

/** A tree with the two files of /etc the driver reads. */
function etc(zone: string, hostname: string): string {
	const root = mkdtempSync(join(tmpdir(), "neo-time-"));
	made.push(root);
	mkdirSync(join(root, "etc"));
	symlinkSync(`../usr/share/zoneinfo/${zone}`, join(root, "etc", "localtime"));
	writeFileSync(join(root, "etc", "hostname"), hostname);
	return root;
}

function exec(stdout: string, code = 0) {
	const calls: { file: string; args: string[] }[] = [];
	const run: HostExec = async (file, args) => {
		calls.push({ file, args });
		return { code, stdout, stderr: code ? "it failed" : "" };
	};
	return { calls, run };
}

describe("the real time driver", () => {
	test("offers no zone of the host's list that times cannot be computed in", async () => {
		const { run } = exec("Europe/Berlin\nFactory\nUTC\n");
		const time = createRealTime({ exec: run, root: etc("UTC", "neo-host\n") });
		await expect(time.zones()).resolves.toEqual(["Europe/Berlin", "UTC"]);
	});

	test("an unfinished rename is what its note says, and only a host name", async () => {
		const root = etc("UTC", "neo-host\n");
		const time = createRealTime({ exec: exec("").run, root });
		await expect(time.unfinishedRename()).resolves.toBeNull();
		mkdirSync(join(root, "etc", "neo"));
		const note = join(root, "etc", "neo", "host-rename");
		writeFileSync(note, "to=attic\nwas=neo-host\nfrom=neo-host\n");
		await expect(time.unfinishedRename()).resolves.toEqual({
			to: "attic",
			was: "neo-host",
		});
		writeFileSync(note, "to=attic\nwas=Not A Name\n");
		await expect(time.unfinishedRename()).resolves.toEqual({
			to: "attic",
			was: null,
		});
		writeFileSync(note, "to=not a name\n");
		await expect(time.unfinishedRename()).resolves.toBeNull();
	});

	test.each<[string, Record<string, string>, boolean]>([
		["a server without cloud-init", {}, false],
		[
			"the head cloud-init writes into the hosts file",
			{
				"etc/hosts":
					"# Your system has configured 'manage_etc_hosts' as True.\n127.0.1.1 neo-host\n",
			},
			true,
		],
		[
			"the setting itself",
			{
				"etc/cloud/cloud.cfg": "users:\n  - default\nmanage_etc_hosts: true\n",
			},
			true,
		],
		[
			"the setting in a file of cloud.cfg.d",
			{
				"etc/cloud/cloud.cfg.d/90-hosts.cfg": "manage_etc_hosts: 'localhost'\n",
			},
			true,
		],
		[
			"the setting switched off",
			{ "etc/cloud/cloud.cfg": "manage_etc_hosts: false\n" },
			false,
		],
		[
			"the setting as a comment",
			{ "etc/cloud/cloud.cfg": "# manage_etc_hosts: true\n" },
			false,
		],
	])("whether cloud-init writes the hosts file: %s", async (_, files, said) => {
		const root = etc("UTC", "neo-host\n");
		for (const [path, text] of Object.entries(files)) {
			mkdirSync(join(root, path, ".."), { recursive: true });
			writeFileSync(join(root, path), text);
		}
		const time = createRealTime({ exec: exec("").run, root });
		await expect(time.cloudInit()).resolves.toBe(said);
	});

	test("status is one timedatectl show with a fixed argv", async () => {
		const { calls, run } = exec(
			"Timezone=Europe/Berlin\nCanNTP=yes\nNTP=no\nNTPSynchronized=yes\n",
		);
		const time = createRealTime({ exec: run, root: etc("UTC", "neo-host\n") });
		await expect(time.status()).resolves.toEqual({
			zone: "Europe/Berlin",
			ntp: { supported: true, enabled: false, synchronized: true },
		});
		expect(calls).toEqual([
			{
				file: "/usr/bin/timedatectl",
				args: [
					"show",
					"--property=Timezone",
					"--property=CanNTP",
					"--property=NTP",
					"--property=NTPSynchronized",
				],
			},
		]);
	});

	test("a host without a time service says so", async () => {
		const { run } = exec(
			"Timezone=UTC\nCanNTP=no\nNTP=no\nNTPSynchronized=no\n",
		);
		const time = createRealTime({ exec: run, root: etc("UTC", "neo-host") });
		await expect(time.status()).resolves.toMatchObject({
			ntp: { supported: false, enabled: false, synchronized: false },
		});
	});

	test("zones are the lines timedatectl prints, asked once", async () => {
		const { calls, run } = exec("Europe/Berlin\nUTC\n\nbad zone!\n");
		const time = createRealTime({ exec: run, root: etc("UTC", "neo-host") });
		await expect(time.zones()).resolves.toEqual(["Europe/Berlin", "UTC"]);
		await time.zones();
		expect(calls).toEqual([
			{ file: "/usr/bin/timedatectl", args: ["list-timezones"] },
		]);
	});

	test("a failing timedatectl is UNAVAILABLE and nothing is cached", async () => {
		const { run } = exec("", 1);
		const time = createRealTime({ exec: run, root: etc("UTC", "neo-host") });
		await expect(time.status()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(time.zones()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		await expect(time.zones()).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("the name is read from /etc/hostname, again each time", async () => {
		const root = etc("UTC", "neo-host\n");
		const time = createRealTime({ exec: exec("").run, root });
		await expect(time.hostName()).resolves.toBe("neo-host");
		writeFileSync(join(root, "etc", "hostname"), "# set by hand\nattic\n");
		await expect(time.hostName()).resolves.toBe("attic");
	});

	test("what neod started with stays when the files change", () => {
		const root = etc("Europe/Lisbon", "neo-host");
		const time = createRealTime({
			exec: exec("").run,
			root,
			processName: () => "neo-host",
		});
		rmSync(join(root, "etc", "localtime"));
		symlinkSync(
			"/usr/share/zoneinfo/Asia/Tokyo",
			join(root, "etc", "localtime"),
		);
		const running = time.running();
		expect(running.zone).toBe("Europe/Lisbon");
		expect(running.hostName).toBe("neo-host");
		expect(running.id).toMatch(/^[0-9a-f]{16}$/);
		expect(time.running().id).toBe(running.id);
	});

	test("each driver, so each neod process, has its own id", () => {
		const root = etc("UTC", "neo-host");
		expect(createRealTime({ root }).running().id).not.toBe(
			createRealTime({ root }).running().id,
		);
	});
});
