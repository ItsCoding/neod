import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import * as layout from "@/features/native/layout";
import { mockViewport } from "@/test/media";
import * as hooks from "./hooks";

describe("usePhoneDevice (which shell a device gets, native UI spec 4.3)", () => {
	it("is true on a phone-sized viewport and false on a wide one", () => {
		mockViewport(false);
		expect(renderHook(() => hooks.usePhoneDevice()).result.current).toBe(true);
		mockViewport(true);
		expect(renderHook(() => hooks.usePhoneDevice()).result.current).toBe(false);
	});

	it("is one definition: the native layout module re-exports it", () => {
		expect(layout.usePhoneDevice).toBe(hooks.usePhoneDevice);
		expect(layout.PHONE_QUERY).toBe(hooks.PHONE_QUERY);
	});

	// A components/ui primitive must not depend on a feature folder (the layers point one way).
	it("the Dialog primitive gets it from lib, not from a feature folder", () => {
		const source = readFileSync(
			resolve(import.meta.dirname, "../components/ui/dialog.tsx"),
			"utf8",
		);
		expect(source).not.toMatch(/from "@\/features\//);
	});
});
