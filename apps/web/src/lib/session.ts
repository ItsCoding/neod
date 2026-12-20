/**
 * The session cookie is HttpOnly, so the page cannot read it. The CSRF token for it comes back in the body of
 * `auth.login` and `auth.me`; it is kept in memory only and sent as `x-neo-csrf` on every call.
 */
let csrfToken: string | null = null;
let loggedOut = false;

export const setCsrfToken = (token: string | null) => {
	csrfToken = token;
	// A signed-in page is not a logged-out one any more.
	if (token !== null) loggedOut = false;
};

export const getCsrfToken = () => csrfToken;

/**
 * The owner chose to log out (menu, Settings > This device): the page goes to /login. A session the server ended is something else
 * (idle, expiry, another network): the lock screen covers the desktop instead.
 */
export const markLoggedOut = () => {
	loggedOut = true;
};

export const isLoggedOut = () => loggedOut;

/** Query key of `auth.me`, shared by the auth gate and the pages that sign in or out. */
export const meQueryKey = ["auth", "me"] as const;

/** Query key of `totp.status`, shared by the settings card and the confirm dialog. */
export const totpStatusQueryKey = ["totp", "status"] as const;
