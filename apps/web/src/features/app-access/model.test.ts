import {
	openings,
	PHONE_PATHS,
	type RouteAuth,
	type SignInAddress,
	type VisitorProbe,
} from "@neo/shared";
import { describe, expect, it } from "vitest";
import { address, policy, visitorCheck } from "./fixtures";
import {
	badgesOf,
	checkReport,
	type Draft,
	draftOf,
	openingLines,
	pathError,
	pathsOf,
	policyOf,
	signInChange,
} from "./model";

const NAMES = { app: "spotify", guests: new Map<string, string>() };
const change = (a: SignInAddress, patch: Partial<Draft>) =>
	signInChange(a, { ...draftOf(a), ...patch });
const lines = (a: SignInAddress, patch: Partial<Draft>) =>
	openingLines(a, { ...draftOf(a), ...patch }, NAMES);

describe("signInChange", () => {
	it("a draft that changes nothing gives no change", () => {
		const stored: SignInAddress[] = [
			address(),
			address({ auth: "none", runs: "none", policy: null }),
			address({ auth: "neo", runs: "neo", policy: null }),
			address({
				policy: policy({
					require: "passkey",
					openPaths: [...PHONE_PATHS.nextcloud].reverse(),
				}),
			}),
			address({
				ports: { seen: false, direct: [] },
				portsConfirmed: true,
				identity: "told",
				policy: policy({ tellApp: true }),
			}),
		];
		for (const a of stored) expect(signInChange(a, draftOf(a))).toBeNull();
	});

	it("an address that is not live is sent again as it is stored", () => {
		const a = address({ live: false, runs: "none" });
		expect(signInChange(a, draftOf(a))).toEqual({
			id: a.id,
			auth: "login",
			policy: policy(),
		});
	});

	it("narrowing sends no widen", () => {
		const open = address({ auth: "none", runs: "none", policy: null });
		expect(change(open, { auth: "login" })).toEqual({
			id: open.id,
			auth: "login",
			policy: policy(),
		});
		expect(change(open, { auth: "neo" })).toEqual({
			id: open.id,
			auth: "neo",
		});
		const passkey = address();
		expect(change(passkey, { passkeyOnly: true })).not.toHaveProperty("widen");
		const home = address({ policy: policy({ skipLan: true }) });
		expect(change(home, { skipLan: false })).not.toHaveProperty("widen");
	});

	it("always says what the sign-in asks, so a stored rule that is not on the screen never comes back", () => {
		const a = address({ auth: "neo", runs: "neo", policy: null });
		expect(change(a, { auth: "login" })?.policy).toEqual(policy());
	});

	it("telling and skipping the home network are never both sent", () => {
		const a = address({ policy: policy({ skipLan: true }) });
		const sent = change(a, { tell: true });
		expect(sent?.policy).toMatchObject({ tellApp: true, skipLan: false });
	});

	it("sends the owner's word about unseen ports only from the tick", () => {
		const a = address({
			owner: { kind: "machine", uuid: "0".repeat(32) },
			ports: { seen: false, direct: [] },
		});
		expect(change(a, { tell: true })).not.toHaveProperty("confirmUnknown");
		expect(change(a, { tell: true, vmOk: true })).toMatchObject({
			confirmUnknown: true,
		});
		// neod sees the ports: the tick has nothing to say
		expect(change(address(), { tell: true, vmOk: true })).not.toHaveProperty(
			"confirmUnknown",
		);
		// held back for want of that word: the tick alone is a change
		const held = address({
			...a,
			policy: policy({ tellApp: true }),
			identity: "held-unconfirmed",
		});
		expect(change(held, { vmOk: true })).toMatchObject({
			confirmUnknown: true,
		});
	});

	it("never sends widen itself, and has a line exactly where the server sees an opening", () => {
		const befores: SignInAddress[] = [
			address({ auth: "none", policy: null }),
			address({ auth: "neo", policy: null }),
			address({ policy: policy() }),
			address({
				policy: policy({
					require: "passkey",
					skipLan: true,
					openPaths: ["/api/*"],
				}),
			}),
		];
		const patches: Partial<Draft>[] = [];
		for (const auth of ["none", "neo", "login"] as RouteAuth[])
			for (const passkeyOnly of [false, true])
				for (const skipLan of [false, true])
					for (const phones of ["none", "immich", "nextcloud"] as const)
						patches.push({ auth, passkeyOnly, skipLan, phones });
		for (const before of befores)
			for (const patch of patches) {
				const draft = { ...draftOf(before), ...patch };
				const opened = openings(
					{ auth: before.auth, policy: before.policy },
					{
						auth: draft.auth,
						policy: draft.auth === "login" ? policyOf(draft) : null,
					},
				);
				// widen is the password step's, after the server has said what opens
				expect(signInChange(before, draft) ?? {}).not.toHaveProperty("widen");
				// every opening has a line, and nothing that opens nothing has one
				expect(openingLines(before, draft, NAMES).length > 0).toBe(
					opened.length > 0,
				);
			}
	});
});

