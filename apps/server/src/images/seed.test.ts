import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readIso } from "../../test/read-iso.js";
import { isoImage } from "./iso9660.js";
import { hashPassword } from "./password-hash.js";
import { firstSeed, hostNameOf, identitySeed, quietSeed } from "./seed.js";

const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a77";
const VM = { uuid: UUID, name: "vm-new" };
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGtra2tra2tra2tra2s user@laptop";
const HASH = `$6$saltsalt$${"a".repeat(86)}`;

/** What the two files of a seed say (plain ASCII, whatever the values are). */
function said(image: Buffer) {
	const { files } = readIso(image);
	const user = files["user-data"] as string;
	expect(user.startsWith("#cloud-config\n")).toBe(true);
	expect(user).toMatch(/^[\n\x20-\x7e]*$/);
	return {
		meta: JSON.parse(files["meta-data"] as string),
		user: JSON.parse(user.slice("#cloud-config\n".length)),
	};
}

describe("the CD image", () => {
	const files = [
		{ name: "user-data", content: Buffer.from("u".repeat(5000)) },
		{ name: "meta-data", content: Buffer.from("m") },
		{ name: "empty", content: Buffer.alloc(0) },
	];

	test("holds the files under their names, and both descriptors have the label", () => {
		const read = readIso(isoImage("cidata", files));
		expect(read.labels).toEqual(["cidata", "cidata"]);
		expect(read.files).toEqual({
			empty: "",
			"meta-data": "m",
			"user-data": "u".repeat(5000),
		});
		expect(Object.keys(read.shortNames)).toEqual([
			"EMPTY.;1",
			"META_DATA.;1",
			"USER_DATA.;1",
		]);
	});

	test("is whole sectors, says its own length, and is the same for the same files", () => {
		const image = isoImage("cidata", files);
		expect(image.length % 2048).toBe(0);
		expect(image.readUInt32LE(16 * 2048 + 80) * 2048).toBe(image.length);
		expect(isoImage("cidata", files).equals(image)).toBe(true);
	});

	test.each(["../x", "a/b", "", "a b"])("refuses the name %j", (name) => {
		expect(() =>
			isoImage("cidata", [{ name, content: Buffer.alloc(1) }]),
		).toThrow();
	});

	const blkid = ["/usr/sbin/blkid", "/sbin/blkid"].find(existsSync);
	test.skipIf(!blkid)("blkid finds the label cidata", () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-seed-"));
		try {
			const file = join(dir, "seed.iso");
			writeFileSync(file, quietSeed(VM));
			const out = execFileSync(blkid as string, ["-p", "-o", "export", file], {
				encoding: "utf8",
			});
			expect(out).toMatch(/^LABEL=cidata$/m);
			expect(out).toMatch(/^TYPE=iso9660$/m);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the seeds", () => {
	test("the first one: name, user, key and password", () => {
		const { meta, user } = said(
			firstSeed(VM, {
				user: "user",
				sshKey: KEY,
				passwordHash: HASH,
				guestAgent: true,
			}),
		);
		expect(meta).toEqual({
			"instance-id": `neod-${UUID}`,
			"local-hostname": "vm-new",
		});
		expect(user).toEqual({
			users: [
				{
					name: "user",
					shell: "/bin/bash",
					sudo: "ALL=(ALL) ALL",
					lock_passwd: false,
					hashed_passwd: HASH,
					ssh_authorized_keys: [KEY],
				},
			],
			ssh_pwauth: false,
			package_update: true,
			packages: ["qemu-guest-agent"],
			runcmd: [["systemctl", "start", "qemu-guest-agent"]],
		});
	});

	test("a key alone: no password to ask for, and none to sign in with", () => {
		const { user } = said(
			firstSeed(VM, { user: "user", sshKey: KEY, guestAgent: false }),
		);
		expect(user).toEqual({
			users: [
				{
					name: "user",
					shell: "/bin/bash",
					sudo: "ALL=(ALL) NOPASSWD:ALL",
					lock_passwd: true,
					ssh_authorized_keys: [KEY],
				},
			],
			ssh_pwauth: false,
		});
	});

	test("a password alone may be used over the network", () => {
		const { user } = said(
			firstSeed(VM, { user: "user", passwordHash: HASH, guestAgent: false }),
		);
		expect(user.ssh_pwauth).toBe(true);
	});

	test("the quiet one has the same id and name, and nothing of what was given", () => {
		const { meta, user } = said(quietSeed(VM));
		expect(meta).toEqual(
			said(firstSeed(VM, { user: "user", sshKey: KEY, guestAgent: false }))
				.meta,
		);
		expect(user).toEqual({ users: [] });
	});

	test("the identity one empties the machine ID once and restarts, and has no user and no secret", () => {
		const { meta, user } = said(identitySeed(VM));
		expect(meta["instance-id"]).toBe(`neod-${UUID}`);
		expect(user).toEqual({
			users: [],
			ssh_deletekeys: true,
			runcmd: [
				[
					"sh",
					"-c",
					"if [ -d /run/systemd/system ] && [ -f /etc/machine-id ]; then rm -f /var/lib/dbus/machine-id; truncate -s 0 /etc/machine-id; fi",
				],
			],
			power_state: expect.objectContaining({
				mode: "reboot",
				condition: "test -d /run/systemd/system",
			}),
		});
		// `bootcmd` would run at every start: the machine would restart for ever
		expect(user).not.toHaveProperty("bootcmd");
	});

	// Checked before they get here; should one slip through, it still stays a value.
	test.each([
		'x"}],"runcmd":["reboot"],"y":[{"a":"',
		"x\nruncmd:\n  - reboot",
		"x # comment",
		"{{ ds.meta_data }}",
		"$PATH",
		"---\n...",
		"\u2028x",
	])("the value %j adds no setting", (bad) => {
		const { meta, user } = said(
			firstSeed(
				{ uuid: UUID, name: bad },
				{ user: bad, sshKey: bad, passwordHash: bad, guestAgent: false },
			),
		);
		expect(Object.keys(meta)).toEqual(["instance-id", "local-hostname"]);
		expect(meta["local-hostname"]).toMatch(/^[a-z0-9-]+$/);
		expect(Object.keys(user)).toEqual(["users", "ssh_pwauth"]);
		expect(user.users).toHaveLength(1);
		expect(user.users[0]).toMatchObject({
			name: bad,
			hashed_passwd: bad,
			ssh_authorized_keys: [bad],
		});
	});

	test.each([
		["vm-new", "vm-new"],
		["My Server (old)", "my-server-old"],
		["--", "machine"],
		["a".repeat(80), "a".repeat(63)],
		["web-", "web"],
	])("the host name of %j is %s", (name, host) => {
		expect(hostNameOf(name)).toBe(host);
	});
});

describe("the password", () => {
	test("is hashed as /etc/shadow has it, with another salt each time", async () => {
		const one = await hashPassword("correct horse ü$1");
		const two = await hashPassword("correct horse ü$1");
		expect(one).toMatch(/^\$6\$/);
		expect(two).not.toBe(one);
		// the same salt gives the same hash: it is the password's
		const salt = one.split("$")[2] as string;
		const again = execFileSync(
			"openssl",
			["passwd", "-6", "-salt", salt, "-stdin"],
			{ input: "correct horse ü$1\n", encoding: "utf8" },
		).trim();
		expect(again).toBe(one);
	});

	test("goes to openssl on its input, not in its arguments or its environment", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-openssl-"));
		const path = process.env.PATH;
		try {
			writeFileSync(
				join(dir, "openssl"),
				`#!/bin/sh\n{ echo "$@"; env; } > "${dir}/seen"\nread -r line\necho "$line" > "${dir}/input"\necho '$6$ab$cdefgh'\n`,
				{ mode: 0o755 },
			);
			process.env.PATH = `${dir}:${path}`;
			await hashPassword("correct horse").catch(() => {});
			expect(readFileSync(join(dir, "input"), "utf8")).toBe("correct horse\n");
			const seen = readFileSync(join(dir, "seen"), "utf8");
			expect(seen).toContain("passwd -6 -stdin");
			expect(seen).not.toContain("correct horse");
		} finally {
			process.env.PATH = path;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a failure says nothing about it", async () => {
		const path = process.env.PATH;
		process.env.PATH = "/nonexistent";
		try {
			await expect(hashPassword("correct horse")).rejects.toMatchObject({
				code: "INTERNAL",
				message: "The password could not be prepared for the new system",
			});
		} finally {
			process.env.PATH = path;
		}
	});
});
