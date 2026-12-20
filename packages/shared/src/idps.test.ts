import { describe, expect, test } from "vitest";
import {
	identityProviderLabel,
	PanelPublishInput,
	SetDefaultIdpsInput,
} from "./cloudflare.js";
import { AccessPolicy } from "./publishing.js";

describe("identity providers", () => {
	test("known types have friendly labels", () => {
		expect(identityProviderLabel("azureAD")).toBe("Microsoft Entra ID");
		expect(identityProviderLabel("oidc")).toBe("OpenID Connect");
		expect(identityProviderLabel("onetimepin")).toBe("One-time PIN");
	});
	test("an unknown type shows as it is when plain, otherwise as a neutral word", () => {
		expect(identityProviderLabel("brand-new")).toBe("brand-new");
		expect(identityProviderLabel("<img src=x>")).toBe("Other login");
		expect(identityProviderLabel("")).toBe("Other login");
	});
	test("the default list needs one to twenty ids", () => {
		expect(SetDefaultIdpsInput.safeParse({ idpIds: [] }).success).toBe(false);
		expect(SetDefaultIdpsInput.safeParse({ idpIds: ["a"] }).success).toBe(true);
		expect(
			SetDefaultIdpsInput.safeParse({
				idpIds: Array.from({ length: 21 }, (_, i) => `id${i}`),
			}).success,
		).toBe(false);
	});
	test("an access policy may carry its own idpIds; absent means the default; an empty list is refused", () => {
		const base = { mode: "access", emails: ["a@example.org"] };
		expect(AccessPolicy.parse(base)).toEqual(base);
		expect(AccessPolicy.parse({ ...base, idpIds: ["x"] })).toEqual({
			...base,
			idpIds: ["x"],
		});
		expect(AccessPolicy.safeParse({ ...base, idpIds: [] }).success).toBe(false);
	});
	test("panel publishing accepts an optional idpIds", () => {
		const base = {
			enabled: true,
			label: "dev-host",
			zone: "example.net",
			emails: ["a@b.co"],
		};
		expect(PanelPublishInput.safeParse(base).success).toBe(true);
		expect(
			PanelPublishInput.safeParse({ ...base, idpIds: ["x"] }).success,
		).toBe(true);
		expect(PanelPublishInput.safeParse({ ...base, idpIds: [] }).success).toBe(
			false,
		);
	});
});
