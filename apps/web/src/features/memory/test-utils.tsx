import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	type AnyRouter,
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
	useParams,
} from "@tanstack/react-router";
import { type RenderResult, render } from "@testing-library/react";
import { type Mock, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { memoryPages } from "./pages";

// biome-ignore lint/suspicious/noExplicitAny: a fake takes what the screen gives it
type Fn = Mock<(...args: any[]) => any>;
type Q = { query: Fn };
type M = { mutate: Fn };
const query = (): Q => ({ query: vi.fn() });
const mutate = (): M => ({ mutate: vi.fn() });
/** A read of the facts: refused unless a test answers it, so that the screens without facts stay as they are. */
const refused = (): Q => ({
	query: vi.fn().mockRejectedValue(new Error("no facts in this test")),
});

export type Api = {
	features: { list: Q };
	jobs: { watch: { subscribe: Fn } };
	memory: {
		overview: Q;
		map: Q;
		projects: Record<"list" | "get", Q> &
			Record<"setAnswer" | "block" | "keep" | "forget" | "keepApart", M>;
		computers: Record<"list" | "links" | "preview", Q> &
			Record<"remove" | "setGrants" | "same" | "notSame" | "countNow", M>;
		agentFiles: Record<
			"list" | "read" | "rights" | "versions" | "readVersion",
			Q
		> &
			Record<"delete" | "restore" | "setAssistant" | "setComputer", M>;
		timeline: Record<"range" | "place" | "settings", Q> &
			Record<"answer" | "noteAdd" | "noteDelete" | "setSettings", M>;
		usage: Record<"limits" | "spend" | "days" | "countNo", Q> &
			Record<"setCountNo" | "deleteCounts", M>;
		github: Record<"status", Q> &
			Record<"setOn" | "setKey" | "removeKey" | "checkNow", M>;
		storage: Record<"get" | "keepSize" | "deleteSize", Q> &
			Record<
				"setKeep" | "delete" | "move" | "stopMove" | "export" | "rebuild",
				M
			>;
		conversations: { get: Q };
		runningNotes: Record<"get" | "usage" | "conversation", Q> &
			Record<"set" | "except" | "delete" | "deleteAll", M>;
		warm: M;
		search: M;
		imports: Record<"status" | "reminder", Q> &
			Record<"start" | "cancel" | "setReminder" | "reminderDone", M> & {
				claudeMem: Record<"status" | "facts", Q> &
					Record<
						| "showNames"
						| "start"
						| "stop"
						| "remove"
						| "drawFacts"
						| "stopFacts",
						M
					>;
			};
		writing: Record<"get" | "status" | "runs", Q> & Record<"set" | "runNow", M>;
		check: { list: Q } & Record<"dismiss" | "right", M>;
		pages: Record<"section" | "list" | "get" | "history", Q> &
			Record<"restoreVersion" | "showAgain" | "remove", M>;
		invite: M;
		receiving: { state: Q; confirm: M; putBack: M; confirmKeep: M };
		facts: Record<"list" | "get" | "told", Q> &
			Record<
				| "add"
				| "correct"
				| "wrong"
				| "restore"
				| "replace"
				| "pin"
				| "delete"
				| "confirm"
				| "keep"
				| "split",
				M
			>;
		topics: Record<"list" | "get" | "map" | "ofProject" | "ofFact", Q> &
			Record<"add" | "remove" | "rename" | "merge" | "unmerge" | "hide", M>;
		sort: Record<"view" | "estimate", Q> &
			Record<"start" | "goOn" | "stop" | "undo", M>;
		draw: Record<"status" | "project" | "estimate", Q> &
			Record<
				"set" | "older" | "retry" | "tryNow" | "dropText" | "understood",
				M
			>;
	};
};

/** The server as the Memory screens see it; every call is a `vi.fn` without an answer. */
export const makeApi = (): Api => ({
	features: { list: query() },
	jobs: { watch: { subscribe: vi.fn() } },
	memory: {
		overview: query(),
		map: refused(),
		topics: {
			list: refused(),
			get: refused(),
			map: refused(),
			ofProject: refused(),
			ofFact: refused(),
			add: mutate(),
			remove: mutate(),
			rename: mutate(),
			merge: mutate(),
			unmerge: mutate(),
			hide: mutate(),
		},
		sort: {
			view: refused(),
			estimate: refused(),
			start: mutate(),
			goOn: mutate(),
			stop: mutate(),
			undo: mutate(),
		},
		writing: {
			get: refused(),
			status: refused(),
			runs: refused(),
			set: mutate(),
			runNow: mutate(),
		},
		check: { list: refused(), dismiss: mutate(), right: mutate() },
		pages: {
			section: refused(),
			list: refused(),
			get: refused(),
			history: refused(),
			restoreVersion: mutate(),
			showAgain: mutate(),
			remove: mutate(),
		},
		projects: {
			list: query(),
			get: query(),
			setAnswer: mutate(),
			block: mutate(),
			keep: mutate(),
			forget: mutate(),
			keepApart: mutate(),
		},
		computers: {
			list: query(),
			links: refused(),
			preview: refused(),
			remove: mutate(),
			setGrants: mutate(),
			same: mutate(),
			notSame: mutate(),
			countNow: mutate(),
		},
		agentFiles: {
			list: query(),
			read: query(),
			rights: query(),
			versions: query(),
			readVersion: query(),
			delete: mutate(),
			restore: mutate(),
			setAssistant: mutate(),
			setComputer: mutate(),
		},
		timeline: {
			range: query(),
			place: query(),
			settings: query(),
			answer: mutate(),
			noteAdd: mutate(),
			noteDelete: mutate(),
			setSettings: mutate(),
		},
		usage: {
			limits: query(),
			spend: query(),
			days: query(),
			countNo: query(),
			setCountNo: mutate(),
			deleteCounts: mutate(),
		},
		github: {
			status: query(),
			setOn: mutate(),
			setKey: mutate(),
			removeKey: mutate(),
			checkNow: mutate(),
		},
		storage: {
			rebuild: mutate(),
			get: query(),
			keepSize: query(),
			setKeep: mutate(),
			deleteSize: query(),
			delete: mutate(),
			move: mutate(),
			stopMove: mutate(),
			export: mutate(),
		},
		conversations: { get: query() },
		runningNotes: {
			// off, as neod has it at first
			get: {
				query: vi.fn().mockResolvedValue({
					who: "off",
					except: [],
					draws: true,
					paused: [],
				}),
			},
			usage: refused(),
			conversation: refused(),
			set: mutate(),
			except: mutate(),
			delete: mutate(),
			deleteAll: mutate(),
		},
		warm: mutate(),
		search: mutate(),
		imports: {
			status: refused(),
			reminder: refused(),
			setReminder: mutate(),
			reminderDone: mutate(),
			start: mutate(),
			cancel: mutate(),
			claudeMem: {
				status: refused(),
				showNames: mutate(),
				start: mutate(),
				stop: mutate(),
				remove: mutate(),
				facts: refused(),
				drawFacts: mutate(),
				stopFacts: mutate(),
			},
		},
		invite: mutate(),
		receiving: {
			state: query(),
			confirm: mutate(),
			putBack: mutate(),
			confirmKeep: mutate(),
		},
		facts: {
			list: refused(),
			get: refused(),
			told: refused(),
			add: mutate(),
			correct: mutate(),
			wrong: mutate(),
			restore: mutate(),
			replace: mutate(),
			pin: mutate(),
			delete: mutate(),
			confirm: mutate(),
			keep: mutate(),
			split: mutate(),
		},
		draw: {
			status: refused(),
			project: refused(),
			set: mutate(),
			estimate: refused(),
			older: mutate(),
			retry: mutate(),
			tryNow: mutate(),
			dropText: mutate(),
			understood: mutate(),
		},
	},
});

/** The real pages of the app at `path`, on an in-memory history. */
export function renderMemory(
	path: string,
): RenderResult & { router: AnyRouter; client: QueryClient } {
	const root = createRootRoute();
	const history = createMemoryHistory({ initialEntries: [path] });
	const routes = memoryPages.map((page) =>
		createRoute({
			getParentRoute: () => root,
			path: page.path,
			component: function Page() {
				const params = useParams({ strict: false }) as Record<string, string>;
				return <>{page.render({ params, search: {} })}</>;
			},
		}),
	);
	const router = createRouter({
		routeTree: root.addChildren(routes),
		history,
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const result = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<RouterProvider router={router} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...result, router, client };
}
