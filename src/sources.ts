// A contract's source files and NatSpec, from the compiler metadata in its artifact.
// The metadata lists every file the compiler read (the contract's file and everything it
// imports, transitively) with each file's keccak256 as compiled.

import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { keccak256, toBytes } from "viem";
import type { Category, Contract } from "./artifacts.ts";
import { categorize } from "./artifacts.ts";
import type { Project } from "./project.ts";

export type SourceFile = {
	path: string;
	category: Category;
	license?: string;
	/** the contract's own file */
	main: boolean;
	/** readable from the project folder */
	readable: boolean;
	lines?: number;
	/** edited since it was compiled (its keccak256 differs from the metadata's) */
	changed?: boolean;
};

type Doc = { notice?: string; details?: string; params?: Record<string, string>; returns?: Record<string, string> };

/** What the picker shows of a contract's NatSpec: its own, and its constructor's (with @param by name). */
export type Natspec = { title?: string; notice?: string; details?: string; ctor?: Doc };

/** `c`'s NatSpec for the picker, or undefined when it has none. */
export function natspecOf(c: Contract): Natspec | undefined {
	const d = contractDocs(c);
	// own key only: a plain object's "constructor" is Object's
	const ctor = Object.hasOwn(d.methods, "constructor") ? d.methods["constructor"] : undefined;
	const out: Natspec = {};
	if (d.title) out.title = d.title;
	if (d.notice) out.notice = d.notice;
	if (d.details) out.details = d.details;
	if (ctor && (ctor.notice || ctor.details || Object.keys(ctor.params ?? {}).length)) {
		out.ctor = { ...(ctor.notice ? { notice: ctor.notice } : {}), ...(ctor.details ? { details: ctor.details } : {}), ...(ctor.params ? { params: ctor.params } : {}) };
	}
	return Object.keys(out).length ? out : undefined;
}

export type ContractDocs = {
	title?: string;
	notice?: string;
	details?: string;
	author?: string;
	/** by signature, e.g. "deposit(uint256)"; also "constructor" */
	methods: Record<string, Doc>;
	events: Record<string, Doc>;
	errors: Record<string, Doc>;
};

type Metadata = {
	sources?: Record<string, { keccak256?: string; license?: string; content?: string }>;
	output?: {
		userdoc?: { notice?: string; methods?: Record<string, { notice?: string }>; events?: Record<string, { notice?: string }>; errors?: Record<string, { notice?: string }[]> };
		devdoc?: {
			title?: string;
			details?: string;
			author?: string;
			methods?: Record<string, Doc>;
			events?: Record<string, Doc>;
			errors?: Record<string, Doc[]>;
		};
	};
};

function metadata(c: Contract): Metadata {
	try {
		return JSON.parse(c.rawMetadata) as Metadata;
	} catch {
		return {};
	}
}

/** The project-relative path of a metadata source, if it's inside the project (no escaping via .. or symlinks). */
function inside(project: Project, path: string): string | undefined {
	if (isAbsolute(path)) return undefined;
	try {
		const root = realpathSync(project.root);
		const file = realpathSync(resolve(project.root, path));
		const rel = relative(root, file);
		return rel && !rel.startsWith("..") && !isAbsolute(rel) ? file : undefined;
	} catch {
		return undefined;
	}
}

/** Every file compiled for the contract: its own first, then its folder's (src, …), then libraries. */
export function contractSources(project: Project, c: Contract): SourceFile[] {
	const sources = metadata(c).sources ?? { [c.path]: {} };
	const order: Category[] = ["src", "script", "test", "lib", "other"];
	return Object.entries(sources)
		.map(([path, info]): SourceFile => {
			const file = inside(project, path);
			let text: string | undefined;
			try {
				text = file ? readFileSync(file, "utf8") : undefined;
			} catch {}
			return {
				path,
				category: categorize(project, path),
				license: info.license || undefined,
				main: path === c.path,
				readable: text !== undefined,
				lines: text?.split("\n").length,
				changed: text !== undefined && !!info.keccak256 ? keccak256(toBytes(text)) !== info.keccak256 : undefined,
			};
		})
		.sort((a, b) => Number(b.main) - Number(a.main) || order.indexOf(a.category) - order.indexOf(b.category) || a.path.localeCompare(b.path));
}

/** One of the contract's source files, if it was compiled for it and is inside the project. */
export function readSource(project: Project, c: Contract, path: string): string | undefined {
	const sources = metadata(c).sources ?? { [c.path]: {} };
	if (!Object.hasOwn(sources, path)) return undefined;
	const file = inside(project, path);
	try {
		return file ? readFileSync(file, "utf8") : undefined;
	} catch {
		return undefined;
	}
}

/** NatSpec (@title, @notice, @dev, @param, @return) merged from the user and developer docs. */
export function contractDocs(c: Contract): ContractDocs {
	const out = metadata(c).output ?? {};
	const user = out.userdoc ?? {};
	const dev = out.devdoc ?? {};
	const merge = (u: Record<string, { notice?: string }> = {}, d: Record<string, Doc> = {}) => {
		const all: Record<string, Doc> = {};
		for (const k of new Set([...Object.keys(u), ...Object.keys(d)])) all[k] = { ...d[k], notice: u[k]?.notice };
		return all;
	};
	const first = <T>(m?: Record<string, T[]>) => Object.fromEntries(Object.entries(m ?? {}).map(([k, v]) => [k, v[0]!]));
	return {
		title: dev.title,
		notice: user.notice,
		details: dev.details,
		author: dev.author,
		methods: merge(user.methods, dev.methods),
		events: merge(user.events, dev.events),
		errors: merge(first(user.errors), first(dev.errors)),
	};
}
