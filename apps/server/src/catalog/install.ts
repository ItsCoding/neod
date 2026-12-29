// Installing an app of the App Store. Everything is checked before anything is made; then the stack, its addresses, its
// backup switch and its first deploy, made by the same services as by hand. A failure before the deploy job exists takes
// it all away again.

import { randomBytes, randomUUID } from "node:crypto";
import { renderApp } from "@neo/catalog";
import type { DockerDriver } from "@neo/host";
import {
	type AddressInput,
	type CatalogApp,
	catalogVersion,
	DEFAULT_LOGIN_POLICY,
	exposesDesktop,
	type InstallInput,
	type InstallResult,
	NeoError,
	openings,
	type Reach,
} from "@neo/shared";
import type { CloudflareService } from "../cloudflare/service.js";
import type { JobService } from "../jobs/service.js";
import type { Publishing } from "../publishing/service.js";
import type { HomeBinds } from "../stacks/home-binds.js";
import { acknowledgeable } from "../stacks/risk.js";
import type { StackService } from "../stacks/service.js";
import type { HomeTargets } from "../storage/home-targets.js";
import { assertHomeFolders } from "./home-folders.js";
import type { Location } from "./locations.js";
import {
	finished,
	type MadeFolder,
	makeNewFolders,
	removeNewFolders,
} from "./new-folders.js";
import { assertFolders, type CatalogService, ownAddress } from "./service.js";

export interface InstallDeps {
	catalog: CatalogService;
	stacks: StackService;
	jobs: JobService;
	/** Runs the one container that gives a new folder to the app's user. */
	docker: Pick<DockerDriver, "runOnce">;
	publishing: Publishing | undefined;
	/** Whether a new home address can ask for neod's sign-in: the feature is on and the gateway has its certificate. */
	loginOffered(): Promise<boolean>;
	cloudflare:
		| Pick<
				CloudflareService,
				"addHostname" | "assertNameFree" | "removeHostname"
		  >
		| undefined;
	/** `lab.example.org`; null without the gateway. */
	homeSuffix: string | null;
	/** The domains public names can live under. */
	zones: string[];
	serverAddress: string;
	locations: Location[];
	/** Looks at a folder of the owner's home folder (a dot folder, a link on the way, another user's home are refused). */
	homeBinds?: Pick<HomeBinds, "verdict"> | undefined;
	/** Makes a folder below the login user's home folder, as that user. */
	home?: Pick<HomeTargets, "prepare"> | undefined;
	clock: () => number;
	/** The backup switch of the new stack: `folders` are the host folders the owner chose for it. */
	setBackup(
		stack: { id: string; name: string },
		on: boolean,
		folders: string[],
	): Promise<void>;
	/** A failed install took its stack away again: the backup switch it set goes with it. */
	clearBackup?(stackId: string): void;
	audit(action: string, target: string): void;
	onError(error: unknown): void;
}

type PublicAddress = Extract<AddressInput, { type: "public" }>;

/** `photos.example.org` as one label below a domain of the account; the longest domain that fits wins. */
function splitDomain(
	domain: string,
	zones: string[],
): { label: string; zone: string } {
	const zone = zones
		.filter((z) => domain.endsWith(`.${z}`))
		.sort((a, b) => b.length - a.length)[0];
	if (!zone)
		throw new NeoError(
			"INVALID",
			"That domain is not in your Cloudflare account",
		);
	const label = domain.slice(0, -(zone.length + 1));
	if (label.includes("."))
		throw new NeoError("INVALID", `Public names live directly under ${zone}`);
	return { label, zone };
}

async function assertAddresses(
	app: CatalogApp,
	addresses: AddressInput[],
	d: InstallDeps,
	desktopAcknowledged: boolean,
): Promise<void> {
	// a desktop with no login of its own is opened to anyone who reaches the address only with the owner's word
	if (app.desktop && !desktopAcknowledged && exposesDesktop(addresses))
		throw new NeoError(
			"INVALID",
			`${app.name} has no login of its own. Anyone who can open an address without neod's sign-in controls the whole desktop: confirm it first`,
		);
	const taken = new Set<string>();
	const once = (name: string) => {
		if (taken.has(name))
			throw new NeoError("INVALID", `${name} is in the list twice`);
		taken.add(name);
	};
	for (const address of addresses) {
		if (!app.services.some((s) => s.name === address.service))
			throw new NeoError(
				"INVALID",
				`${app.name} has no service named ${address.service}`,
			);
		if (!d.publishing)
			throw new NeoError("UNAVAILABLE", "Docker is not enabled");
		if (address.type === "home") {
			if (!d.homeSuffix)
				throw new NeoError("INVALID", "Home addresses need neod's gateway");
			d.publishing.assertNewLabel(address.label);
			once(`${address.label}.${d.homeSuffix}`);
		} else if (address.type === "public") {
			const { label } = splitDomain(address.domain, d.zones);
			await d.cloudflare?.assertNameFree(label);
			once(address.domain);
		} else d.publishing.assertPortFree(address.hostPort);
	}
}

