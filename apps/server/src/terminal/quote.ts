// The real terminal driver lives in @neo/host, which cannot import from the server, so the helper is there.
export { remoteCommand, shellQuote } from "@neo/host";
