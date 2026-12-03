// What a live run of a plan has sent, so an interrupted run can be resumed without sending
// anything twice: deployments/<chainId>/.runs/<script>@<sender>.json while the run is
// unfinished, renamed to <script>@<sender>.<time>.json once it completes.
//
// Transactions are matched by unit, position within the unit, and exact {to, data, value}:
// a step that's in the journal is replayed (its receipt reused, or waited for if it was sent
// but not yet mined) instead of being sent again.
//
// A plan whose sender is a Safe isn't sent from here: its transactions are exported for the Safe
// and journaled as "proposed" (with `safe` saying when). They count as sent once the Safe's
// execution is found (`confirmProposed`).

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Address, Hex } from "viem";
import type { Method } from "../deploy.ts";

export type JournalTx = { to: Address | null; data: Hex; value: string };

export type JournalStep = {
	kind: "deploy" | "call";
	tx: JournalTx;
	/** sent in a wallet_sendCalls batch (its id), or "safe": the receipt may cover the whole batch */
	batch?: string;
	gasUsed?: string;
	block?: string;
	// deploy
	address?: Address;
	label?: string;
	version?: number;
	method?: Method;
	salt?: Hex;
} & ({ status: "sent" | "confirmed"; hash: Hex } | { status: "proposed"; hash?: undefined });

export type SentStep = Extract<JournalStep, { status: "sent" | "confirmed" }>;

/** The step, if it was sent (or executed by the Safe); not if it was only proposed. */
export const sentStep = (s: JournalStep | undefined): SentStep | undefined => (s && s.status !== "proposed" ? s : undefined);

/** A batch exported for a Safe, and (once found) the transaction that executed it. */
export type SafeProposal = {
	exportedAt: string;
	/** the block when it was exported: the execution is looked for from here */
	block: string;
	/** the Safe's nonce then (the batch's, unless the Safe has other transactions queued) */
	nonce: number;
	transactions: JournalTx[];
	executed?: { hash: Hex; block: string };
};

type Data = {
	script: string;
	chainId: number;
	sender: Address;
	startedAt: string;
	updatedAt: string;
	units: Record<string, JournalStep[]>;
	safe?: SafeProposal;
};

export const sameTx = (a: JournalTx, b: JournalTx) =>
	(a.to ?? "").toLowerCase() === (b.to ?? "").toLowerCase() && a.data.toLowerCase() === b.data.toLowerCase() && BigInt(a.value || 0) === BigInt(b.value || 0);

const slug = (script: string) => script.replace(/[^\w.-]+/g, "_");

export class Journal {
	private constructor(
		readonly file: string,
		private data: Data,
		/** simulations read the journal but never write it */
		private readonly writable: boolean,
	) {}

	static path(storeDir: string, script: string, sender: Address) {
		return join(storeDir, ".runs", `${slug(script)}@${sender.toLowerCase()}.json`);
	}

	/** The unfinished run of `script` by `sender`, if any; otherwise a new, empty journal (created on first write). */
	static open(storeDir: string, script: string, chainId: number, sender: Address, { writable = false } = {}): Journal {
		const file = Journal.path(storeDir, script, sender);
		let data: Data | undefined;
		if (existsSync(file)) {
			try {
				data = JSON.parse(readFileSync(file, "utf8")) as Data;
			} catch {}
		}
		const now = new Date().toISOString();
		return new Journal(file, data ?? { script, chainId, sender, startedAt: now, updatedAt: now, units: {} }, writable);
	}

	get startedAt() {
		return this.data.startedAt;
	}

	/** Transactions sent (or executed by the Safe), across units; not ones only proposed. */
	get size() {
		return Object.values(this.data.units).reduce((n, s) => n + s.filter((x) => x.status !== "proposed").length, 0);
	}

	/** The batch last exported for the Safe, if any. */
	get safe(): SafeProposal | undefined {
		return this.data.safe;
	}

	/** Exported for the Safe: these steps are proposed (replacing an earlier proposal). */
	propose(steps: { unit: string; index: number; step: JournalStep }[], proposal: SafeProposal) {
		for (const list of Object.values(this.data.units)) {
			const i = list.findIndex((x) => x.status === "proposed");
			if (i >= 0) list.length = i;
		}
		for (const { unit, index, step } of steps) {
			const list = (this.data.units[unit] ??= []);
			list[index] = step;
			list.length = index + 1;
		}
		this.data.safe = proposal;
		this.save();
	}

	/** The Safe executed the proposal in `hash`: its steps are sent and confirmed. */
	confirmProposed(hash: Hex, block: bigint, gasUsed: bigint) {
		let first = true;
		for (const list of Object.values(this.data.units)) {
			list.forEach((x, i) => {
				if (x.status !== "proposed") return;
				list[i] = { ...x, status: "confirmed", hash, batch: "safe", block: block.toString(), gasUsed: first ? gasUsed.toString() : "0" };
				first = false;
			});
		}
		if (this.data.safe) this.data.safe.executed = { hash, block: block.toString() };
		this.save();
	}

	/** The journal's file can be written by this instance (a live run, or recording a batch). */
	static openWritable(storeDir: string, script: string, chainId: number, sender: Address) {
		return Journal.open(storeDir, script, chainId, sender, { writable: true });
	}

	get(unit: string, index: number): JournalStep | undefined {
		return this.data.units[unit]?.[index];
	}

	set(unit: string, index: number, step: JournalStep) {
		const list = (this.data.units[unit] ??= []);
		const old = list[index];
		list[index] = step;
		// a different transaction here: what followed it came from a different run of this unit
		if (!old || !sameTx(old.tx, step.tx)) list.length = index + 1;
		this.save();
	}

	/** Forget a step (and the ones after it in the unit), e.g. when it reverted. */
	drop(unit: string, index: number) {
		const list = this.data.units[unit];
		if (!list || list.length <= index) return;
		list.length = index;
		this.save();
	}

	/** The run completed: keep its journal as history, and start fresh next time. */
	finish() {
		if (!this.writable || !existsSync(this.file)) return;
		const stamp = new Date().toISOString().replace(/[:.]/g, "").replace(/\d{3}Z$/, "Z");
		renameSync(this.file, this.file.replace(/\.json$/, `.${stamp}.json`));
		this.data.units = {};
		this.data.safe = undefined;
	}

	private save() {
		if (!this.writable) return;
		this.data.updatedAt = new Date().toISOString();
		mkdirSync(join(this.file, ".."), { recursive: true });
		const tmp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n");
		renameSync(tmp, this.file);
	}
}
