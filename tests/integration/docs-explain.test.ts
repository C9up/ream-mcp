/**
 * `docs.explain` (bug 032): the corpus holds no code chunks, so a symbol
 * ts-morph does not find falls back to a plain docs search that says why,
 * and `file` narrows the declaration lookup instead of feeding an empty
 * `Code`-restricted search.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { E_REAM_MCP_INVALID_ARGUMENT } from "../../src/errors.js";
import { dispatchDocs } from "../../src/tools/docs.js";
import { startStartupReindex } from "../../src/util/startup-reindex.js";
import { removeIndexedProject } from "../test-utils.js";

let root: string;
const savedRoot = process.env.REAM_PROJECT_ROOT;

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "ream-mcp-explain-"));
	mkdirSync(join(root, "app"));
	mkdirSync(join(root, "docs"));
	writeFileSync(
		join(root, "package.json"),
		JSON.stringify({ name: "app", dependencies: { "@c9up/ream": "*" } }),
	);
	writeFileSync(
		join(root, "tsconfig.json"),
		JSON.stringify({ include: ["app/**/*.ts"] }),
	);
	writeFileSync(
		join(root, "app", "greet.ts"),
		"export function greet(): string {\n\treturn 'hi';\n}\n",
	);
	writeFileSync(join(root, "app", "other.ts"), "export const other = 1;\n");
	writeFileSync(join(root, "docs", "a.md"), "## Intro\n\nhello world\n");
	process.env.REAM_PROJECT_ROOT = root;
	startStartupReindex();
});

afterAll(() => {
	if (savedRoot === undefined) delete process.env.REAM_PROJECT_ROOT;
	else process.env.REAM_PROJECT_ROOT = savedRoot;
	removeIndexedProject(root);
});

function files(result: unknown): string[] {
	if (
		typeof result !== "object" ||
		result === null ||
		!("hits" in result) ||
		!Array.isArray(result.hits)
	) {
		throw new Error("no hits in the answer");
	}
	return result.hits.map(
		(hit: { source: { file: string } }) => hit.source.file,
	);
}

describe("docs.explain", () => {
	it("answers a declared symbol with its declaration", async () => {
		const result = await dispatchDocs(root, "docs.explain", {
			symbol: "greet",
		});
		expect(result).toMatchObject({
			symbol: "greet",
			kind: "function",
			source: { file: "app/greet.ts" },
			confidence: "high",
		});
	});

	it("falls back to a docs search, with a gap, for an undeclared symbol", async () => {
		const result = await dispatchDocs(root, "docs.explain", {
			symbol: "hello",
		});
		expect(files(result)).toEqual(["docs/a.md"]);
		expect(result).toMatchObject({
			knownGaps: expect.arrayContaining([
				"hello is not declared in the project's TypeScript sources: the hits are documentation chunks that mention it",
			]),
		});
	});

	it("looks the symbol up in `file` only", async () => {
		await expect(
			dispatchDocs(root, "docs.explain", {
				symbol: "greet",
				file: "app/greet.ts",
			}),
		).resolves.toMatchObject({ source: { file: "app/greet.ts" } });
		const elsewhere = await dispatchDocs(root, "docs.explain", {
			symbol: "greet",
			file: "app/other.ts",
		});
		expect(elsewhere).not.toHaveProperty("signature");
		expect(elsewhere).toMatchObject({
			knownGaps: expect.arrayContaining([
				"greet is not declared in app/other.ts: the hits are documentation chunks that mention it",
			]),
		});
	});

	it("refuses `file` without `symbol`", async () => {
		await expect(
			dispatchDocs(root, "docs.explain", { file: "docs/a.md" }),
		).rejects.toBeInstanceOf(E_REAM_MCP_INVALID_ARGUMENT);
	});
});
