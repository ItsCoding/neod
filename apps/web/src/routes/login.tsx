import { useQueryClient } from "@tanstack/react-query";
import { createRoute, useNavigate } from "@tanstack/react-router";
import { type SignedIn, SignInFlow } from "@/features/auth/SignInFlow";
import { loginGuard } from "@/lib/first-run";
import { meQueryKey, setCsrfToken } from "@/lib/session";
import { rootRoute } from "@/routes/__root";

function LoginPage() {
	const navigate = useNavigate();
	const queryClient = useQueryClient();

	const signedIn = (me: SignedIn) => {
		// Keep the token in memory and tell the auth gate we are signed in, so it does not bounce us back.
		setCsrfToken(me.csrfToken);
		queryClient.setQueryData(meQueryKey, { csrfToken: me.csrfToken });
		return navigate({ to: "/" });
	};

	return <SignInFlow onSignedIn={signedIn} />;
}

export const loginRoute = createRoute({
	getParentRoute: () => rootRoute,
	path: "/login",
	// The auth gate sends signed-out visitors here too, so a fresh install reaches /setup through this check.
	beforeLoad: loginGuard,
	component: LoginPage,
});
