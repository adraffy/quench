// Which version each imported deployment gets. Shared with the page, which shows it before importing.

/** Where something was deployed on the chain: its block (undefined if nobody knows) and its place in it. */
export type Deployed = { block?: number; txIndex?: number };

export type VersionPlan = { version: number } | { blocked: string };

const order = (a: Deployed, b: Deployed) => (a.block ?? 0) - (b.block ?? 0) || (a.txIndex ?? 0) - (b.txIndex ?? 0);

/**
 * Versions follow the order things were deployed in: a new label starts at v1, and a label with
 * records goes on from its latest. One deployed before that latest record is blocked: a higher
 * version would make old code look like the newest.
 */
export function planVersions(rows: readonly ({ label: string } & Deployed)[], records: readonly ({ label: string; version: number } & Deployed)[]): VersionPlan[] {
	const out: VersionPlan[] = new Array(rows.length);
	const latest = new Map<string, { version: number } & Deployed>();
	for (const r of records) if ((latest.get(r.label)?.version ?? 0) < r.version) latest.set(r.label, r);
	const byAge = rows.map((r, i) => ({ r, i })).sort((a, b) => order(a.r, b.r) || a.i - b.i);
	for (const { r, i } of byAge) {
		const last = latest.get(r.label);
		if (last && (r.block === undefined || order(r, last) < 0)) {
			const why = r.block === undefined ? "it isn't known which was deployed first" : "this was deployed before it";
			out[i] = { blocked: `${r.label} v${last.version} is recorded and ${why}: import it under another label` };
			continue;
		}
		const version = (last?.version ?? 0) + 1;
		out[i] = { version };
		latest.set(r.label, { version, block: r.block, txIndex: r.txIndex });
	}
	return out;
}
