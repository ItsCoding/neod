import type { Machine } from "@neo/shared";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { KeptDefinition } from "../ports.js";
import { firmwareHoldersOf } from "./holdings.js";

// Who owns the UEFI variables and the TPM state that go by a name and a UUID: every machine that is that name or UUID, and every machine
// one of whose kept definitions names the files. A rename (`virsh domrename`) leaves `<nvram>` as it was, so the name alone says nothing.

const WHO = { name: "web", uuid: "11111111-2222-4333-8444-555555555555" };
const OTHER = "99999999-2222-4333-8444-555555555555";
const FILE = "/var/lib/libvirt/qemu/nvram/web_VARS.qcow2";

const domain = (os: string, devices = "", tag = "domain") =>
	`<${tag} type='kvm'><name>m</name><os>${os}</os><devices>${devices}</devices></${tag}>`;
const nvram = (path: string) => `<nvram format='qcow2'>${path}</nvram>`;
const own = domain(nvram("/var/lib/libvirt/qemu/nvram/web-old_VARS.qcow2"));
const tpm = (path: string) =>
	`<tpm model='tpm-crb'><backend type='emulator' version='2.0'><source type='dir' path='${path}'/></backend></tpm>`;

const box = (
	machines: Record<
		string,
		{ id?: string; defs: KeptDefinition[] | (() => never) }
	>,
) => ({
	list: async () =>
		Object.entries(machines).map(
			([name, m]) => ({ name, id: m.id ?? OTHER, state: "stopped" }) as Machine,
		),
	definitions: async (name: string) => {
		const defs = machines[name]?.defs ?? [];
		return typeof defs === "function" ? defs() : defs;
	},
});

describe("firmwareHoldersOf", () => {
	test.each<[string, KeptDefinition[]]>([
		[
			"the persistent definition",
			[{ kind: "persistent", xml: domain(nvram(FILE)) }],
		],
		[
			"the new way libvirt writes the path",
			[
				{
					kind: "persistent",
					xml: domain(`<nvram type='file'><source file='${FILE}'/></nvram>`),
				},
			],
		],
		[
			"the live definition of a running machine",
			[
				{ kind: "persistent", xml: own },
				{ kind: "live", xml: domain(nvram(FILE)) },
			],
		],
		[
			"a managed save",
			[
				{ kind: "persistent", xml: own },
				{ kind: "managed-save", xml: domain(nvram(FILE)) },
			],
		],
		[
			"the domain of a snapshot",
			[
				{ kind: "persistent", xml: own },
				{
					kind: "snapshot",
					xml: `<domainsnapshot><name>s</name>${domain(nvram(FILE))}</domainsnapshot>`,
				},
			],
		],
		[
			"the inactive domain of a snapshot",
			[
				{ kind: "persistent", xml: own },
				{
					kind: "snapshot",
					xml: `<domainsnapshot><name>s</name>${domain("")}${domain(nvram(FILE), "", "inactiveDomain")}</domainsnapshot>`,
				},
			],
		],
		[
			"a TPM that names the folder of the UUID",
			[
				{
					kind: "persistent",
					xml: domain("", tpm(`/var/lib/libvirt/swtpm/${WHO.uuid}/tpm2`)),
				},
			],
		],
	])("a machine of another name owns the files by %s", async (_what, defs) => {
		expect(
			await firmwareHoldersOf(
				box({
					"web-old": { defs },
					bystander: { defs: [{ kind: "persistent", xml: own }] },
				}),
				WHO,
			),
		).toEqual(["web-old"]);
	});

	test("a machine of the name, and one of the UUID, own them whatever their definitions name", async () => {
		const defs: KeptDefinition[] = [{ kind: "persistent", xml: own }];
		expect(
			await firmwareHoldersOf(
				box({ web: { defs }, renamed: { id: WHO.uuid, defs } }),
				WHO,
			),
		).toEqual(["renamed", "web"]);
	});

	test("nobody names them: the files are a leftover", async () => {
		expect(
			await firmwareHoldersOf(
				box({
					"web-old": { defs: [{ kind: "persistent", xml: own }] },
					bios: { defs: [{ kind: "persistent", xml: domain("") }] },
					tpm: {
						defs: [
							{
								kind: "persistent",
								xml: domain("", tpm(`/var/lib/libvirt/swtpm/${OTHER}/tpm2`)),
							},
						],
					},
				}),
				WHO,
			),
		).toEqual([]);
	});

	test("a machine that is gone since the list was made owns nothing; one that cannot be read is not guessed about", async () => {
		const gone = () => {
			throw new NeoError("NOT_FOUND", "gone");
		};
		const busy = () => {
			throw new NeoError("UNAVAILABLE", "libvirt is busy");
		};
		expect(await firmwareHoldersOf(box({ gone: { defs: gone } }), WHO)).toEqual(
			[],
		);
		await expect(
			firmwareHoldersOf(box({ sick: { defs: busy } }), WHO),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringMatching(/sick cannot be read just now/),
		});
		// the machine of the name is no answer: a restore over it leaves it out, and the unreadable one may own the file
		await expect(
			firmwareHoldersOf(
				box({ web: { defs: busy }, sick: { defs: busy } }),
				WHO,
			),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(await firmwareHoldersOf(box({ web: { defs: busy } }), WHO)).toEqual([
			"web",
		]);
	});
});
