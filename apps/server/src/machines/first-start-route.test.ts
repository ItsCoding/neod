import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IsoImage, JobView, MachineDetail } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type AppRig, appRig, CallError } from "../../test/image-rig.js";
import { qcow2 } from "../../test/made-images.js";
import { readIso } from "../../test/read-iso.js";
import { recordImage } from "../images/records.js";
import { seedName } from "../images/seed-volumes.js";

const PASSWORD = "Zebra-Lantern-4711";
const KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGtra2tra2tra2tra2s user@laptop";
const IMAGE = {
	kind: "import",
	image: { pool: "neo-iso", volume: "cloud.qcow2" },
};
const FIRST = {
	user: "demo",
	password: PASSWORD,
	sshKey: KEY,
	guestAgent: true,
};

let rig: AppRig;
let onDefine: (() => Promise<void>) | undefined;
beforeEach(async () => {
	onDefine = undefined;
	rig = await appRig({
		features: ["machines", "machines.iso-url", "machines.backups"],
		vm: (vm) => ({
			define: async (spec) => {
				await onDefine?.();
				await vm.define(spec);
			},
		}),
	});
	const sent = await rig.upload("cloud.qcow2", qcow2());
	expect(sent, sent.message).toMatchObject({ state: "succeeded" });
});
afterEach(() => rig.close());

/** Creates a machine and waits until the server's list has it, as a page does. */
const create: AppRig["create"] = async (over) => {
	const view = await rig.create(over);
	if (view.state === "succeeded")
		await vi.waitFor(async () => {
			const list = await rig.query<{ name: string }[]>("machines.list");
			expect(list.map((m) => m.name)).toContain(over.name ?? "vm-new");
		});
	return view;
};
const seeds = async () =>
	(await rig.mock.volumes("neo-iso"))
		.map((v) => v.name)
		.filter((name) => name.startsWith("neo-seed-"))
		.sort();
const seedOn = async (name: string) => {
	const { stream } = await rig.mock.readVolume("neo-iso", name);
	const { files } = readIso(Buffer.concat(await stream.toArray()));
	return {
		meta: JSON.parse(files["meta-data"] as string),
		user: JSON.parse(
			(files["user-data"] as string).slice("#cloud-config\n".length),
		),
	};
};
const get = (name: string) =>
	rig.query<MachineDetail>("machines.get", { name });

/** Everything the server keeps: each row of each table and each file it wrote. */
function kept(): string {
	const sql = rig.db.$client;
	const tables = sql
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
		.all() as { name: string }[];
	const files = readdirSync(rig.dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => readFileSync(join(entry.parentPath, entry.name), "latin1"));
	return [
		...tables.map(({ name }) =>
			JSON.stringify(sql.prepare(`SELECT * FROM "${name}"`).all()),
		),
		...files,
	].join("\n");
}
const expectNoSecret = (text: string) => {
	expect(text).not.toContain(PASSWORD);
	expect(text).not.toContain("$6$");
};

