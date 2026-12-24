import type { IncomingMessage } from "node:http";
import type { Network } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { createGate, type LoginGate } from "./gate.js";
import { createSignInApp } from "./host.js";
import { registerPanelHop } from "./panel.js";
import {
	createPublicGate,
	type PublicGate,
	type PublicGateDeps,
} from "./public-gate.js";
import { type AppLoginDeps, createState } from "./state.js";

export interface AppLogin {
	/** For neod's service-auth listener: the check and the app host's own addresses. */
	gate: LoginGate;
	/** For the same listener: the check of a public address behind Cloudflare Access. */
	publicGate: PublicGate;
	/** The application of the sign-in host, to be listened on a socket of its own. */
	signIn: () => Promise<FastifyInstance>;
	/** The panel's side of the hop, registered on the panel's application. */
	panel: (
		app: FastifyInstance,
		networkOf: (request: IncomingMessage) => Network,
	) => void;
}

/** Signing in to apps with neod (feature `app-login`): the three doors share one state. */
export function createAppLogin(
	deps: AppLoginDeps & {
		/** Absent: no public address can be checked, and each is refused. */
		accessFor?: PublicGateDeps["accessFor"];
		/** Absent: where a public name leads is not known, and each is refused. */
		upstreamOf?: PublicGateDeps["upstreamOf"];
	},
): AppLogin {
	const state = createState(deps);
	return {
		gate: createGate(state),
		publicGate: createPublicGate({
			db: deps.db,
			clock: deps.clock,
			passKeys: deps.passKeys,
			version: deps.version,
			routes: deps.routes,
			loginHost: state.loginHost,
			accessFor: deps.accessFor ?? (async () => null),
			upstreamOf: deps.upstreamOf ?? (() => null),
		}),
		signIn: () => createSignInApp(state),
		panel: (app, networkOf) => registerPanelHop(app, state, networkOf),
	};
}
