// The one script of the public sign-in, served as /signin.js. Plain browser JavaScript with no dependency.

export const SIGNIN_SCRIPT = String.raw`"use strict";
(() => {
	const status = document.getElementById("status");
	const say = (text) => {
		if (status) status.textContent = text;
	};
	const toBytes = (text) =>
		Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
	const toText = (buffer) =>
		btoa(String.fromCharCode(...new Uint8Array(buffer)))
			.replace(/\+/g, "-")
			.replace(/\//g, "_")
			.replace(/=+$/, "");
	const post = (path, value) =>
		fetch(path, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(value),
			credentials: "same-origin",
		});
	const WHY = {
		passkey: "That passkey did not work.",
		"no-access": "You may not use this app.",
		off: "Sign-in for apps is switched off.",
		"no-email": "Your account has no e-mail address yet.",
	};
	const LATER = "Too many tries. Wait a while and try again.";
	const FAILED = "Signing in did not work. Try again, or start again from the app.";

	// a button that is busy looks it
	const busy = (control, is) => {
		control.disabled = is;
		control.style.opacity = is ? "0.5" : "";
	};

	const button = document.getElementById("signin");
	const signIn = async () => {
		busy(button, true);
		say("Waiting for your passkey.");
		try {
			const here = location.pathname;
			const asked = await post(here + "/options", {});
			if (!asked.ok) return say(asked.status === 429 ? LATER : FAILED);
			const options = await asked.json();
			const got = await navigator.credentials.get({
				publicKey: {
					...options,
					challenge: toBytes(options.challenge),
					allowCredentials: (options.allowCredentials || []).map((c) => ({ ...c, id: toBytes(c.id) })),
				},
			});
			const answer = got.response;
			const done = await post(here + "/verify", {
				response: {
					id: got.id,
					rawId: toText(got.rawId),
					type: got.type,
					clientExtensionResults: got.getClientExtensionResults(),
					authenticatorAttachment: got.authenticatorAttachment || undefined,
					response: {
						clientDataJSON: toText(answer.clientDataJSON),
						authenticatorData: toText(answer.authenticatorData),
						signature: toText(answer.signature),
						userHandle: answer.userHandle ? toText(answer.userHandle) : undefined,
					},
				},
			});
			if (done.status === 429) return say(LATER);
			const result = await done.json();
			if (!done.ok) return say(WHY[result.reason] || FAILED);
			location.assign(result.redirectTo);
		} catch {
			say(FAILED);
		} finally {
			busy(button, false);
		}
	};
	if (button) button.addEventListener("click", signIn);

	const out = document.getElementById("signout");
	if (out)
		out.addEventListener("click", async () => {
			busy(out, true);
			try {
				const done = await post("/signout", {});
				if (done.ok) return location.reload();
				say("Signing out did not work. Try again.");
			} catch {
				say("Signing out did not work. Try again.");
			}
			busy(out, false);
		});
})();
`;
