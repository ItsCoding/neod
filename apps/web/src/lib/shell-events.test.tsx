import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { requestShortcuts, useShellEvent } from "./shell-events";

function Listener({ cb }: { cb: () => void }) {
	useShellEvent("shortcuts", cb);
	return null;
}

describe("shell events", () => {
	it("reaches a listener", () => {
		const cb = vi.fn();
		render(<Listener cb={cb} />);
		requestShortcuts();
		expect(cb).toHaveBeenCalledOnce();
	});

	it("reaches every listener", () => {
		const a = vi.fn();
		const b = vi.fn();
		render(
			<>
				<Listener cb={a} />
				<Listener cb={b} />
			</>,
		);
		requestShortcuts();
		expect(a).toHaveBeenCalledOnce();
		expect(b).toHaveBeenCalledOnce();
	});

	it("stops after unmount", () => {
		const cb = vi.fn();
		const view = render(<Listener cb={cb} />);
		view.unmount();
		requestShortcuts();
		expect(cb).not.toHaveBeenCalled();
	});

	it("calls the latest callback of a re-rendered listener, once", () => {
		const first = vi.fn();
		const second = vi.fn();
		const view = render(<Listener cb={first} />);
		view.rerender(<Listener cb={second} />);
		requestShortcuts();
		expect(first).not.toHaveBeenCalled();
		expect(second).toHaveBeenCalledOnce();
	});

	it("nobody listening is fine", () => {
		expect(() => requestShortcuts()).not.toThrow();
	});
});