describe("openingLines", () => {
	it("says what becomes open", () => {
		expect(lines(address(), { auth: "none" })).toEqual([
			"spotify becomes open to anyone who can reach spotify.lab.example.com: every device on your home network and on Tailscale. No sign-in at neod.",
		]);
	});

	it("says that an app told no name may treat a visitor as its owner", () => {
		const told = address({ policy: policy({ tellApp: true }) });
		expect(lines(told, { tell: false })).toEqual([
			"The app is no longer told who signed in, and may treat a visitor as its owner.",
		]);
		expect(lines(told, { auth: "none" })[1]).toBe(
			"The app is no longer told who is using it, and may treat a visitor as its owner.",
		);
	});

	it("says that the guests stop counting", () => {
		const a = address({
			guests: ["g1", "g2"],
			policy: policy({ tellApp: true }),
		});
		const out = openingLines(
			a,
			{ ...draftOf(a), auth: "none" },
			{
				app: "spotify",
				guests: new Map([
					["g1", "Robin"],
					["g2", "Kim"],
				]),
			},
		);
		expect(out[1]).toBe(
			"It is then not only for Robin and Kim: your choice of guests stops counting. The app is no longer told who is using it, and may treat a visitor as its owner.",
		);
	});

	it("names the desktop, the home network, the passkey and each new path", () => {
		expect(lines(address(), { auth: "neo" })).toEqual([
			"spotify opens only inside neod’s desktop instead. Guests can no longer open it, and neod’s sign-in page no longer guards it.",
		]);
		expect(lines(address(), { skipLan: true })).toEqual([
			"spotify opens without sign-in for every device on your home network. The guests you chose don’t matter there. Tailscale still asks.",
		]);
		expect(
			lines(address({ policy: policy({ require: "passkey" }) }), {
				passkeyOnly: false,
			}),
		).toEqual(["A sign-in with your password is enough for you again."]);
		expect(
			lines(address({ policy: policy({ openPaths: ["/api/*"] }) }), {
				phones: "custom",
				paths: "/api/*, /api/v2/share, /share/*",
			}),
		).toEqual([
			"Open without neod’s sign-in: spotify.lab.example.com/share/*. Only the app’s own login protects these.",
		]);
	});
});

describe("paths for phone apps", () => {
	it("a preset shows its paths and saves them", () => {
		for (const name of ["immich", "nextcloud"] as const) {
			const draft = { ...draftOf(address()), phones: name };
			expect(pathsOf(draft)).toEqual([...PHONE_PATHS[name]]);
			expect(policyOf(draft).openPaths).toEqual([...PHONE_PATHS[name]]);
		}
	});

	it("stored paths come back as their preset, else as own paths", () => {
		const of = (openPaths: string[]) =>
			draftOf(address({ policy: policy({ openPaths }) }));
		expect(of([]).phones).toBe("none");
		expect(of(["/api/*"]).phones).toBe("immich");
		expect(of([...PHONE_PATHS.nextcloud].reverse()).phones).toBe("nextcloud");
		expect(of(["/api/*", "/share/*"])).toMatchObject({
			phones: "custom",
			paths: "/api/*, /share/*",
		});
	});

	it("says what is wrong with a path before the server has to", () => {
		const own = (paths: string) =>
			pathError({ ...draftOf(address()), phones: "custom", paths });
		expect(own("/api/*, /share/*")).toBeNull();
		expect(own("")).toBeNull();
		expect(own("/*")).toBe("That would open the whole app");
		expect(own("api")).toBe("A path starts with / and may end in /*");
		expect(own(Array.from({ length: 11 }, (_, i) => `/a${i}`).join(","))).toBe(
			"Up to 10 paths.",
		);
	});
});

