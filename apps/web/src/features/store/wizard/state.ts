import type {
	AddressInput,
	AddressReach,
	CatalogApp,
	CatalogFolder,
	FolderChoice,
	InstallInput,
	RiskCode,
	StackDataPlace,
} from "@neo/shared";
import { exposesDesktop, NewStackName } from "@neo/shared";
import type { trpcClient } from "@/lib/trpc";

// What the install wizard holds. Nothing of it is kept when the wizard is left.

export type CatalogContext = Awaited<
	ReturnType<typeof trpcClient.catalog.context.query>
>;
export type Location = CatalogContext["locations"][number];

export type AddressDraft = { service: string; port: number | null } & (
	| { type: "home"; label: string; reach: AddressReach; signIn: boolean }
	| {
			type: "public";
			label: string;
			zone: string;
			access: "email" | "anyone";
			emails: string;
	  }
	| {
			type: "custom";
			domain: string;
			access: "email" | "anyone";
			emails: string;
	  }
	| { type: "port"; hostPort: number | null }
);
export type AddressType = AddressDraft["type"];

export interface WizardState {
	name: string;
	/** What the owner typed, by variable. */
	values: Record<string, string>;
	/** The settings the owner ticked "Leave empty" for. */
	confirmedEmpty: string[];
	/** Only the folders the owner changed: `path: null` keeps the docker volume. */
	folders: FolderChoice[];
	/** The disk of what stays in volumes. */
	dataPlace: StackDataPlace;
	addresses: AddressDraft[];
	/** Which address is the app's own URL. */
	primary: number | null;
	backup: boolean;
	acknowledged: RiskCode[];
	/** The owner's word that a desktop with no login of its own may be opened by anyone who reaches an address. */
	desktopAcknowledged: boolean;
}

/** `appId` as a stack name, then `appId-2`, `appId-3`. */
export function suggestName(appId: string, taken: readonly string[]): string {
	const base =
		appId
			.toLowerCase()
			.replace(/[^a-z0-9-]+/g, "-")
			.replace(/^-+/, "")
			.slice(0, 36)
			.replace(/-+$/, "") || "app";
	for (let n = 1; ; n++) {
		const name = n === 1 ? base : `${base}-${n}`;
		if (!taken.includes(name) && NewStackName.safeParse(name).success)
			return name;
	}
}

export function initialState(
	app: CatalogApp,
	taken: readonly string[],
): WizardState {
	return {
		name: suggestName(app.appId, taken),
		values: Object.fromEntries(
			app.fields.flatMap((f) =>
				f.type !== "generated" && f.default !== null
					? [[f.key, f.default]]
					: [],
			),
		),
		confirmedEmpty: [],
		folders: [],
		dataPlace: "system",
		addresses: [],
		primary: null,
		backup: true,
		acknowledged: [],
		desktopAcknowledged: false,
	};
}

export const localOf = (locations: readonly Location[]) =>
	locations.find((l) => l.id === "local");

/** The location a path lies in (the deepest one), and the rest of the path below it. */
export function splitPath(
	path: string,
	locations: readonly Location[],
): { location: Location; rel: string } | null {
	const location = locations
		.filter((l) => path === l.path || path.startsWith(`${l.path}/`))
		.sort((a, b) => b.path.length - a.path.length)[0];
	return location
		? { location, rel: path.slice(location.path.length + 1) }
		: null;
}

export const joinPath = (location: Location, rel: string) =>
	`${location.path}/${rel}`;

/**
 * Where a mount's data goes: what the owner chose, else a folder of the local disk for the owner's own files and the
 * docker volume (null) for the app's.
 */
export function folderPath(
	state: WizardState,
	locations: readonly Location[],
	folder: CatalogFolder,
): string | null {
	const chosen = state.folders.find((f) => f.id === folder.id);
	if (chosen) return chosen.path;
	const local = localOf(locations);
	return folder.kind === "user" && local
		? joinPath(local, `${state.name}/${folder.volume}`)
		: null;
}

/** One choice per volume: every mount of it moves along. `undefined` goes back to the default. */
export function setFolder(
	state: WizardState,
	app: CatalogApp,
	volume: string,
	path: string | null | undefined,
): WizardState {
	const ids = app.folders.filter((f) => f.volume === volume).map((f) => f.id);
	const others = state.folders.filter((f) => !ids.includes(f.id));
	return {
		...state,
		folders:
			path === undefined
				? others
				: [...others, ...ids.map((id) => ({ id, path }))],
	};
}

