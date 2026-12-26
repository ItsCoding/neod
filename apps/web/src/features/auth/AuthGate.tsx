import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Navigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { RetryButton } from "@/components/ui/retry-button";
import { accessMineKey } from "@/features/access/keys";
import { neoCode } from "@/lib/errors";
import { isLoggedOut, meQueryKey, setCsrfToken } from "@/lib/session";
import { onSignedOut, setCover } from "@/lib/signed-out";
import { type FeatureId, reconnectLive, trpcClient } from "@/lib/trpc";
import { Splash } from "./AuthScreen";
import { Cover, LockScreen } from "./LockScreen";
import { forgetLogOut } from "./logout";
import { useCoverGuards } from "./useCoverGuards";

/** `auth.me`: the session of this page (null: nobody), and the CSRF token it comes with. */
async function fetchMe() {
	const session = await trpcClient.auth.me.query();
	setCsrfToken(session?.csrfToken ?? null);
	return session;
}

/** The next macrotask: a call made then is not in the batch of the calls made now. */
const nextTick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** `lib/persist.ts` keeps the identity of the signed-in session here (a fingerprint, never the token); it is dropped on sign-out. */
const IDENTITY_KEY = "neo-query-cache:identity";

function likelySignedIn(): boolean {
	try {
		return sessionStorage.getItem(IDENTITY_KEY) !== null;
	} catch {
		return false;
	}
}

/** How long a page restored from the back/forward cache waits before it asks for its session again when the server did not answer. */
const RESTORE_RETRY_MS = 3000;

/** The server says why a session is gone only when it is another network's; every other 401 is just "signed out". */
const WHY = /^Sign in again:/;

/**
 * Auth gate of the desktop: a visitor who is not signed in goes to /login, otherwise the built features are loaded and `children`
 * renders with them. The three reads the desktop starts with (`auth.me`, `features.list` and `access.mine`) do not wait for one
 * another: `auth.me` goes out alone (its small answer is what the cache restore waits for) and the other two one tick later, as a
 * second request, instead of one after the other. That is for a tab that was signed in (it left its identity in `sessionStorage`);
 * a first visit asks `auth.me` first, so a visitor without a session sends no call that must answer 401.
 *
 * Once the desktop has been shown and the session then ends (idle, expiry, another network, a revoked device) the page does NOT
 * leave: `children` stays mounted, with every open window, under the signed-out sign-in, and `locked` tells them so (the heartbeat
 * pauses). While the cover is up the desktop below is inert (no focus, no clicks, no keys, no polls: `useCoverGuards`). A sign-in
 * over the cover opens the live connections again with the new cookie and refetches every query. A page restored from the
 * back/forward cache is covered (opaque) until `auth.me` confirms its session. Server down or a 500 shows the "Could not reach
 * neo" banner.
 *
 * There is no lock that keeps the session: the neo menu's former "Lock" is gone, and "Log out" (the account menu) ends the
 * session on the server, which also revokes what the session opened in other tabs (the gateway apps' grants).
 */
