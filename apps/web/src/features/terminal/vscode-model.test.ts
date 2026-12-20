import { describe, expect, it } from "vitest";
import { instance, status } from "./vscode-fixtures";
import {
	computerHint,
	defaultSshHost,
	FEATURE_OFF_REASON,
	isLoopbackName,
	NOT_CONNECTED_REASON,
	progressText,
	type VsCodeMenuInput,
	vscodeMenuState,
	WATCHING_REASON,
} from "./vscode-model";

const input = (patch: Partial<VsCodeMenuInput> = {}): VsCodeMenuInput => ({
	featureOn: true,
	live: true,
	role: "controller",
	status: status(),
	statusFailed: false,
	...patch,
});

describe("vscodeMenuState", () => {
	it("is off, with the way to switch it on, while the feature is off", () => {
		const state = vscodeMenuState(input({ featureOn: false }));
		expect(state.button).toEqual({
			disabled: true,
			reason: FEATURE_OFF_REASON,
		});
		expect(state.inNeo.disabled).toBe(true);
		expect(state.computer.disabled).toBe(true);
		expect(state.stop.visible).toBe(false);
		expect(FEATURE_OFF_REASON).toContain("NEO_FEATURES");
	});

	it("offers both entries to the controller of a connected session", () => {
		const state = vscodeMenuState(input());
		expect(state.button.disabled).toBe(false);
		expect(state.inNeo).toMatchObject({
			disabled: false,
			running: false,
			busy: false,
		});
		expect(state.computer.disabled).toBe(false);
		expect(state.stop.visible).toBe(false);
	});

	it("says a view-only device only watches", () => {
		const state = vscodeMenuState(input({ role: "mirror" }));
		expect(state.button).toEqual({ disabled: true, reason: WATCHING_REASON });
		expect(state.inNeo.disabled).toBe(true);
	});

	it("says the session is not connected when the socket is not live", () => {
		expect(vscodeMenuState(input({ live: false })).button.reason).toBe(
			NOT_CONNECTED_REASON,
		);
		expect(vscodeMenuState(input({ role: null })).button.reason).toBe(
			NOT_CONNECTED_REASON,
		);
	});

	it("waits for the machine lookup, and says so when the lookup failed", () => {
		const waiting = vscodeMenuState(input({ status: undefined }));
		expect(waiting.button.disabled).toBe(false);
		expect(waiting.inNeo.disabled).toBe(true);
		expect(waiting.computer.disabled).toBe(true);
		const failed = vscodeMenuState(
			input({ status: undefined, statusFailed: true }),
		);
		expect(failed.button.disabled).toBe(true);
		expect(failed.button.reason).toContain("could not look up");
	});

	it("disables only the in-neo entry, with the server's reason, when the machine cannot run it", () => {
		const state = vscodeMenuState(
			input({
				status: status({
					inNeo: { ok: false, reason: "The VM is not running." },
				}),
			}),
		);
		expect(state.button.disabled).toBe(false);
		expect(state.inNeo).toMatchObject({
			disabled: true,
			reason: "The VM is not running.",
		});
		expect(state.computer.disabled).toBe(false);
	});

	it("disables the link of a machine without an address", () => {
		const state = vscodeMenuState(
			input({
				status: status({
					target: "vm-1",
					machineLabel: "dev",
					ssh: { host: null, port: 22 },
				}),
			}),
		);
		expect(state.computer).toEqual({
			disabled: true,
			reason: "dev has no address yet.",
		});
		expect(state.inNeo.disabled).toBe(false);
	});

	it.each([
		["running", true, false, true],
		["starting", false, true, true],
		["installing", false, true, true],
		["failed", false, false, true],
		["stopped", false, false, false],
	] as const)(
		"%s: running %s, busy %s, stop visible %s",
		(instanceState, running, busy, stop) => {
			const state = vscodeMenuState(
				input({
					status: status({ instance: instance({ state: instanceState }) }),
				}),
			);
			expect(state.inNeo.running).toBe(running);
			expect(state.inNeo.busy).toBe(busy);
			expect(state.stop.visible).toBe(stop);
			expect(state.stop.disabled).toBe(false);
		},
	);

	it("keeps Stop visible but disabled while stopping", () => {
		const state = vscodeMenuState(
			input({
				status: status({ instance: instance({ state: "stopping" }) }),
			}),
		);
		expect(state.stop).toEqual({ visible: false, disabled: true });
	});
});

describe("addresses", () => {
	it("recognises names that only point at the browser's own computer", () => {
		for (const name of [
			"",
			"localhost",
			"a.localhost",
			"127.0.0.1",
			"::1",
			"[::1]",
		])
			expect(isLoopbackName(name)).toBe(true);
		for (const name of ["neo.lab.example.test", "10.0.0.5", "fd00::1"])
			expect(isLoopbackName(name)).toBe(false);
	});

	it("uses a machine's own address, else the name the page was reached by", () => {
		expect(
			defaultSshHost({ ssh: { host: "10.0.0.7", port: 22 } }, "neo.test"),
		).toBe("10.0.0.7");
		expect(defaultSshHost({ ssh: { host: null, port: 22 } }, "neo.test")).toBe(
			"neo.test",
		);
		expect(defaultSshHost({ ssh: { host: null, port: 22 } }, "localhost")).toBe(
			"",
		);
	});

	it("names a non-default ssh port in the hint, and the machine when the address is empty", () => {
		expect(computerHint("neo.test", 22)).not.toContain("port");
		expect(computerHint("neo.test", 2222)).toContain("(port 2222)");
		expect(computerHint("", 22)).toContain("the machine");
		expect(computerHint("neo.test", 22)).toContain("Remote - SSH");
	});

	it("shows the step message of an instance, or a general one", () => {
		expect(
			progressText(instance({ message: "Downloading VS Code server" })),
		).toBe("Downloading VS Code server");
		expect(progressText(instance())).toBe("Starting VS Code server…");
	});
});
