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
				if (done.state !== "off") return location.assign(done.next);
				const off = byId("off");
				if (off && byId("ask")) byId("ask").replaceChildren(off.content.cloneNode(true));
				else say("Your access is switched off. Ask the person who invited you.");
			} catch (error) {
				stopped(error);
			}
		});

	const each = (selector, click) => {
		for (const button of document.querySelectorAll(selector))
			button.addEventListener("click", () => click(button).catch(stopped));
	};
	each("button[data-signout]", async (button) => {
		const everywhere = button.dataset.signout === "everywhere";
		await post("/guest/signout", { everywhere });
		location.assign("/?out=" + (everywhere ? "everywhere" : "here"));
	});
	each("button[data-appout]", async (button) => {
		await post("/guest/app-signout", { grant: button.dataset.appout });
		location.assign("/");
	});
	each("button[data-remove]", async (button) => {
		await post("/guest/passkey/remove", { id: button.dataset.remove });
		location.assign("/");
	});
	// the questions before what cannot be taken back
	each("button[data-open]", async (button) => byId(button.dataset.open).showModal());
	each("button[data-close]", async (button) => button.closest("dialog").close());

	const steps = document.querySelectorAll("section[data-step]");
	if (!steps.length) return;
	const show = (name) => {
		say("");
		for (const section of steps) section.hidden = section.dataset.step !== name;
	};
	/** The apps as tiles; "open": each leads to its app. */
	const tiles = (box, apps, open) => {
		for (const app of apps) {
			const card = document.createElement(open ? "a" : "div");
			card.className = "app";
			if (open) card.href = "https://" + app.host + "/";
			const tile = document.createElement("div");
			tile.className = app.picture ? "tile pic" : "tile";
			tile.setAttribute("aria-hidden", "true");
			if (app.picture) {
				const picture = document.createElement("img");
				picture.src = app.picture;
				picture.alt = "";
				tile.appendChild(picture);
			} else tile.textContent = (Array.from(app.name.trim())[0] || "").toUpperCase();
			const name = document.createElement("span");
			name.textContent = app.name;
			card.append(tile, name);
			box.appendChild(card);
		}
	};
	// the secret stays in this page only: out of the address bar and the history at once
	const secret = location.hash.slice(1);
	history.replaceState(null, "", location.pathname);
	let apps = [];
	let first = "";
	const open = async () => {
		if (!secret) return say("Open your invitation link again.");
		const answer = await post("/guest/invite/open", { secret });
		if (answer.closed) return show(answer.closed === "used" ? "used" : "expired");
		// said before anything is tried, so that the link stays unused
		if (!window.PublicKeyCredential) return show("unsupported");
		apps = answer.apps;
		first = answer.name.trim().split(" ")[0];
		tiles(byId("hello-apps"), apps, false);
		byId("hello").textContent = "Hello " + first;
		byId("invited").textContent =
			"You are invited to use " + (apps.length > 1 ? "these apps" : apps.length ? "this app" : "apps") + " on a private server that runs neod.";
		byId("passkey-name").value = first + "’s phone";
		show("hello");
	};
	byId("next").addEventListener("click", () => show("passkey"));
	byId("back").addEventListener("click", () => show("hello"));
	const create = byId("create");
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
			byId("done").textContent = "You’re all set, " + first;
			byId(apps.length ? "some" : "none").hidden = false;
			tiles(byId("done-apps"), apps, true);
			show("done");
		} catch (error) {
			create.disabled = false;
			stopped(error);
		}
	});
	byId("copy").addEventListener("click", async () => {
		try {
			await navigator.clipboard.writeText(location.origin + location.pathname + "#" + secret);
			say("Copied");
		} catch {
			say("The link could not be copied. Copy it from where you got it.");
		}
	});
	open().catch(stopped);
})();
`;
