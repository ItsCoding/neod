import type { LoginPolicy, SignInList, VisitorCheck } from "@neo/shared";
import { DEFAULT_LOGIN_POLICY } from "@neo/shared";
import type { Address } from "./model";

export const ROUTE = "aaaaaaaaaaaa";
export const KEYS_URL = "https://login.lab.example.com/.well-known/jwks.json";

/** A stack's address that asks for sign-in with neod, live and without a direct port. */
export function address(over: Partial<Address> = {}): Address {
	return {
		id: ROUTE,
		label: "spotify",
		host: "spotify.lab.example.com",
		owner: { kind: "stack", id: "spotify" },
		auth: "login",
		policy: DEFAULT_LOGIN_POLICY,
		ports: { seen: true, direct: [] },
		portsConfirmed: false,
		identity: "off",
		live: true,
		runs: "login",
		clientId: "app-spotify-4nf8k2qd",
		guests: [],
		...over,
	};
}

export const policy = (over: Partial<LoginPolicy> = {}): LoginPolicy => ({
	...DEFAULT_LOGIN_POLICY,
	...over,
});

export const list = (...addresses: Address[]): SignInList => ({
	keysUrl: KEYS_URL,
	addresses,
});

export function visitorCheck(
	probes: VisitorCheck["probes"],
	over: Partial<VisitorCheck> = {},
): VisitorCheck {
	const first = probes[0];
	return {
		at: 0,
		status: first?.status ?? null,
		to: null,
		outcome: first?.outcome ?? "down",
		message: "",
		probes,
		...over,
	};
}