describe("badgesOf", () => {
	const texts = (a: SignInAddress) => badgesOf(a).map((b) => b.text);

	it("says what each state is", () => {
		expect(texts(address({ guests: [] }))).toEqual([
			"Sign in with neod",
			"Only you",
		]);
		expect(texts(address({ guests: ["g1", "g2"] }))).toEqual([
			"Sign in with neod",
			"2 guests",
		]);
		expect(texts(address({ guests: ["g1"] }))).toEqual([
			"Sign in with neod",
			"1 guest",
		]);
		expect(texts(address({ auth: "neo", policy: null }))).toEqual([
			"Only in the neod desktop",
		]);
		expect(texts(address({ auth: "none", policy: null }))).toEqual([
			"No sign-in at neod",
		]);
		expect(
			texts(
				address({
					live: false,
					identity: "told",
					policy: policy({ tellApp: true, openPaths: ["/api/*"] }),
				}),
			),
		).toEqual([
			"Sign in with neod",
			"Only you",
			"App learns who",
			"Paths for phone apps",
			"Not live yet",
		]);
		expect(texts(address({ policy: policy({ skipLan: true }) }))).toContain(
			"Open at home",
		);
	});

	it("never says an app learns who while it is held back", () => {
		const held = texts(
			address({
				identity: "held-direct-port",
				policy: policy({ tellApp: true }),
			}),
		);
		expect(held).not.toContain("App learns who");
		expect(held).toContain("Refused at sign-in");
	});
});

describe("what a change ends, with a public address behind Cloudflare Access", () => {
	const names = { app: "spotify", guests: new Map([["g1", "Robin"]]) };
	const lines = (auth: "none" | "neo", behindAccess?: true) => {
		const a = address({
			guests: ["g1"],
			policy: policy({ tellApp: true }),
			...(behindAccess && { behindAccess }),
		});
		return openingLines(a, { ...draftOf(a), auth }, names).join(" ");
	};

	it("claims the end only at home and over Tailscale", () => {
		expect(lines("none", true)).toContain(
			"At home and over Tailscale the app is no longer told who is using it, and may treat a visitor as its owner.",
		);
		expect(lines("neo", true)).toContain(
			"At home and over Tailscale, spotify opens only inside neod’s desktop instead: guests can no longer open it there, and neod’s sign-in page no longer guards it. At a public address Cloudflare decides who gets in.",
		);
		expect(lines("none")).toContain(
			" The app is no longer told who is using it, and may treat a visitor as its owner.",
		);
		expect(lines("neo")).toContain(
			"spotify opens only inside neod’s desktop instead. Guests can no longer open it, and neod’s sign-in page no longer guards it.",
		);
	});
});

describe("a public name beside, that lets anyone in", () => {
	const FILMS = "films.example.test";
	const signIn = { from: "lan", path: "/", status: 401, outcome: "sign-in" };

	it("is on the badges of an address that otherwise keeps people out", () => {
		const texts = (a: SignInAddress) => badgesOf(a).map((b) => b.text);
		for (const a of [
			address({ publicName: FILMS }),
			address({ auth: "neo", runs: "neo", policy: null, publicName: FILMS }),
		])
			expect(texts(a)).toContain("Public for anyone");
		expect(
			texts(
				address({
					auth: "none",
					runs: "none",
					policy: null,
					publicName: FILMS,
				}),
			),
		).not.toContain("Public for anyone");
		expect(texts(address())).not.toContain("Public for anyone");
	});

	it("is never checked as good: the public name is named", () => {
		for (const a of [
			address({ publicName: FILMS }),
			address({ auth: "neo", runs: "neo", policy: null, publicName: FILMS }),
		]) {
			const report = checkReport(
				a,
				visitorCheck([signIn as VisitorProbe]),
				"spotify",
			);
			expect(report.title).toBe("Not protected");
			expect(report.kind).toBe("error");
			expect(report.message).toBe(
				`Anyone on the Internet can get spotify at its public address ${FILMS}, without a sign-in.`,
			);
			expect(report.rows).toContainEqual({
				kind: "bad",
				from: `Public address ${FILMS}`,
				got: "Open to anyone",
			});
		}
	});

	it("claims nothing flat where neod does not know that the name leads to this port", () => {
		for (const [owner, reached] of [
			[{ kind: "stack", stack: "spotify", service: "web" }, "service"],
			[{ kind: "machine", uuid: "u1", slot: "a1a1a1a1a1a1" }, "machine"],
		] as const) {
			const a = address({
				owner: owner as SignInAddress["owner"],
				publicName: FILMS,
				publicNameBeside: true,
			});
			const texts = badgesOf(a).map((b) => b.text);
			expect(texts).toContain("Public address beside");
			expect(texts).not.toContain("Public for anyone");
			const report = checkReport(
				a,
				visitorCheck([signIn as VisitorProbe]),
				"spotify",
			);
			expect(report.kind).toBe("warn");
			expect(report.title).toBe("Open in places");
			expect(report.message).toBe(
				`Anyone on the Internet can open ${FILMS}, which reaches the same ${reached} without this sign-in. neod did not ask there.`,
			);
			expect(report.rows).toContainEqual({
				kind: "warn",
				from: `Public address ${FILMS}`,
				got: `Open to anyone, same ${reached}`,
			});
		}
	});
});

