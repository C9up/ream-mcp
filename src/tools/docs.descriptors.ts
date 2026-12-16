/**
 * Lightweight tool-list descriptors for `docs.*` (Story 33.2).
 *
 * Kept separate from `docs.ts` so `server.ts` can answer
 * `tools/list` without statically loading ts-morph (used by
 * `docs.explain`'s symbol lookup in 33.3). The actual handlers
 * are dynamic-imported on first dispatch.
 */

import { READ_ONLY, type ToolDescriptor } from "./descriptor.js";

/**
 * The longest text a docs tool hands the native search. FTS5 time grows
 * faster than the query (0.8 MiB of words took 13 s), so the bound is far
 * above any real question and far below a slow one.
 */
export const MAX_QUERY_CHARS = 1000;

export const DOCS_TOOLS: ToolDescriptor[] = [
	{
		name: "docs.search",
		annotations: READ_ONLY,
		description:
			"Hybrid BM25 + cosine search over the indexed Ream docs corpus. Returns ranked chunks with source file/line refs and a confidence label.",
		inputSchema: {
			type: "object",
			properties: {
				query: {
					type: "string",
					minLength: 1,
					maxLength: MAX_QUERY_CHARS,
					description: "Free-form text query.",
				},
				package: {
					type: "string",
					description:
						"Optional filter — restrict to chunks under packages/<name>/.",
				},
				type: {
					type: "string",
					enum: ["Markdown", "Readme", "Adr", "Bmad"],
					description: "Optional filter by chunk kind.",
				},
				limit: {
					type: "integer",
					minimum: 1,
					maximum: 50,
					description: "Max hits (default 10, hard cap 50).",
				},
			},
			required: ["query"],
			additionalProperties: false,
		},
	},
	{
		name: "docs.get",
		annotations: READ_ONLY,
		description:
			"Retrieve a single chunk by stable id (default) or top-1 BM25 hit on heading-path (when `topic` is provided).",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					maxLength: MAX_QUERY_CHARS,
					description: "Stable chunk id.",
				},
				topic: {
					type: "string",
					maxLength: MAX_QUERY_CHARS,
					description: "Heading-path query for top-1 BM25 lookup.",
				},
			},
			additionalProperties: false,
		},
	},
	{
		name: "docs.explain",
		annotations: READ_ONLY,
		description:
			"Symbol explanation. Looks the symbol up in the project's TypeScript sources (returns the declaration site + signature when matched); otherwise falls back to a docs search on the symbol name, with a knownGap that says the symbol was not found.",
		inputSchema: {
			type: "object",
			properties: {
				symbol: {
					type: "string",
					minLength: 1,
					maxLength: MAX_QUERY_CHARS,
					description: "Symbol name to explain.",
				},
				file: {
					type: "string",
					maxLength: MAX_QUERY_CHARS,
					description:
						"Optional project-relative path: only a declaration in this file matches.",
				},
			},
			required: ["symbol"],
			additionalProperties: false,
		},
	},
	{
		name: "docs.trace",
		annotations: READ_ONLY,
		description:
			"Walk `@implements` annotations in the project's TypeScript sources (packages/<name>/src and tests; app/, start/, config/, database/, providers/, commands/, resources/, bin/, src/, tests/) and return implementations, tests, and gaps for a requirement id (FR / MISS- / Story / Epic). User-data directories (storage/, public/, tmp/...) are never read; files over 256 KB are skipped, and `truncated` is true when the walk hit its file or byte budget.",
		inputSchema: {
			type: "object",
			properties: {
				requirement_id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_QUERY_CHARS,
					description: "e.g. `FR37`, `MISS-24`, `Story 32.7`, `Epic 36`.",
				},
			},
			required: ["requirement_id"],
			additionalProperties: false,
		},
	},
	{
		name: "docs.audit_drift",
		annotations: READ_ONLY,
		description:
			"Return tracked files whose source mtime is newer than the last indexed time (signaling stale documentation).",
		inputSchema: {
			type: "object",
			properties: {},
			additionalProperties: false,
		},
	},
];
