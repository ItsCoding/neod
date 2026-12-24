import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/fields";
import { AddressBadges } from "@/features/app-access/AddressBadges";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { errorText } from "@/lib/errors";
import { useFeatures } from "@/lib/features";
import { useOpenService } from "@/lib/open-service";
import { trpcClient } from "@/lib/trpc";
import { servicesKey, useServiceByRoute } from "./queries";

const messageOf = (error: unknown) =>
	errorText(error, "The change did not apply. Try again.");

/**
 * Who may open one address. With sign-in for apps (`app-login`): badges that say so and open its settings. Without it: the
 * switch below.
 */
export function DesktopAccess(props: {
	/** The one route (one name) this changes; the other names of the owner are not touched. */
	routeId: string;
	/** What the name is called on this page: "internal address", "web address". */
	scope: string;
}) {
	const features = useFeatures();
	if (!features) return null;
	return features.includes("app-login") ? (
		<AddressBadges routeId={props.routeId} />
	) : (
		<DesktopSwitch {...props} />
	);
}

/**
 * "Only through the neo desktop" (spec 5.1, 5.4): the gateway also needs a signed-in neo desktop session for every
 * request to this name, WebSockets included. Switching it off (`neo` to `none`) exposes an app that may have no login of
 * its own, so the server wants a signed-in session: the confirm dialog opens and the change runs once more.
 * A switch to `neo` that Caddy did not take stays stored, says so, and "Apply again" retries it (R2 N1).
 */
function DesktopSwitch({ routeId, scope }: { routeId: string; scope: string }) {
	const service = useServiceByRoute(routeId);
	const queryClient = useQueryClient();
	const retry = useRetryAfterConfirm();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [unapplied, setUnapplied] = useState(false);
	if (!service) return null;

	async function change(auth: "none" | "neo") {
		if (!service) return;
		setBusy(true);
		setError(null);
		setUnapplied(false);
		try {
			await retry(() =>
				trpcClient.desktop.services.setAuth.mutate({
					routeId,
					auth,
					// Another address of this app may ask for sign-in with neod. The server then asks for the password (the
					// dialog of `retry`) and opens this one; without such an address `widen` changes nothing.
					...(auth === "none" ? { widen: true } : {}),
				}),
			);
		} catch (cause) {
			if (cause instanceof ConfirmCancelledError) {
				setError(
					"Confirm your password to make this app open to everyone who can reach it. It stays desktop-only until you do.",
				);
			} else {
				setError(messageOf(cause));
				// Stored but not live: the app is still open, and the switch shows what is stored.
				if (auth === "neo") {
					const fresh = await queryClient
						.fetchQuery({
							queryKey: servicesKey,
							queryFn: () => trpcClient.desktop.services.list.query(),
							staleTime: 0,
						})
						.catch(() => undefined);
					setUnapplied(
						fresh?.find((s) => s.routeId === routeId)?.auth === "neo",
					);
				}
			}
		} finally {
			setBusy(false);
			await queryClient.invalidateQueries({ queryKey: servicesKey });
		}
	}

	// `login` is protected too, by sign-in with neod; this switch neither opens nor changes it
	const login = service.auth === "login";
	const on = service.auth !== "none";
	return (
		<div className="svc-access">
			<Switch
				label={login ? "Sign in with neod" : "Only through the neod desktop"}
				desc={
					login
						? `This ${scope} asks for sign-in with neod, so it is not open to everyone. That cannot be changed here.`
						: `The gateway lets a request to this ${scope} through only for a signed-in neod desktop, WebSockets included. It covers the ${scope} only: a Cloudflare public hostname or a direct port of the same app stays open as before.`
				}
				checked={on}
				disabled={busy || login}
				onChange={(e) => void change(e.target.checked ? "neo" : "none")}
			/>
			{error ? (
				<Banner
					kind={unapplied ? "warn" : "error"}
					title={unapplied ? "Not applied yet" : "Not changed"}
					action={
						unapplied ? (
							<Button
								size="sm"
								disabled={busy}
								onClick={() => void change("neo")}
							>
								Apply again
							</Button>
						) : undefined
					}
				>
					{error}
				</Banner>
			) : null}
		</div>
	);
}

/** "Open in desktop" for a route with a known service (hidden where the desktop is not available). */
export function OpenInDesktop({
	routeId,
	size = "sm",
}: {
	/** The route (one name) to open in its own window. */
	routeId: string;
	size?: "sm" | "lg";
}) {
	const service = useServiceByRoute(routeId);
	const open = useOpenService();
	if (!service || !open) return null;
	return (
		<Button size={size} icon="monitor" onClick={() => open(routeId)}>
			Open in desktop
		</Button>
	);
}
