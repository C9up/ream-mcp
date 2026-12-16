/**
 * `docs.*` MCP tools — Story 33.2.
 *
 * Five tools registered on a single `Server` via
 * `setRequestHandler(CallToolRequestSchema, …)`. Each tool calls
 * into the Rust core (`@c9up/ream-mcp/napi`) and shapes the JSON
 * result for the LLM client.
 *
 * Stdio MCP servers must NOT write to stdout — observability for
 * indexing timing, sqlite-vec status, etc. goes to stderr.
 */

import { resolve } from "node:path";

import {
	E_REAM_MCP_INTERNAL,
	E_REAM_MCP_INVALID_ARGUMENT,
	E_REAM_MCP_NATIVE_MISMATCH,
} from "../errors.js";
import { core } from "../native/core.js";
import { isRecord } from "../util/guards.js";
import { projectPath } from "../util/project-path.js";
import { indexReady } from "../util/startup-reindex.js";
import {
	findSymbol,
	isLoadError,
	loadProject,
} from "../util/ts-static-parser.js";

import { DOCS_TOOLS } from "./docs.descriptors.js";

export { DOCS_TOOLS };

interface ImplSite {
	file: string;
	line: number;
}

export function isDocsTool(name: string): boolean {
	return DOCS_TOOLS.some((t) => t.name === name);
}

/**
 * Pure dispatcher for `docs.*` tools. The server's combined
 * request handler calls this after deciding the tool belongs here.
 *
 * Audit 2026-05-22 F2: now async + awaits `indexReady`. The startup
 * reindex runs in the background so `initialize` and `tools/list`
 * respond instantly; index-dependent tools (search / get / explain /
 * audit_drift) must wait for the corpus to be ready before calling
 * into Rust. `indexReady` always resolves (failures log to stderr
 * but never reject), so callers can await it unconditionally.
 */
export async function dispatchDocs(
	root: string,
	name: string,
	args: Record<string, unknown> = {},
): Promise<unknown> {
	// `docs.trace` reads the sources, not the index: it does not wait, and
	// `docs.explain` waits only when it falls back to a search.
	if (name === "docs.trace") return handleTrace(root, args);
	if (name === "docs.explain") return handleExplain(root, args);
	await indexReady;
	switch (name) {
		case "docs.search":
			return handleSearch(root, args);
		case "docs.get":
			return handleGet(root, args);
		case "docs.audit_drift":
			return handleAuditDrift(root);
		default:
			throw new E_REAM_MCP_INTERNAL([`Unknown docs tool: ${name}`]);
	}
}

async function handleSearch(root: string, args: Record<string, unknown>) {
	const query = requireString(args, "query");
	const opts: Record<string, unknown> = {};
	if (typeof args.package === "string") opts.package = args.package;
	if (typeof args.type === "string") opts.type = args.type;
	if (typeof args.limit === "number") opts.limit = args.limit;
	const json = await core.search(root, query, JSON.stringify(opts));
	return JSON.parse(json);
}

async function handleGet(root: string, args: Record<string, unknown>) {
	const id = typeof args.id === "string" ? args.id : null;
	const topic = typeof args.topic === "string" ? args.topic : null;
	const key = id || topic;
	if (!key) {
		throw new E_REAM_MCP_INVALID_ARGUMENT([
			"docs.get: provide either `id` or `topic`.",
		]);
	}
	const json = await core.getChunk(root, key, !id);
	if (json == null) return null;
	return JSON.parse(json);
}

/**
 * Story 33.3: the symbol's declaration from ts-morph, or else a docs
 * search on its name. The corpus holds documentation only (no code
 * chunks), so the fallback is unrestricted and says, as a knownGap, why
 * no declaration came back.
 */
async function handleExplain(root: string, args: Record<string, unknown>) {
	const symbol = requireString(args, "symbol");
	const file = typeof args.file === "string" ? args.file : null;
	const loaded = loadProject(root);
	let gap: string;
	if (isLoadError(loaded)) {
		gap = `TypeScript sources not loaded (${loaded.error})`;
	} else {
		const site = findSymbol(
			loaded.project,
			symbol,
			file === null ? undefined : resolve(root, file),
		);
		if (site) {
			return {
				symbol: site.name,
				kind: site.kind,
				source: {
					file: projectPath(root, site.file),
					lines: [site.line, site.line],
				},
				signature: site.signature,
				confidence: "high" as const,
				knownGaps: [],
			};
		}
		gap =
			file === null
				? `${symbol} is not declared in the project's TypeScript sources`
				: `${symbol} is not declared in ${projectPath(root, resolve(root, file))}`;
	}
	await indexReady;
	const result: unknown = JSON.parse(await core.search(root, symbol, ""));
	if (!isRecord(result) || !Array.isArray(result.knownGaps)) {
		throw new E_REAM_MCP_NATIVE_MISMATCH([
			"docs.explain: unexpected answer from the native core.",
		]);
	}
	return {
		...result,
		knownGaps: [
			`${gap}: the hits are documentation chunks that mention it`,
			...result.knownGaps,
		],
	};
}

function isImplSite(value: unknown): value is ImplSite {
	return (
		isRecord(value) &&
		typeof value.file === "string" &&
		typeof value.line === "number"
	);
}

/** The native trace answer: `{ sites, truncated }`. */
function parseTrace(json: string): { sites: ImplSite[]; truncated: boolean } {
	const parsed: unknown = JSON.parse(json);
	if (
		!isRecord(parsed) ||
		!Array.isArray(parsed.sites) ||
		typeof parsed.truncated !== "boolean"
	) {
		throw new E_REAM_MCP_NATIVE_MISMATCH([
			"docs.trace: unexpected answer from the native core.",
		]);
	}
	return {
		sites: parsed.sites.filter(isImplSite),
		truncated: parsed.truncated,
	};
}

function isTestSite(site: ImplSite): boolean {
	return site.file.startsWith("tests/") || site.file.includes("/tests/");
}

function handleTrace(root: string, args: Record<string, unknown>) {
	const requirementId = requireString(args, "requirement_id");
	const { sites, truncated } = parseTrace(core.trace(root, requirementId));
	const implementations = sites.filter((s) => !isTestSite(s));
	const tests = sites.filter(isTestSite);
	return {
		requirement: requirementId,
		implementations,
		tests,
		gaps: implementations.length === 0 ? [requirementId] : [],
		// The walk stopped at its file or byte budget: a gap may be a site
		// that was never read.
		truncated,
	};
}

function handleAuditDrift(root: string) {
	const json = core.auditDrift(root);
	const drifted = JSON.parse(json);
	return { drifted };
}

function requireString(args: Record<string, unknown>, key: string): string {
	const v = args[key];
	if (typeof v !== "string" || v.length === 0) {
		throw new E_REAM_MCP_INVALID_ARGUMENT([
			`Missing or empty '${key}' (string required).`,
		]);
	}
	return v;
}
