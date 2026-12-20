import { type AnyPageDef, definePage } from "@/page-def";
import { HomePage } from "./HomePage";

export const homePages: AnyPageDef[] = [
	definePage({
		path: "/home",
		app: "home",
		windowKey: () => "home",
		title: () => "Overview",
		render: () => <HomePage />,
	}),
];
