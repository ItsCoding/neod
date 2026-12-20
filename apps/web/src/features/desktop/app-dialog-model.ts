import { GatewayLabel, type UrlClass } from "@neo/shared";

/** The words and rules of the Add app dialog, apart from the dialog (spec 9.11, "Add app" flow). */

export type UrlNote = {
	tone: "ok" | "info" | "bad";
	text: string;
	/** A device on the home network: the dialog offers "Route through neo". */
	routable: boolean;
};

/** What the classifier made of the address, in plain words. `null`: nothing typed yet. */
export function describeUrl(
	cls: UrlClass | null,
	titleOfRoute: (routeId: string) => string | undefined = () => undefined,
): UrlNote | null {
	if (!cls) return null;
	switch (cls.kind) {
		case "service": {
			const title = titleOfRoute(cls.routeId) ?? cls.label;
			return {
				tone: "ok",
				text: `Adds a shortcut to ${title}. It opens in a window of the desktop.`,
				routable: false,
			};
		}
		case "external":
			return {
				tone: "info",
				text: "Opens in a new browser tab. neod never shows other websites inside the desktop.",
				routable: false,
			};
		case "lan":
			return {
				tone: "info",
				text: "A device on your home network. It can open in a tab, or neod can route it so it opens inside the desktop.",
				routable: true,
			};
		case "panel":
			return { tone: "bad", text: "That is neod itself.", routable: false };
		case "refused":
			return { tone: "bad", text: cls.message, routable: false };
	}
}

/** A first suggestion for the route's name from the app's name: lower case letters, digits and single hyphens. */
export function slugLabel(title: string): string {
	return title
		.toLowerCase()
		.normalize("NFKD")
		.replace(/\p{M}+/gu, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/g, "");
}

/** Why a route name cannot be used, or null when it can. `taken`: the names routes already have. */
export function labelProblem(
	label: string,
	taken: ReadonlySet<string>,
): string | null {
	if (label === "") return "Choose a name for the address";
	const parsed = GatewayLabel.safeParse(label);
	if (!parsed.success)
		return parsed.error.issues[0]?.message ?? "That name is not valid";
	if (taken.has(label)) return "That name is already in use";
	return null;
}

/** The words for a finished check (the dialog's step 3). */
export function describeCheck(result: {
	ip: string;
	port: number;
	scheme: "http" | "https";
	hostname: string;
	resolved: string[] | null;
	tcp: "ok" | "refused" | "timeout";
	certificate: "trusted" | "untrusted" | "unknown" | null;
}): { tone: "ok" | "warn"; text: string; suggestSelfSigned: boolean } {
	const where = `${result.ip}:${result.port}`;
	const from =
		result.resolved && result.hostname !== result.ip
			? `, from ${result.hostname}`
			: "";
	if (result.tcp !== "ok")
		return {
			tone: "warn",
			text: `Would route to ${where}${from}, but the device does not answer there${
				result.tcp === "timeout" ? " (no reply in time)" : ""
			}. You can still save it.`,
			suggestSelfSigned: false,
		};
	if (result.scheme === "https" && result.certificate === "untrusted")
		return {
			tone: "warn",
			text: `Routes to ${where}${from}. The device answers, but its certificate is not trusted (a self-signed certificate is common on home devices). If you installed its CA on this host just now, restart neo-caddy (sudo systemctl restart neo-caddy) and check again: Caddy reads the host's trusted roots only when it starts.`,
			suggestSelfSigned: true,
		};
	if (result.scheme === "https" && result.certificate === "trusted")
		return {
			tone: "ok",
			text: `Routes to ${where}${from}. The device answers and its certificate is trusted by this host. If you installed its CA just now, restart neo-caddy (sudo systemctl restart neo-caddy) before opening the app: Caddy reads the host's trusted roots only when it starts.`,
			suggestSelfSigned: false,
		};
	return {
		tone: "ok",
		text: `Routes to ${where}${from}. The device answers.`,
		suggestSelfSigned: false,
	};
}
