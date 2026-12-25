// The address of a page of Notes. On its own, so that a link to a page does not bring the Notes app along.
export const noteHref = (id: string | null) => (id ? `/notes/${id}` : "/notes");
