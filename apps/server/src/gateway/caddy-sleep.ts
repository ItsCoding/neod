// What Sleep when idle adds to Caddy's configuration (scale-to-zero spec 7). Nothing here is added while no stack has it
// switched on. The gate in front of the app is always there, but a marker file of the stack's route switches it: while
// the file exists the request asks neo, a yes/no question in the shape of the desktop's forward auth; without it Caddy
// goes straight to the app and neo is not in the path. Going to sleep and waking only create and remove the file, so
// the configuration never reloads (a reload closes every long-lived connection of every app five minutes later).

/** The access logger of the opted-in names. */
export const SLEEP_LOGGER = "neo_sleep";
/** The waker's answer that lets the request on to the app. */
export const WAKE_PROCEED_HEADER = "X-Neo-Proceed";
/** What the gate puts before the request path, so that Caddy always treats the sub-request as rewritten (no body). */
export const WAKE_PREFIX = "/wake";
/** Paths no visitor means: never activity, and the waker answers them itself while the stack sleeps. */
export const ROBOT_PATHS = ["/robots.txt", "/favicon.ico", "/.well-known/*"];
/** An ignored path of a stack: exact, and nothing Caddy reads as a wildcard or a placeholder. */
export const IGNORE_PATH = /^\/[a-zA-Z0-9._~/-]*$/;

export interface SleepRoute {
	/** How the waker knows the route: `private:<route slot>` or `public:<hostname id>`. */
	slot: string;
	/** Where the requests of this route come from; `internal` splits into lan and tailnet by the client address. */
	tier: "internal" | "public" | "public-access";
	/** The owner's paths that are never activity (exact). */
	ignore: string[];
}

export interface SleepInput {
	/** neo's waker (a unix socket only neo and Caddy reach). */
	wakerSocket: string;
	/** The loopback UDP port neo listens on for the filtered access log of the opted-in names (a datagram never blocks Caddy). */
	logPort: number;
	/** The folder of the marker files, one per route (`markerName`), readable by Caddy and written by neo. */
	markerDir: string;
	/** Caddy listens here, so neo can see that a line reaches it (a dead log counts as activity). */
	heartbeatSocket: string;
	/** By `private:<route id>` for internal routes and `public:<hostname>` for tunnel routes. */
	routes: ReadonlyMap<string, SleepRoute>;
}

/** Requests that are not activity leave no log line. */
function notActivity(route: SleepRoute): Record<string, unknown> {
	const skip = [{ handler: "vars", log_skip: true }];
	return {
		handler: "subroute",
		routes: [
			{
				match: [{ path: [...ROBOT_PATHS, ...route.ignore] }],
				handle: skip,
			},
			{ match: [{ header: { "Sec-Purpose": ["prefetch*"] } }], handle: skip },
		],
	};
}

/**
 * The gate of a sleeping route: a sub-request to the waker, without body, cookie or credentials. The waker holds it until
 * the app answers and then says proceed; Caddy goes on to the app with the request it has been holding, untouched. Every
 * other answer (the waiting page, a 503) is written to the client as it came and the app is never asked. The
 * `handle_response` matches the status AND neo's header: nothing else continues.
 */
function wakeGate(
	route: SleepRoute,
	wakerSocket: string,
	/** What the route has put on the request for the app: the waker has no use for it. */
	alsoWithout: readonly string[],
): Record<string, unknown> {
	return {
		handler: "reverse_proxy",
		upstreams: [{ dial: `unix/${wakerSocket}` }],
		rewrite: {
			method: "GET",
			uri: `${WAKE_PREFIX}{http.request.uri.path}?`,
		},
		headers: {
			request: {
				set: {
					"X-Neo-Wake": [route.slot],
					"X-Neo-Wake-Tier": [route.tier],
					"X-Neo-Wake-Method": ["{http.request.method}"],
					"X-Neo-Wake-Client": ["{http.vars.client_ip}"],
					"X-Neo-Wake-Upgrade": ["{http.request.header.Upgrade}"],
				},
				delete: [
					"Authorization",
					"Proxy-Authorization",
					"Cookie",
					"Content-Type",
					"Expect",
					"Upgrade",
					"Connection",
					...alsoWithout,
				],
			},
		},
		handle_response: [
			{
				match: {
					status_code: [200],
					headers: { [WAKE_PROCEED_HEADER]: ["1"] },
				},
				routes: [{ handle: [{ handler: "vars" }] }],
			},
		],
		// the waker answers within 30 s; a hung neo must not hold requests for ever
		transport: {
			protocol: "http",
			dial_timeout: "2s",
			response_header_timeout: "45s",
		},
	};
}

