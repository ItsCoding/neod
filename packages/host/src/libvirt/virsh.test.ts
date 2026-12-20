import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import {
	assertDomainName,
	createVirsh,
	isAmbiguousDomainRef,
} from "./virsh.js";

function fakeExec(
	reply: { code?: number; stdout?: string; stderr?: string } = {},
): { exec: HostExec; calls: { file: string; args: string[] }[] } {
	const calls: { file: string; args: string[] }[] = [];
	const exec: HostExec = async (file, args) => {
		calls.push({ file, args });
		return {
			code: reply.code ?? 0,
			stdout: reply.stdout ?? "",
			stderr: reply.stderr ?? "",
		};
	};
	return { exec, calls };
}

describe("createVirsh", () => {
	test('start sends ["-c","qemu:///system","start","--domain","dev-01"]', async () => {
		const { exec, calls } = fakeExec();
		await createVirsh(exec).run(["start", "--domain", "dev-01"]);
		expect(calls).toEqual([
			{
				file: "virsh",
				args: ["-c", "qemu:///system", "start", "--domain", "dev-01"],
			},
		]);
	});

	test("a hostile name is passed as one argv element", async () => {
		const { exec, calls } = fakeExec();
		const hostile = "a b'$(x)";
		await createVirsh(exec).run(["dominfo", "--domain", hostile]);
		expect(calls[0]?.args).toEqual([
			"-c",
			"qemu:///system",
			"dominfo",
			"--domain",
			hostile,
		]);
	});

	test("a non-zero exit throws the mapped error, raw returns it", async () => {
		const { exec } = fakeExec({
			code: 1,
			stderr: "error: failed to get domain 'x'\n",
		});
		const virsh = createVirsh(exec);
		await expect(virsh.run(["dominfo", "--domain", "x"])).rejects.toMatchObject(
			{
				code: "NOT_FOUND",
			},
		);
		expect(await virsh.raw(["dominfo", "--domain", "x"])).toMatchObject({
			code: 1,
		});
	});
});

describe("assertDomainName", () => {
	test.each([
		"-rf",
		"--domain",
		"../x",
		"a/b",
		"a\nb",
		"x".repeat(201),
		"",
		".",
		"..",
	])("a name like %j is INVALID before anything runs", (name) => {
		expect(() => assertDomainName(name)).toThrowError(/Invalid machine name/);
		try {
			assertDomainName(name);
		} catch (error) {
			expect(error).toMatchObject({ code: "INVALID" });
		}
	});

	test.each(["dev-01", "Foreign VM_1", "ünï", "a'b", "$(x)", "a;b"])(
		"%j is a legal name",
		(name) => {
			expect(() => assertDomainName(name)).not.toThrow();
		},
	);

	test("numbers and uuids are ambiguous for virsh", () => {
		expect(isAmbiguousDomainRef("12")).toBe(true);
		expect(isAmbiguousDomainRef("6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61")).toBe(
			true,
		);
		expect(isAmbiguousDomainRef("dev-12")).toBe(false);
	});
});
