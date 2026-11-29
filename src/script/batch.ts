// Whether a batch fits in one transaction. A wallet that sends an EIP-5792 batch atomically (an
// EIP-7702 or smart account) runs every call in a single transaction, which has to fit under the
// per-transaction gas cap (EIP-7825: 2^24 on Ethereum since Fusaka) and the block gas limit.
// No Node imports: shared with the browser UI.

import type { Plan } from "./engine.ts";

/** EIP-7825; applied everywhere, since a batch that big is rare and the cost of guessing wrong is a failed batch */
export const TX_GAS_CAP = 2n ** 24n;

/** What one transaction carrying every unsent call would need: their simulated gas plus 10% (the account's own overhead). */
export function batchGas(plan: Plan): bigint {
	const sum = plan.units.reduce((n, u) => n + u.steps.reduce((m, s) => (s.replayed ? m : m + BigInt(s.gas || 0)), 0n), 0n);
	return sum + sum / 10n;
}

/** Why the plan's transactions can't go in one atomic batch here, if they can't. */
export function oversizedBatch(plan: Plan): string | undefined {
	if (!plan.txGasLimit) return undefined;
	const need = batchGas(plan);
	const cap = BigInt(plan.txGasLimit);
	return need > cap ? `~${fmtGas(need)} gas, over the ${fmtGas(cap)} limit for one transaction on ${plan.chain.name}` : undefined;
}

function fmtGas(n: bigint) {
	return n >= 1_000_000n ? `${(Number(n) / 1e6).toFixed(1)}M` : `${Math.round(Number(n) / 1e3)}k`;
}