export function AuthGate({
	children,
}: {
	children: (features: FeatureId[], state: { locked: boolean }) => ReactNode;
}) {
	const queryClient = useQueryClient();
	const [why, setWhy] = useState<string>();
	const me = useQuery({ queryKey: meQueryKey, queryFn: fetchMe });
	// A page that was signed in (it left its identity in sessionStorage, which a reload keeps) does not wait for `auth.me`: the
	// features and what this network allows are asked at once. They leave one tick after `auth.me`, so the client's batching sends
	// them as a second request instead of holding the small answer of `auth.me` (which the cache restore of the page waits for)
	// back until the slowest of the three is done. A first visit has most likely no session: a 401 for each call (and a line in
	// the console) is not worth the saved round trip, so it waits for `auth.me`.
	const [early] = useState(likelySignedIn);
	const start = early || Boolean(me.data);
	const features = useQuery({
		queryKey: ["features"],
		queryFn: async () => {
			if (early && !me.data) await nextTick();
			return trpcClient.features.list.query();
		},
		enabled: start,
	});
	// What this network allows is the next thing the shell needs: it is read now, so `AccessProvider` finds it in the cache.
	useEffect(() => {
		if (!start) return;
		void queryClient.prefetchQuery({
			queryKey: accessMineKey,
			queryFn: async () => {
				if (early) await nextTick();
				return trpcClient.access.mine.query();
			},
		});
	}, [queryClient, start, early]);
	// A call somewhere answered 401: `auth.me` says whether the session is really gone (it answers null then).
	useEffect(
		() =>
			onSignedOut((message) => {
				setWhy(WHY.test(message) ? message : undefined);
				void queryClient.invalidateQueries({ queryKey: meQueryKey });
			}),
		[queryClient],
	);
	// A page restored from the back/forward cache shows what it showed when it was left, maybe long ago, and heard nothing since:
	// the owner may have logged out in another tab meanwhile. It stays covered until `auth.me` says the session is still there
	// (no session: the signed-out cover follows). Asked outside the query cache, so a failed read (offline) does not swap the
	// desktop for the "Could not reach neo" page; it stays covered and asks again.
	const [restoring, setRestoring] = useState(false);
	useEffect(() => {
		let alive = true;
		let round = 0;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const check = (mine: number) => {
			fetchMe().then(
				(session) => {
					if (!alive || mine !== round) return;
					queryClient.setQueryData(meQueryKey, session);
					setRestoring(false);
				},
				() => {
					if (alive && mine === round)
						timer = setTimeout(() => check(mine), RESTORE_RETRY_MS);
				},
			);
		};
		const onShow = (event: PageTransitionEvent) => {
			if (!event.persisted) return;
			clearTimeout(timer);
			round += 1;
			setRestoring(true);
			check(round);
		};
		window.addEventListener("pageshow", onShow);
		return () => {
			alive = false;
			clearTimeout(timer);
			window.removeEventListener("pageshow", onShow);
		};
	}, [queryClient]);
	// The features the desktop was shown with: kept for the cover, so the windows are not unmounted.
	const shown = useRef<FeatureId[] | null>(null);
	if (features.data && me.data) shown.current = features.data;

	const signedOut =
		me.data === null || neoCode(features.error) === "UNAUTHENTICATED";
	const covered = Boolean(shown.current) && (signedOut || restoring);
	useEffect(() => {
		setCover(covered ? (signedOut ? "signed-out" : "checking") : null);
		return () => setCover(null);
	}, [covered, signedOut]);
	useCoverGuards(covered);
	// With a session again, an earlier log out no longer keeps the sign-in from asking for the passkey by itself.
	useEffect(() => {
		if (me.data) forgetLogOut();
	}, [me.data]);
	// A visitor without a session, or the owner who logged out here, goes to /login.
	const toLogin = signedOut && (!shown.current || isLoggedOut());

	if (toLogin) return <Navigate to="/login" />;
	if (!signedOut && (me.isLoadingError || features.isLoadingError)) {
		// Server down or a 500 before there is anything to show: say so instead of hanging. Try again refetches both reads.
		// A later read that fails leaves the desktop, and what is typed on it.
		return (
			<div className="app">
				<main className="view wrap">
					<Banner
						kind="error"
						title="Could not reach neod"
						action={
							<RetryButton
								onClick={() => {
									void queryClient.invalidateQueries({ queryKey: meQueryKey });
									void queryClient.invalidateQueries({
										queryKey: ["features"],
									});
								}}
							/>
						}
					>
						Check that the host is running, then try again.
					</Banner>
				</main>
			</div>
		);
	}
	if (!shown.current) return <Splash />;
	return (
		<>
			{/* `display: contents`: no box of its own, only the one place to make the whole desktop inert. */}
			<div style={{ display: "contents" }} inert={covered}>
				{children(shown.current, { locked: signedOut })}
			</div>
			{signedOut ? (
				<LockScreen
					notice={why}
					onSignedIn={(session) => {
						setCsrfToken(session.csrfToken);
						queryClient.setQueryData(meQueryKey, {
							csrfToken: session.csrfToken,
						});
						setWhy(undefined);
						// The live socket still carries the signed-out session: open it again with the new cookie, then everything the
						// 401s left stale is read again, whatever network the sign-in came from.
						void reconnectLive().finally(
							() => void queryClient.invalidateQueries(),
						);
					}}
				/>
			) : restoring ? (
				// Opaque: nothing of the restored desktop shows until the session is confirmed.
				<Cover label="Checking the session">
					<Splash />
				</Cover>
			) : null}
		</>
	);
}
