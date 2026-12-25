import {
	CF_ONLY_METHOD,
	CF_SHORT_LIST,
	type CfApplication,
	type CfApplications,
	type CfMethodStatus,
} from "@neo/shared";
import { useQuery } from "@tanstack/react-query";
import { Banner } from "@/components/ui/banner";
import { Checkbox } from "@/components/ui/fields";
import { trpcClient } from "@/lib/trpc";
import { HELD_WARNING } from "./model";
import { outsideKey } from "./queries";

// What the windows that remove something share: the applications at Cloudflare, and what becomes of neod's login method
// when the app or the sign-in page goes.

/** The applications as Cloudflare has them now: read again each time a window opens. */
export function useApplications(enabled = true) {
	return useQuery({
		queryKey: [...outsideKey, "cloudflare", "applications"],
		queryFn: () => trpcClient.signInProvider.cloudflareApplications.query(),
		enabled,
		retry: false,
		gcTime: 0,
		refetchOnWindowFocus: false,
	});
}

export const Names = ({ apps }: { apps: CfApplication[] }) =>
	apps.length ? (
		<ul className="so-names">
			{apps.map((app) => (
				<li key={app.id}>{app.name}</li>
			))}
		</ul>
	) : null;

export interface InTheWay {
	reason: string;
	apps: CfApplication[];
}

/** Why neod would not remove its login method now; null: nothing stands in the way, or it is not known yet. */
export function inTheWay({
	data,
	error,
}: {
	data?: CfApplications;
	error: unknown;
}): InTheWay | null {
	if (error || data?.complete === false)
		return { reason: CF_SHORT_LIST, apps: [] };
	return data?.only.length ? { reason: CF_ONLY_METHOD, apps: data.only } : null;
}

/** `stays`: it has to stand; else the owner chooses with the box. */
export type Fate = "remove" | "keep" | "stays";

/** For a window that takes the app or the page away. `method` is the one neod made, when there is one. */
export function useFate(method: CfMethodStatus | undefined) {
	// one that is gone there is only forgotten: nothing stands in the way
	const ask = !!method && method.state !== "gone";
	const apps = useApplications(ask);
	return {
		pending: ask && apps.isPending,
		stays: ask ? inTheWay(apps) : null,
	};
}

export function MethodFate({
	pending,
	stays,
	held,
	too,
	setToo,
}: ReturnType<typeof useFate> & {
	held: boolean;
	too: boolean;
	setToo: (on: boolean) => void;
}) {
	if (stays)
		return (
			<Banner kind="warn" title="The login method stays at Cloudflare">
				Nobody can sign in through it then. {stays.reason}
				<Names apps={stays.apps} />
			</Banner>
		);
	return (
		<>
			<Checkbox
				label="Remove the login method at Cloudflare too"
				desc={held ? HELD_WARNING : "neod asks for your password for this."}
				checked={too}
				onChange={(event) => setToo(event.currentTarget.checked)}
			/>
			{too && pending ? (
				<p className="so-p" role="status">
					Reading your applications from Cloudflare…
				</p>
			) : null}
		</>
	);
}