const asksSignIn = (a: AddressInput) => a.type === "home" && a.signIn;

const SIGN_IN: Reach = { auth: "login", policy: DEFAULT_LOGIN_POLICY };

/**
 * Nothing goes in beside neod's sign-in that lets more in than it does: whoever comes that way gets in without it, and by
 * a direct port can also tell the app who they are. Beside a name that stands, neod takes such a thing with the owner's
 * password only, which an install does not ask. Throws NeoError INVALID.
 */
function assertNothingBeside(
	addresses: readonly AddressInput[],
	d: InstallDeps,
): void {
	const beside = addresses.find(
		(a) =>
			openings(SIGN_IN, {
				auth: exposesDesktop([a]) ? "none" : "login",
				policy: null,
			}).length > 0,
	);
	if (!beside) return;
	const what =
		beside.type === "direct"
			? `The direct port ${beside.hostPort}`
			: beside.type === "home"
				? `The address ${beside.label}.${d.homeSuffix}`
				: `The public address ${beside.domain}`;
	// added later, the password is asked for another way to the same service, not for a public name
	const password =
		beside.type !== "public" &&
		addresses.some((a) => asksSignIn(a) && a.service === beside.service);
	throw new NeoError(
		"INVALID",
		`${what} stands beside the sign-in with neod and lets visitors in without it. Install without it. It can be added later in the stack's Publishing tab${password ? ", with your password" : ""}.`,
	);
}

/** The app's own URL and host: the primary address, or its web service on the stack's own network. */
function primaryOf(
	app: CatalogApp,
	address: AddressInput | undefined,
	d: InstallDeps,
): { primaryUrl: string; primaryHost: string } {
	if (!address) return ownAddress(app);
	if (address.type === "direct") {
		const primaryHost = `${d.serverAddress}:${address.hostPort}`;
		return { primaryUrl: `http://${primaryHost}`, primaryHost };
	}
	const primaryHost =
		address.type === "public"
			? address.domain
			: `${address.label}.${d.homeSuffix}`;
	return { primaryUrl: `https://${primaryHost}`, primaryHost };
}

const policyOf = (address: PublicAddress) =>
	address.access === "email"
		? { mode: "access" as const, emails: address.emails }
		: { mode: "public" as const };