describe("checkReport", () => {
	const probe = (
		from: "lan" | "tailscale",
		outcome: "sign-in" | "app" | "refused" | "down",
		path = "/",
	) => ({ from, path, status: 200, outcome });
	const report = (a: SignInAddress, ...probes: ReturnType<typeof probe>[]) =>
		checkReport(a, visitorCheck(probes), "spotify");

	it("is good only when every probe got the sign-in page", () => {
		const good = report(
			address(),
			probe("lan", "sign-in"),
			probe("tailscale", "sign-in"),
		);
		expect(good.title).toBe("Good");
		expect(good.kind).toBe("success");
		expect(good.rows.map((r) => [r.from, r.got, r.kind])).toEqual([
			["Asked from this server’s home address", "neod’s sign-in page", "ok"],
			[
				"Asked from this server’s Tailscale address",
				"neod’s sign-in page",
				"ok",
			],
		]);
		expect(
			report(address(), probe("lan", "sign-in"), probe("tailscale", "down"))
				.kind,
		).toBe("warn");
	});

	it("is bad when the app answered someone it should not", () => {
		const bad = report(address(), probe("lan", "app"));
		expect(bad.title).toBe("Not protected");
		expect(bad.message).toBe("A visitor who is not signed in gets spotify.");
		expect(bad.rows[0]?.kind).toBe("bad");
	});

	it("counts the direct port neod knows of", () => {
		const out = report(
			address({ ports: { seen: true, direct: [2342] } }),
			probe("lan", "sign-in"),
		);
		expect(out.kind).toBe("error");
		expect(out.message).toBe(
			"A visitor who is not signed in can get spotify through its direct port. Remove that port.",
		);
		expect(out.rows.at(-1)).toMatchObject({
			from: "Direct port 2342",
			kind: "bad",
		});
	});

	it("shows what is let through on purpose", () => {
		const a = address({
			policy: policy({ skipLan: true, openPaths: ["/api/*"] }),
		});
		const out = report(
			a,
			probe("lan", "app"),
			probe("lan", "app", "/api/"),
			probe("tailscale", "sign-in"),
			probe("tailscale", "app", "/api/"),
		);
		expect(out.title).toBe("Open in places");
		expect(out.rows.map((r) => r.got)).toEqual([
			"spotify opens without sign-in (as you chose)",
			"spotify answers itself (open for phone apps)",
			"neod’s sign-in page",
			"spotify answers itself (open for phone apps)",
		]);
		expect(out.rows[1]?.from).toBe(
			"Asked from this server’s home address: /api/",
		);
	});

	it("says it plainly when the gateway runs another choice", () => {
		const out = report(
			address({ live: false, runs: "none" }),
			probe("lan", "app"),
		);
		expect(out.message).toBe(
			"A visitor who is not signed in gets spotify. The gateway does not use your saved choice yet.",
		);
	});

	it("an open address answers as saved, a desktop one refuses", () => {
		const open = report(
			address({ auth: "none", policy: null }),
			probe("lan", "app"),
		);
		expect(open.title).toBe("Open in places");
		expect(open.message).toBe(
			"Anyone who can reach this address gets spotify. That is what is saved.",
		);
		const desktop = report(
			address({ auth: "neo", policy: null }),
			probe("lan", "refused"),
		);
		expect(desktop.title).toBe("Good");
		expect(desktop.rows[0]?.got).toBe(
			"Refused: opens only inside neod’s desktop",
		);
	});

	it("claims nothing without an answer", () => {
		const none = report(
			address(),
			probe("lan", "down"),
			probe("tailscale", "down"),
		);
		expect(none.title).toBe("No answer");
		expect(none.kind).toBe("warn");
		const empty = checkReport(
			address(),
			visitorCheck([], { message: "The gateway is not set up." }),
			"spotify",
		);
		expect(empty).toMatchObject({
			title: "No answer",
			message: "The gateway is not set up.",
		});
	});
});
