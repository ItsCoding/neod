// The one script of the sign-in host, for the pages of guests: the passkey ceremonies and the buttons. Served as its own
// file, so that the pages need no inline script. No dependency; what comes from the server is written with `textContent`
// only; base64url by hand, which also works where the browser has no JSON helpers for credentials.

export const GUEST_SCRIPT = `"use strict";
(() => {
	const byId = (id) => document.getElementById(id);
	const say = (text) => {
		const note = byId("note");
		if (note) note.textContent = text;
	};
	const bytes = (text) => {
		const raw = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
		const out = new Uint8Array(raw.length);
		for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
		return out;
	};
	const text = (buffer) => {
		let raw = "";
		for (const byte of new Uint8Array(buffer)) raw += String.fromCharCode(byte);
		return btoa(raw).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
	};
	const post = async (path, body) => {
		const response = await fetch(path, {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		const answer = await response.json().catch(() => ({}));
		if (response.status === 429) throw new Error("Too many tries. Wait a while, then try again.");
		if (!response.ok) throw new Error(answer.error || "neod refused this.");
		return answer;
	};
	const stopped = (error) =>
		say(error && error.name === "NotAllowedError" ? "The passkey was not used." : (error && error.message) || "That did not work.");
	const described = (list) => (list || []).map((key) => ({ ...key, id: bytes(key.id) }));
	const answered = (credential, response) => ({
		id: credential.id,
		rawId: text(credential.rawId),
		type: credential.type,
		authenticatorAttachment: credential.authenticatorAttachment || undefined,
		clientExtensionResults: credential.getClientExtensionResults(),
		response,
	});

	const make = async (options) => {
		const credential = await navigator.credentials.create({
			publicKey: {
				...options,
				challenge: bytes(options.challenge),
				user: { ...options.user, id: bytes(options.user.id) },
				excludeCredentials: described(options.excludeCredentials),
			},
		});
		const made = credential.response;
		return answered(credential, {
			clientDataJSON: text(made.clientDataJSON),
			attestationObject: text(made.attestationObject),
			transports: made.getTransports ? made.getTransports() : [],
		});
	};
	const use = async (options) => {
		const credential = await navigator.credentials.get({
			publicKey: {
				...options,
				challenge: bytes(options.challenge),
				allowCredentials: described(options.allowCredentials),
			},
		});
		const made = credential.response;
		return answered(credential, {
			clientDataJSON: text(made.clientDataJSON),
			authenticatorData: text(made.authenticatorData),
			signature: text(made.signature),
			userHandle: made.userHandle ? text(made.userHandle) : undefined,
		});
	};

	const signin = byId("signin");
	if (signin)
		signin.addEventListener("click", async () => {
			say("");
			try {
				const started = await post("/guest/signin/options", {});
				const response = await use(started.options);
				const app = new URLSearchParams(location.search).get("app");
				const done = await post("/guest/signin", {
					ceremony: started.ceremony,
					response,
					...(app ? { app } : {}),
				});
				if (done.state === "off") say("Your access is switched off. Ask the person who invited you.");
				else location.assign(done.next);
			} catch (error) {
				stopped(error);
			}
		});

	for (const button of document.querySelectorAll("button[data-signout]"))
		button.addEventListener("click", async () => {
			try {
				await post("/guest/signout", { everywhere: button.dataset.signout === "everywhere" });
				location.assign("/");
			} catch (error) {
				stopped(error);
			}
		});
	for (const button of document.querySelectorAll("button[data-remove]"))
		button.addEventListener("click", async () => {
			try {
				await post("/guest/passkey/remove", { id: button.dataset.remove });
				location.assign("/");
			} catch (error) {
				stopped(error);
			}
		});

	const invite = byId("invite");
	if (!invite) return;
	// the secret stays in this page only: out of the address bar and the history at once
	const secret = location.hash.slice(1);
	history.replaceState(null, "", location.pathname);
	const create = byId("create");
	const open = async () => {
		if (!secret) return say("Open your invitation link again.");
		const answer = await post("/guest/invite/open", { secret });
		if (answer.closed === "used") {
			byId("used").hidden = false;
			return say("This link was used already. If you set up your passkey with it, sign in. If not, ask for a new link.");
		}
		if (answer.closed) return say("This link no longer works. Ask for a new one.");
		// said before anything is tried, so that the link stays unused
		if (!window.PublicKeyCredential)
			return say("This browser can't use passkeys. Open the same link in a current Safari, Chrome, Firefox or Edge. The link has not been used up.");
		byId("hello").textContent = "Hello, " + answer.name;
		const list = byId("apps");
		for (const app of answer.apps) {
			const item = document.createElement("li");
			item.textContent = app.name + " (" + app.host + ")";
			list.appendChild(item);
		}
		invite.hidden = false;
	};
	create.addEventListener("click", async () => {
		say("");
		create.disabled = true;
		try {
			const started = await post("/guest/invite/options", { secret });
			const response = await make(started.options);
			await post("/guest/invite/register", {
				secret,
				ceremony: started.ceremony,
				name: byId("passkey-name").value.trim() || "Passkey",
				response,
			});
			location.assign("/");
		} catch (error) {
			create.disabled = false;
			stopped(error);
		}
	});
	open().catch(stopped);
})();
`;