export async function installApp(
	d: InstallDeps,
	input: InstallInput,
): Promise<InstallResult> {
	const app = d.catalog.installable(input.key);
	const upstreamCommit = d.catalog.commit(app.key);
	const { name } = input;
	if (d.stacks.store.byName(name))
		throw new NeoError("CONFLICT", `A stack named ${name} already exists`);
	// the store was refreshed between the look and the press: what was ticked is not what this version asks for
	if (input.version !== undefined && input.version !== catalogVersion(app))
		throw new NeoError(
			"CONFLICT",
			`${app.name} changed in the store since you looked at it. Look at it again, then install.`,
		);
	assertFolders(input.folders, d.locations);
	await assertHomeFolders(input.folders, d.locations, d.homeBinds);
	await assertAddresses(
		app,
		input.addresses,
		d,
		input.desktopAcknowledged === true,
	);
	// what "Ask for neod sign-in first" means on this server
	const signIn =
		input.addresses.some(asksSignIn) && (await d.loginOffered())
			? "login"
			: "neo";
	if (signIn === "login") assertNothingBeside(input.addresses, d);
	const address =
		input.primary === null ? undefined : input.addresses[input.primary];
	const rendered = renderApp(
		app,
		{
			values: input.values,
			confirmedEmpty: input.confirmedEmpty,
			folders: input.folders,
			address: primaryOf(app, address, d),
		},
		(bytes) => randomBytes(bytes),
	);
	// The check of the stack editor with the real values, before there is a stack: a refused path, or a risk nobody
	// confirmed, stops here.
	const check = await d.stacks.validate(
		{ name, text: rendered.compose },
		{ env: rendered.env },
	);
	const refused = check.issues.find((i) => i.severity === "error");
	if (refused) throw new NeoError("INVALID", refused.message);
	const missing = acknowledgeable(check.risks).filter(
		(risk) => !input.acknowledge.includes(risk),
	);
	if (missing.length > 0)
		throw new NeoError("INVALID", `Confirm first: ${missing.join(", ")}`);

	await d.stacks.create(
		{
			opId: input.opId,
			name,
			source: { kind: "inline" },
			compose: rendered.compose,
			tags: [],
			description: app.summary.slice(0, 500),
			env: rendered.env,
			internal: null,
			publicHostname: null,
			deploy: false,
			...(input.dataPlace ? { dataPlace: input.dataPlace } : {}),
		},
		app.extraFiles,
	);
	d.audit("stack.create", name);
	const hostnames: string[] = [];
	const folders: MadeFolder[] = [];
	try {
		const row = d.stacks.store.byName(name);
		if (!row) throw new NeoError("NOT_FOUND", `No stack named ${name}`);
		for (const a of input.addresses)
			await addAddress(d, name, a, signIn, hostnames);
		// before the deploy, which would have Docker make the missing ones for root
		const warnings = await makeNewFolders(
			d,
			app,
			input,
			rendered.folderOwners,
			folders,
		);
		await d.setBackup(
			{ id: row.id, name },
			app.extraFiles?.length ? true : input.backup,
			input.folders.flatMap((f) => (f.path === null ? [] : [f.path])),
		);
		d.catalog.addOrigin({
			stackId: row.id,
			key: app.key,
			sourceHash: app.sourceHash,
			converterVersion: app.converterVersion,
			upstreamCommit,
			compose: rendered.compose,
			installedAt: d.clock(),
		});
		const { jobId, rev } = await d.stacks.deploy({
			name,
			opId: randomUUID(),
			acknowledge: input.acknowledge,
			// what the check above found is what the owner's version of the app asks for
			shown: input.version === undefined ? [] : (check.riskKeys ?? []),
		});
		d.audit(
			"stack.deploy",
			`${name} r${rev}${input.acknowledge.length > 0 ? ` acknowledged ${input.acknowledge.join(",")}` : ""}`,
		);
		d.audit("catalog.install", `${name} ${app.key}`);
		// the owner's word that a desktop with no login may be opened to anyone who reaches the address: ids only
		if (app.desktop && exposesDesktop(input.addresses))
			d.audit("catalog.desktop-confirmed", `${name} ${app.key}`);
		return { name, jobId, warnings };
	} catch (error) {
		await removeAll(d, name, hostnames);
		// after the stack: nothing of it holds them any more. A next try makes and gives them again.
		await removeNewFolders(d, folders);
		throw error;
	}
}

async function addAddress(
	d: InstallDeps,
	name: string,
	address: AddressInput,
	signIn: "login" | "neo",
	hostnames: string[],
): Promise<void> {
	const { publishing, cloudflare } = d;
	if (!publishing) throw new NeoError("UNAVAILABLE", "Docker is not enabled");
	const { service, port } = address;
	if (address.type === "home") {
		await publishing.addInternal({
			name,
			label: address.label,
			service,
			port,
			access: { kind: address.reach === "both" ? "any" : address.reach },
			auth: address.signIn ? signIn : "none",
		});
		d.audit("stack.publishing.internal", `${name} ${address.label}`);
	} else if (address.type === "public") {
		if (!cloudflare)
			throw new NeoError("UNAVAILABLE", "Cloudflare is not set up");
		const view = await cloudflare.addHostname(name, {
			...splitDomain(address.domain, d.zones),
			service,
			port,
			access: policyOf(address),
		});
		hostnames.push(view.id);
		d.audit("stack.publishing.hostname-add", view.hostname);
	} else {
		await publishing.setDirect({
			name,
			enabled: true,
			service,
			containerPort: port,
			hostPort: address.hostPort,
		});
		d.audit("stack.publishing.direct", `${name} ${address.hostPort}`);
	}
}

/** Takes away what a failed install made. Its own failures are reported, never thrown: the first error is the answer. */
async function removeAll(
	d: InstallDeps,
	name: string,
	hostnames: string[],
): Promise<void> {
	for (const id of hostnames)
		await d.cloudflare?.removeHostname(id).catch(d.onError);
	const stackId = d.stacks.store.byName(name)?.id;
	try {
		const { jobId } = await d.stacks.delete({
			name,
			confirm: name,
			removeVolumes: false,
			removeProjectDir: true,
			opId: randomUUID(),
		});
		// Waited for, so that the name is free again when the owner reads the error.
		if ((await finished(d.jobs, jobId)).state === "succeeded") {
			await d.stacks.finalizeDelete(name, jobId);
			if (stackId) d.clearBackup?.(stackId);
		}
		d.audit("stack.delete", name);
	} catch (error) {
		d.onError(error);
	}
}
