// A hand-driven XMLHttpRequest for the upload tests: `FakeXhr.last.respond(200, {...})`. Install with `vi.stubGlobal`.
export class FakeXhr {
	static instances: FakeXhr[] = [];
	static get last() {
		const xhr = FakeXhr.instances.at(-1);
		if (!xhr) throw new Error("no request was made");
		return xhr;
	}
	static reset() {
		FakeXhr.instances = [];
	}

	method = "";
	url = "";
	headers: Record<string, string> = {};
	body: unknown = null;
	status = 0;
	responseText = "";
	aborted = false;
	upload: { onprogress: ((event: ProgressEvent) => void) | null } = {
		onprogress: null,
	};
	onload: (() => void) | null = null;
	onerror: (() => void) | null = null;
	onabort: (() => void) | null = null;

	constructor() {
		FakeXhr.instances.push(this);
	}

	open(method: string, url: string) {
		this.method = method;
		this.url = url;
	}

	setRequestHeader(name: string, value: string) {
		this.headers[name.toLowerCase()] = value;
	}

	send(body: unknown) {
		this.body = body;
	}

	abort() {
		this.aborted = true;
		this.onabort?.();
	}

	progress(loaded: number, total: number) {
		this.upload.onprogress?.({
			lengthComputable: true,
			loaded,
			total,
		} as ProgressEvent);
	}

	respond(status: number, body: unknown) {
		this.status = status;
		this.responseText = typeof body === "string" ? body : JSON.stringify(body);
		this.onload?.();
	}

	networkError() {
		this.onerror?.();
	}
}

export const STORED = {
	fileId: "abcdefghij12",
	name: "pic.png",
	size: 3,
	mime: "image/png",
	url: "/api/notes/files/abcdefghij12",
};
