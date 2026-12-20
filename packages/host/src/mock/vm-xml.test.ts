import { describe, expect, test } from "vitest";
import { parseDomainXml } from "../libvirt/parse.js";
import { createMockVm } from "./vm.js";

describe("mock dumpXml and defineXml", () => {
	test("dumpXml gives a definition that parses back to the machine", async () => {
		const vm = createMockVm();
		const xml = await vm.dumpXml("win11-desktop");
		const parsed = parseDomainXml(xml);
		const detail = await vm.get("win11-desktop");
		expect(parsed.name).toBe("win11-desktop");
		expect(parsed.uuid).toBe(detail?.id);
		expect(parsed.tpm).toBe(true);
		expect(parsed.disks.map((d) => d.target)).toEqual(
			detail?.disks.map((d) => d.target),
		);
		expect(xml).not.toMatch(/passwd=/);
	});

	test("create refuses a name or a uuid that exists, and a missing machine has no XML", async () => {
		const vm = createMockVm();
		const xml = await vm.dumpXml("haos");
		await expect(vm.defineXml(xml, "create")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		await expect(vm.dumpXml("ghost")).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test("replace needs the same name and uuid, and keeps the state", async () => {
		const vm = createMockVm();
		const xml = await vm.dumpXml("dev-debian-01");
		const other = xml.replace(
			/<uuid>[^<]+<\/uuid>/,
			"<uuid>11111111-2222-4333-8444-555555555555</uuid>",
		);
		await expect(vm.defineXml(other, "replace")).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(await vm.defineXml(xml, "replace")).toMatchObject({
			name: "dev-debian-01",
		});
		expect((await vm.get("dev-debian-01"))?.state).toBe("running");
	});

	test("create makes a stopped machine from renamed XML", async () => {
		const vm = createMockVm();
		const xml = (await vm.dumpXml("haos"))
			.replace("<name>haos</name>", "<name>haos-copy</name>")
			.replace(
				/<uuid>[^<]+<\/uuid>/,
				"<uuid>11111111-2222-4333-8444-555555555555</uuid>",
			);
		await vm.defineXml(xml, "create");
		const made = await vm.get("haos-copy");
		expect(made?.id).toBe("11111111-2222-4333-8444-555555555555");
		expect(made?.state).toBe("stopped");
	});
});
