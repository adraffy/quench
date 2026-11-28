// Deployments whose transaction was sent but not yet recorded, saved to disk so that quitting
// quench mid-confirmation doesn't lose them: deployments/<chainId>/.pending/<id>.json.
// The file holds everything needed to record it later, including the contract as compiled
// when it was signed (the project may be rebuilt before it's finished).

import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Hex } from "viem";
import type { Contract } from "./artifacts.ts";
import type { Prepared } from "./deploy.ts";
import { toJSON } from "./json.ts";

export type SavedPending = {
	prepared: Prepared;
	txHash: Hex;
	/** verifiers to run once recorded */
	verify: string[];
	submittedAt: number;
};

export const pendingDir = (storeDir: string) => join(storeDir, ".pending");

/** The parts of a contract that recording a deployment needs. */
function slimContract(c: Contract): Contract {
	const { id, fqn, name, path, category, deployable, abi, ctor, bytecode, deployedBytecode, selectors, compiler, rawMetadata, artifactFile, mtime } = c;
	return { id, fqn, name, path, category, deployable, abi, ctor, bytecode, deployedBytecode, selectors, compiler, rawMetadata, artifactFile, mtime };
}

export function savePending(storeDir: string, s: SavedPending) {
	const dir = pendingDir(storeDir);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, `${s.prepared.id}.json`);
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, toJSON({ ...s, prepared: { ...s.prepared, contract: slimContract(s.prepared.contract) } }, 2) + "\n");
	renameSync(tmp, file);
}

export function removePending(storeDir: string, id: string) {
	rmSync(join(pendingDir(storeDir), `${id}.json`), { force: true });
}

/** Saved pending deployments (unreadable files are skipped). */
export function loadPending(storeDir: string): SavedPending[] {
	const dir = pendingDir(storeDir);
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out: SavedPending[] = [];
	for (const n of names) {
		try {
			const s = JSON.parse(readFileSync(join(dir, n), "utf8")) as SavedPending;
			s.prepared.tx.value = BigInt(s.prepared.tx.value as unknown as string);
			out.push(s);
		} catch {}
	}
	return out.sort((a, b) => a.submittedAt - b.submittedAt);
}