export function addAddress(
	state: WizardState,
	address: AddressDraft,
): WizardState {
	return {
		...state,
		addresses: [...state.addresses, address],
		primary: state.primary ?? 0,
	};
}

export function removeAddress(state: WizardState, index: number): WizardState {
	const addresses = state.addresses.filter((_, i) => i !== index);
	const primary = state.primary;
	return {
		...state,
		addresses,
		primary:
			addresses.length === 0 || primary === null
				? null
				: // the removed one was the app's own: the first left is now
					primary === index
					? 0
					: primary > index
						? primary - 1
						: primary,
	};
}

/** A home name no other address of the list uses. */
export function newLabel(state: WizardState): string {
	const used = state.addresses.map((a) =>
		a.type === "home" || a.type === "public" ? a.label : "",
	);
	for (let n = 1; ; n++) {
		const label = n === 1 ? state.name : `${state.name}-${n}`;
		if (!used.includes(label)) return label;
	}
}

export const emailList = (text: string) =>
	text.split(/[\s,;]+/).filter(Boolean);

export function domainOf(
	address: Extract<AddressDraft, { type: "public" | "custom" }>,
): string {
	return address.type === "public"
		? `${address.label}.${address.zone}`
		: address.domain.trim().toLowerCase();
}

/** The name or port an address is reached at, as the wizard shows it. */
export function hostOf(
	address: AddressDraft,
	context: Pick<CatalogContext, "homeSuffix" | "serverAddress">,
): string {
	if (address.type === "home")
		return `${address.label}.${context.homeSuffix ?? ""}`;
	if (address.type === "port")
		return `${context.serverAddress || "server"}:${address.hostPort ?? "?"}`;
	return domainOf(address) || "your.domain";
}

function toAddress(address: AddressDraft): AddressInput {
	const target = { service: address.service, port: address.port ?? 0 };
	if (address.type === "home")
		return {
			type: "home",
			label: address.label,
			reach: address.reach,
			signIn: address.signIn,
			...target,
		};
	if (address.type === "port")
		return { type: "direct", hostPort: address.hostPort ?? 0, ...target };
	return {
		type: "public",
		domain: domainOf(address),
		access: address.access,
		emails: address.access === "email" ? emailList(address.emails) : [],
		...target,
	};
}

/** Whether a desktop app with no login of its own is opened to anyone by an address of the list: then Continue and Install wait for the owner's word. */
export const needsDesktopWord = (state: WizardState, app: CatalogApp) =>
	app.desktop === true && exposesDesktop(state.addresses.map(toAddress));

/** The fields the owner fills in; an empty one is left to the template. */
export const typedValues = (state: WizardState) =>
	Object.fromEntries(
		Object.entries(state.values).filter(([, value]) => value !== ""),
	);

/**
 * The settings the owner chose to leave empty, as the server wants them: only those that are asked about, and still empty
 * (a value typed after the box was ticked wins).
 */
export const confirmedEmptyOf = (
	state: WizardState,
	app: CatalogApp,
): string[] =>
	app.fields
		.filter(
			(f) =>
				f.emptyNeedsConfirm &&
				!f.required &&
				(state.values[f.key] ?? "") === "" &&
				state.confirmedEmpty.includes(f.key),
		)
		.map((f) => f.key);

/** What the preview and the install both send about the values: the typed ones, and the confirmed empty ones if any. */
export function valueChoices(
	state: WizardState,
	app: CatalogApp,
): { values: Record<string, string>; confirmedEmpty?: string[] } {
	const confirmedEmpty = confirmedEmptyOf(state, app);
	return {
		values: typedValues(state),
		...(confirmedEmpty.length > 0 ? { confirmedEmpty } : {}),
	};
}

export const folderChoices = (
	state: WizardState,
	app: CatalogApp,
	locations: readonly Location[],
): FolderChoice[] =>
	app.folders.map((folder) => ({
		id: folder.id,
		path: folderPath(state, locations, folder),
	}));

export function toInstallInput(
	state: WizardState,
	opId: string,
	ctx: { app: CatalogApp; locations: readonly Location[] },
): InstallInput {
	return {
		opId,
		key: ctx.app.key,
		name: state.name,
		...valueChoices(state, ctx.app),
		folders: folderChoices(state, ctx.app, ctx.locations),
		...(state.dataPlace === "system" ? {} : { dataPlace: state.dataPlace }),
		addresses: state.addresses.map(toAddress),
		primary: state.primary,
		acknowledge: state.acknowledged,
		backup: state.backup,
		...(ctx.app.desktop && state.desktopAcknowledged
			? { desktopAcknowledged: true }
			: {}),
	};
}