/** The marker file of a route's slot: present while the stack sleeps. One path component, whatever the slot says. */
export const markerName = (slot: string): string => slot.replace(":", "-");

/** The gate, switched by the marker file of the route. */
function markedGate(
	route: SleepRoute,
	sleep: SleepInput,
	alsoWithout: readonly string[],
): Record<string, unknown> {
	return {
		handler: "subroute",
		routes: [
			{
				match: [
					{
						file: {
							root: sleep.markerDir,
							try_files: [markerName(route.slot)],
						},
					},
				],
				handle: [wakeGate(route, sleep.wakerSocket, alsoWithout)],
			},
		],
	};
}

/** The handlers that go in front of the app's `reverse_proxy` on the route `key`; none for a route without sleep. */
export function sleepHandlers(
	sleep: SleepInput | undefined,
	key: string,
	alsoWithout: readonly string[] = [],
): Record<string, unknown>[] {
	const route = sleep?.routes.get(key);
	if (!sleep || !route) return [];
	return [notActivity(route), markedGate(route, sleep, alsoWithout)];
}

/** `logs` of a server: only the opted-in names among `hosts` are logged, everything else stays unlogged as before. */
export function sleepServerLogs(
	hosts: readonly string[],
): { logs: Record<string, unknown> } | Record<string, never> {
	if (hosts.length === 0) return {};
	return {
		logs: {
			logger_names: Object.fromEntries(
				hosts.map((host) => [host, [SLEEP_LOGGER]]),
			),
			skip_unmapped_hosts: true,
		},
	};
}

/** The server neo pings to prove the log flows: a unix socket in Caddy's own run directory, which neo can reach. */
export function sleepHeartbeatServer(socket: string): Record<string, unknown> {
	return {
		listen: [`unix/${socket}|0660`],
		automatic_https: { disable: true },
		routes: [{ handle: [{ handler: "static_response", status_code: 204 }] }],
		logs: { default_logger_name: SLEEP_LOGGER },
	};
}

/**
 * Caddy's `logging`: the access lines of the opted-in names go to neo, filtered to time, host and status (no path, query,
 * header, address or user). `soft_start`: a neo that is not listening never stops Caddy from loading; Caddy writes the
 * filtered line to its own journal instead.
 */
export function sleepLogging(logPort: number): Record<string, unknown> {
	const dropped = [
		"request>headers",
		"request>uri",
		"request>remote_ip",
		"request>remote_port",
		"request>client_ip",
		"request>method",
		"request>proto",
		"request>tls",
		"resp_headers",
		"user_id",
		"bytes_read",
		"duration",
		"size",
	];
	return {
		logs: {
			default: { exclude: [`http.log.access.${SLEEP_LOGGER}`] },
			[SLEEP_LOGGER]: {
				writer: {
					output: "net",
					address: `udp/127.0.0.1:${logPort}`,
					soft_start: true,
					dial_timeout: "1s",
				},
				encoder: {
					format: "filter",
					wrap: { format: "json" },
					fields: Object.fromEntries(
						dropped.map((field) => [field, { filter: "delete" }]),
					),
				},
				include: [`http.log.access.${SLEEP_LOGGER}`],
			},
		},
	};
}
