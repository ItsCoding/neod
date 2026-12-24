import {
	type CatalogApp,
	type CatalogDetails,
	catalogFieldError,
	DnsLabel,
	GatewayLabel,
	NewStackName,
} from "@neo/shared";
import {
	type AddressDraft,
	type CatalogContext,
	confirmedEmptyOf,
	domainOf,
	emailList,
	folderPath,
	needsDesktopWord,
	type WizardState,
} from "./state";

// Why Continue cannot be pressed yet. The server checks everything again; this only saves a round trip.

export type Step = "settings" | "storage" | "address" | "review";
export const STEPS: readonly { id: Step; label: string }[] = [
	{ id: "settings", label: "Settings" },
	{ id: "storage", label: "Storage" },
	{ id: "address", label: "Addresses" },
	{ id: "review", label: "Review" },
];

export interface WizardContext {
	app: CatalogApp & Pick<CatalogDetails, "files">;
	context: CatalogContext;
	/** Names of the stacks that exist. */
	taken: readonly string[];
	/** Sign-in for apps is on and has its certificate: "Ask for neod sign-in first" then means neod’s sign-in page. */
	signInOffered?: boolean;
}

/**
 * With neod's sign-in on a home address, the server takes no address beside it that opens the app without signing in: said
 * here, so that the owner drops one of the two before anything is sent.
 */
function aroundSignIn(addresses: readonly AddressDraft[]): string | null {
	if (!addresses.some((a) => a.type === "home" && a.signIn)) return null;
	const what = addresses.some((a) => a.type === "port")
		? "a direct port"
		: addresses.some((a) => a.type === "home" && !a.signIn)
			? "a home address without it"
			: addresses.some(
						(a) =>
							(a.type === "public" || a.type === "custom") &&
							a.access === "anyone",
					)
				? "a public address anyone can open"
				: null;
	return what
		? `neod’s sign-in and ${what} cannot be installed together: the app would open without signing in. Remove that address, or switch “Ask for neod sign-in first” off.`
		: null;
}

/** What Continue and Install wait for when a desktop with no login of its own is open to anyone: the box below the addresses. */
export const DESKTOP_WORD =
	"This desktop has no login of its own. Anyone who can open this address controls it.";
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DOMAIN = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const port = (value: number | null, from = 1) =>
	value !== null && Number.isInteger(value) && value >= from && value <= 65535;

export function nameError(
	name: string,
	taken: readonly string[],
): string | null {
	if (!NewStackName.safeParse(name).success)
		return "A name is 2 to 40 letters, digits and inner dashes, and not one neod uses";
	return taken.includes(name) ? `A stack named ${name} already exists` : null;
}

/** A folder below its location: no `..`, no leading or doubled slash, no `$`. */
export function relError(rel: string): string | null {
	if (rel === "") return "Name a folder inside this location";
	if (rel.startsWith("/"))
		return "The folder is inside the location: no slash first";
	if (
		rel.split("/").some((part) => part === "" || part === "." || part === "..")
	)
		return "That is not a folder name";
	return rel.includes("$") ? "A folder name cannot contain $" : null;
}

/** The domain of the account a full name lies directly under. */
export function zoneOfDomain(
	domain: string,
	zones: readonly string[],
): string | null {
	const zone = [...zones]
		.sort((a, b) => b.length - a.length)
		.find((z) => domain.endsWith(`.${z}`));
	return zone && !domain.slice(0, -(zone.length + 1)).includes(".")
		? zone
		: null;
}

export function addressError(
	address: AddressDraft,
	ctx: WizardContext,
): string | null {
	if (!port(address.port)) return "Give the port of the container";
	if (address.type === "home")
		return GatewayLabel.safeParse(address.label).success
			? null
			: "A name is lower case letters, digits and hyphens, and not one neod uses";
	if (address.type === "port")
		return port(address.hostPort, 1024)
			? null
			: "The port on the server is between 1024 and 65535";
	if (address.type === "public" && !DnsLabel.safeParse(address.label).success)
		return "A name is lower case letters, digits and hyphens";
	const domain = domainOf(address);
	if (!DOMAIN.test(domain) || !zoneOfDomain(domain, ctx.context.zones))
		return "Use a name directly under a domain of your Cloudflare account";
	if (address.access === "email") {
		const emails = emailList(address.emails);
		if (emails.length === 0 || !emails.every((e) => EMAIL.test(e)))
			return "List the email addresses that may sign in";
	}
	return null;
}

export function stepError(
	step: Step,
	state: WizardState,
	ctx: WizardContext,
): string | null {
	if (step === "settings") {
		const bad = nameError(state.name, ctx.taken);
		if (bad) return bad;
		const confirmedEmpty = confirmedEmptyOf(state, ctx.app);
		for (const field of ctx.app.fields) {
			if (field.type === "generated") continue;
			const error = catalogFieldError(
				field,
				state.values[field.key] ?? "",
				confirmedEmpty,
			);
			if (error) return error;
		}
		return null;
	}
	if (step === "storage") {
		const { locations } = ctx.context;
		for (const folder of ctx.app.folders) {
			const path = folderPath(state, locations, folder);
			if (path === null) continue;
			const location = locations.find((l) => path.startsWith(`${l.path}/`));
			const error = location
				? relError(path.slice(location.path.length + 1))
				: `${folder.label}: choose a folder`;
			if (error) return error;
		}
		return null;
	}
	if (step === "address") {
		const names = new Set<string>();
		let ports = 0;
		for (const address of state.addresses) {
			const error = addressError(address, ctx);
			if (error) return error;
			if (address.type === "port") {
				if (++ports > 1) return "An app has at most one direct port";
				continue;
			}
			const name =
				address.type === "home" ? `home:${address.label}` : domainOf(address);
			if (names.has(name)) return "Two addresses have the same name";
			names.add(name);
		}
		const around = ctx.signInOffered ? aroundSignIn(state.addresses) : null;
		if (around) return around;
		if (needsDesktopWord(state, ctx.app) && !state.desktopAcknowledged)
			return DESKTOP_WORD;
		return null;
	}
	return null;
}