describe("a new system with a user", () => {
	test("reads it from a CD of its own; the password is nowhere, and its hash only there", async () => {
		const view = await create({ source: IMAGE, firstStart: FIRST });
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		const made = await get("vm-new");
		expect(made.cdroms.map((cd) => cd.image?.volume ?? null)).toEqual([
			null,
			seedName(made.id, true),
		]);
		expect(made.firstStart).toMatchObject({
			kind: "first",
			state: "waiting",
			givenAt: null,
			// for the machine's page: how to sign in once it is through
			user: "demo",
		});
		const { meta, user } = await seedOn(seedName(made.id, true));
		expect(meta["instance-id"]).toBe(`neod-${made.id}`);
		expect(user.users[0]).toMatchObject({
			name: "demo",
			hashed_passwd: expect.stringMatching(/^\$6\$/),
			ssh_authorized_keys: [KEY],
		});
		expect((await seedOn(seedName(made.id))).user).toEqual({ users: [] });
		expectNoSecret(kept());
		expectNoSecret(JSON.stringify([view, made, rig.ran]));
		expect(kept()).toContain("machine.create import linux");
	});

	test("a job that fails leaves no CD, no note and no secret", async () => {
		onDefine = async () => {
			throw new NeoError("INTERNAL", "libvirt said no");
		};
		const view = await create({ source: IMAGE, firstStart: FIRST });
		expect(view.state).toBe("failed");
		expect(await seeds()).toEqual([]);
		expectNoSecret(kept() + JSON.stringify(view));
		expect(
			rig.db.$client.prepare("SELECT * FROM machine_first_start").all(),
		).toEqual([]);
	});

	test("nor does one that is cancelled after the CDs were made", async () => {
		let jobId = "";
		onDefine = async () => {
			jobId = rig.jobs.list({ active: true })[0]?.id ?? "";
			await rig.jobs.cancel(jobId);
		};
		const view = await create({ source: IMAGE, firstStart: FIRST });
		expect(view.state).toBe("cancelled");
		expect(await seeds()).toEqual([]);
		expect(await rig.mock.get("vm-new")).toBeNull();
		expectNoSecret(kept() + JSON.stringify(view));
	});

	test("a refused request does not say the password back", async () => {
		for (const over of [
			{ firstStart: { ...FIRST, user: "root" } },
			{ firstStart: { ...FIRST, password: `${PASSWORD}\n` } },
			{ firstStart: FIRST, source: { kind: "blank" } },
			{ firstStart: FIRST, preset: "other" },
		]) {
			const error = await rig
				.create({ source: IMAGE, ...over })
				.catch((e: unknown) => e);
			expect(error).toBeInstanceOf(CallError);
			expectNoSecret((error as CallError).body);
		}
		expect(rig.jobs.list({ kind: "machine.create" })).toEqual([]);
		expectNoSecret(kept());
	});

	test("is not copied, kept or moved before it has read its CD", async () => {
		await create({ source: IMAGE, firstStart: FIRST });
		const opId = randomUUID();
		await expect(
			rig.call("machines.snapshots.create", {
				name: "vm-new",
				snapshot: "one",
				description: "",
				memory: false,
				opId,
			}),
		).rejects.toThrow(/still at its first start/);
		await expect(
			create({ name: "two", source: { kind: "clone", from: "vm-new" } }),
		).rejects.toThrow(/still at its first start/);
		await expect(
			rig.call("iso.fromDisk", {
				machine: "vm-new",
				target: "vda",
				name: "x.qcow2",
			}),
		).rejects.toThrow(/still at its first start/);
		await expect(
			rig.call("machines.cdrom.set", {
				name: "vm-new",
				target: "sdb",
				image: null,
				opId: randomUUID(),
			}),
		).rejects.toThrow(/reads its first set-up from this drive/);
	});

	test("can be ended by the owner, and is a machine like any other then", async () => {
		await create({ source: IMAGE, firstStart: FIRST });
		await rig.call("machines.firstStart.done", { name: "vm-new" });
		const made = await get("vm-new");
		expect(made.firstStart?.state).toBe("given");
		expect(await seeds()).toEqual([seedName(made.id)]);
		expect(kept()).toContain("machine.first-start.done");
		await rig.call("machines.snapshots.create", {
			name: "vm-new",
			snapshot: "one",
			description: "",
			memory: false,
			opId: randomUUID(),
		});
	});

	test("takes its CDs and its notes along when it is deleted", async () => {
		await create({ source: IMAGE, firstStart: FIRST });
		await rig.call("machines.delete", {
			name: "vm-new",
			deleteDisks: true,
			opId: randomUUID(),
		});
		expect(await seeds()).toEqual([]);
		for (const table of ["machine_first_start", "machine_origin"])
			expect(rig.db.$client.prepare(`SELECT * FROM ${table}`).all()).toEqual(
				[],
			);
	});
});

