import { lazyRouteComponent } from "@tanstack/react-router";
import { type AnyPageDef, definePage } from "@/page-def";

/** The screens load only when a Memory window opens. */
const Search = lazyRouteComponent(() => import("./SearchPage"), "SearchPage");
const Usage = lazyRouteComponent(() => import("./UsagePage"), "UsagePage");
const Timeline = lazyRouteComponent(
	() => import("./TimelinePage"),
	"TimelinePage",
);
const Conversation = lazyRouteComponent(
	() => import("./ConversationPage"),
	"ConversationPage",
);
const Projects = lazyRouteComponent(
	() => import("./ProjectsPage"),
	"ProjectsPage",
);
const Project = lazyRouteComponent(
	() => import("./ProjectPage"),
	"ProjectPage",
);
const Computers = lazyRouteComponent(
	() => import("./ComputersPage"),
	"ComputersPage",
);
const AgentFiles = lazyRouteComponent(
	() => import("./AgentFilesPage"),
	"AgentFilesPage",
);
const Import = lazyRouteComponent(() => import("./ImportPage"), "ImportPage");
const Storage = lazyRouteComponent(
	() => import("./StoragePage"),
	"StoragePage",
);
const Facts = lazyRouteComponent(() => import("./FactsPage"), "FactsPage");
const Topics = lazyRouteComponent(() => import("./TopicsPage"), "TopicsPage");
const Topic = lazyRouteComponent(() => import("./TopicPage"), "TopicPage");
const Sort = lazyRouteComponent(() => import("./SortPage"), "SortPage");
const Fact = lazyRouteComponent(() => import("./FactPage"), "FactPage");
const Writing = lazyRouteComponent(
	() => import("./WritingPage"),
	"WritingPage",
);
const Check = lazyRouteComponent(() => import("./CheckPage"), "CheckPage");
const MemoryMapScreen = lazyRouteComponent(
	() => import("./map/MapPage"),
	"MapPage",
);

/** The row number of a conversation's address; anything else opens it at the start. */
const rowOf = (at: string) => (/^[1-9][0-9]{0,8}$/.test(at) ? Number(at) : 0);

const page = (
	path: string,
	title: string,
	render: () => React.ReactNode,
	parent?: string,
) =>
	definePage({
		path,
		app: "memory",
		windowKey: () => "memory",
		title: () => title,
		...(parent ? { parent: () => parent } : {}),
		render,
	});

// Memory: one window. The address holds ids and row numbers only, never what was typed or what a conversation says.
export const memoryPages: AnyPageDef[] = [
	page("/memory", "Search", () => <Search />),
	page("/memory/topics", "Topics", () => <Topics />),
	page("/memory/sort", "Sort in", () => <Sort />, "/memory/facts"),
	definePage({
		path: "/memory/topics/$id",
		app: "memory",
		windowKey: () => "memory",
		title: () => "Topic",
		parent: () => "/memory/topics",
		render: ({ params }) => <Topic id={params.id} />,
	}),
	page("/memory/timeline", "Timeline", () => <Timeline />),
	page("/memory/usage", "Usage", () => <Usage />),
	definePage({
		path: "/memory/c/$id",
		app: "memory",
		windowKey: () => "memory",
		title: () => "Conversation",
		parent: () => "/memory",
		render: ({ params }) => <Conversation session={params.id} at={0} />,
	}),
	definePage({
		path: "/memory/c/$id/$at",
		app: "memory",
		windowKey: () => "memory",
		title: () => "Conversation",
		parent: () => "/memory",
		render: ({ params }) => (
			<Conversation session={params.id} at={rowOf(params.at)} />
		),
	}),
	page("/memory/facts", "Facts", () => <Facts />),
	definePage({
		path: "/memory/facts/$id",
		app: "memory",
		windowKey: () => "memory",
		title: () => "Fact",
		parent: () => "/memory/facts",
		render: ({ params }) => <Fact key={params.id} id={params.id} />,
	}),
	// shown as an entry only once neod serves the map
	page("/memory/map", "Map", () => <MemoryMapScreen />),
	page("/memory/writing", "Page writing", () => <Writing />),
	page("/memory/check", "Weekly check", () => <Check />),
	page("/memory/projects", "Projects", () => <Projects />),
	definePage({
		path: "/memory/projects/$id",
		app: "memory",
		windowKey: () => "memory",
		title: () => "Project",
		parent: () => "/memory/projects",
		render: ({ params }) => <Project id={params.id} />,
	}),
	page("/memory/computers", "Computers", () => <Computers />),
	page("/memory/files", "Agent files", () => <AgentFiles />),
	page("/memory/import", "Import", () => <Import />),
	page("/memory/storage", "Storage", () => <Storage />),
];
