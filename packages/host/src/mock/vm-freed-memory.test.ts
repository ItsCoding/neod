import { describe, expect, test } from "vitest";
import { createMockVm } from "./vm.js";

describe("freed memory after a saved state", () => {
	test("the machine goes on with what it was saved with, and has the new setting after its next full start", async () => {
		const vm = createMockVm();
		const name = "dev-debian-01";
		await vm.returnFreedMemory(name);
		await vm.power(name, "forceOff");
		vm.setSavedState(name, true);
		const freed = async () => (await vm.get(name))?.freedMemory;
		expect(await freed()).toEqual({ now: false, next: true, resumes: true });
		await vm.power(name, "start");
		expect(await freed()).toEqual({ now: false, next: true });
		await vm.power(name, "forceOff");
		expect(await freed()).toEqual({ now: true, next: true });
		await vm.power(name, "start");
		expect(await freed()).toEqual({ now: true, next: true });
	});
});