describe("a copy", () => {
	const identityOf = async (view: JobView, name: string) => {
		expect(view, view.message).toMatchObject({ state: "succeeded" });
		const made = await get(name);
		return { made, row: made.firstStart };
	};

	test("of a Linux machine gets an identity of its own, unless the owner says no", async () => {
		await create({ name: "web" });
		const { made, row } = await identityOf(
			await create({ name: "two", source: { kind: "clone", from: "web" } }),
			"two",
		);
		expect(row).toMatchObject({
			kind: "identity",
			state: "waiting",
			source: "web",
		});
		const { meta, user } = await seedOn(seedName(made.id));
		expect(meta).toEqual({
			"instance-id": `neod-${made.id}`,
			"local-hostname": "two",
		});
		expect(user).toMatchObject({ users: [], ssh_deletekeys: true });

		const same = await identityOf(
			await create({
				name: "three",
				source: { kind: "clone", from: "web" },
				ownIdentity: false,
			}),
			"three",
		);
		expect(same.row).toBeUndefined();
		expect(same.made.cdroms).toEqual([]);
	});

	test("that stays who it is keeps the instance id its cloud-init knows", async () => {
		await create({ name: "web" });
		await create({ name: "two", source: { kind: "clone", from: "web" } });
		const two = await get("two");
		const { made, row } = await identityOf(
			await create({
				name: "three",
				source: { kind: "clone", from: "two" },
				ownIdentity: false,
			}),
			"three",
		);
		expect(row).toMatchObject({ state: "confirmed" });
		expect(await seedOn(seedName(made.id))).toEqual({
			meta: { "instance-id": `neod-${two.id}`, "local-hostname": "two" },
			user: { users: [] },
		});
	});

	test("from an image of a machine too; an uploaded image is left as it is", async () => {
		const uploaded = await identityOf(
			await create({ name: "mine", source: IMAGE }),
			"mine",
		);
		expect(uploaded.row).toBeUndefined();
		expect(uploaded.made.cdroms).toEqual([]);

		const file = (await rig.mock.volumes("neo-iso")).find(
			(v) => v.name === "cloud.qcow2",
		);
		const bytes = file?.capacityBytes ?? 0;
		recordImage(
			rig.db,
			{ box: "local", name: "cloud.qcow2" },
			{
				format: "qcow2",
				compressed: false,
				fileBytes: bytes,
				virtualBytes: 2 ** 30,
				seen: { bytes, mtime: file?.mtime ?? null },
			},
			{ origin: { kind: "machine", ref: "golden" } },
			rig.clock.now,
		);
		const copy = await identityOf(
			await create({ name: "copy", source: IMAGE }),
			"copy",
		);
		expect(copy.row).toMatchObject({ kind: "identity", source: "golden" });
		await create({ name: "user", source: IMAGE, firstStart: FIRST });
		const { user } = await seedOn(seedName((await get("user")).id, true));
		expect(user).toMatchObject({
			ssh_deletekeys: true,
			power_state: { mode: "reboot" },
		});
	});

	test("of a Windows machine is the owner's to do, with the command", async () => {
		const image = {
			name: "win",
			preset: "windows11",
			source: IMAGE,
			ownIdentity: true,
		};
		const { row } = await identityOf(await create(image), "win");
		expect(row).toMatchObject({
			state: "by-hand",
			commands: [expect.stringContaining("sysprep.exe")],
		});
		await rig.call("machines.firstStart.done", { name: "win" });
		expect((await get("win")).firstStart).toMatchObject({
			state: "confirmed",
			commands: [],
		});
	});
});

test("the CDs are on no list, and nobody else may use, replace or delete them", async () => {
	await create({ source: IMAGE, firstStart: FIRST });
	const name = seedName((await get("vm-new")).id, true);
	const listed = await rig.query<IsoImage[]>("iso.list");
	expect(listed.map((i) => i.name)).toContain("cloud.qcow2");
	expect(listed.filter((i) => i.name.startsWith("neo-seed-"))).toEqual([]);
	const image = { pool: "neo-iso", volume: name };
	const own = /neod's own/;
	await expect(
		rig.call("iso.delete", { name, pool: "neo-iso" }),
	).rejects.toThrow(own);
	await expect(
		rig.call("iso.upload.begin", { name, sizeBytes: 4096 }),
	).rejects.toThrow(own);
	await expect(
		rig.call("iso.download", {
			name,
			url: "https://example.com/x.iso",
			allowLan: false,
		}),
	).rejects.toThrow(own);
	await expect(
		create({ name: "thief", source: { kind: "iso", image } }),
	).rejects.toThrow(own);
	await expect(
		create({ name: "thief", source: { kind: "import", image } }),
	).rejects.toThrow(own);
	await create({ name: "other" });
	await expect(
		rig.call("machines.cdrom.set", {
			name: "other",
			image,
			opId: randomUUID(),
		}),
	).rejects.toThrow(own);
	expect(await seeds()).toContain(name);
});
