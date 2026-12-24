import type { IncomingMessage } from "node:http";
import type { Network } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import { createGate, type LoginGate } from "./gate.js";
import { createSignInApp } from "./host.js";
import { registerPanelHop } from "./panel.js";
import { type AppLoginDeps, createState } from "./state.js";

export interface AppLogin {
	/** For neod's service-auth listener: the check and the app host's own addresses. */
	gate: LoginGate;
	/** The application of the sign-in host, to be listened on a socket of its own. */
	signIn: () => Promise<FastifyInstance>;
	/** The panel's side of the hop, registered on the panel's application. */
	panel: (
		app: FastifyInstance,
		networkOf: (request: IncomingMessage) => Network,
	) => void;
}

/** Signing in to apps with neod (feature `app-login`): the three doors share one state. */
export function createAppLogin(deps: AppLoginDeps): AppLogin {
	const state = createState(deps);
	return {
		gate: createGate(state),
		signIn: () => createSignInApp(state),
		panel: (app, networkOf) => registerPanelHop(app, state, networkOf),
	};
}
