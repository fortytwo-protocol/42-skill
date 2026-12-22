// Integrator fee passed to 42 Router V2 `swap` (and Lens V2 quotes) on every buy and sell.
//
// The router stores no per-integrator rate: the caller chooses `integrator` and
// `integratorFeeBps` on each swap, and the router sends that share of the trade to
// `integrator`. The fee is taken out of the amount sent in (buy) or the proceeds (sell),
// on top of 42's own protocol fee.
//
// Default: no integrator (zero address, 0 bps), so users pay only 42's protocol fee.
// The router accepts this (checked on BSC, 2026-12-21: RouterInvalidIntegrator only fires for a
// zero address with a fee above 0). An integrator can opt in through .env:
//   INTEGRATOR_ADDRESS  any address; unset or empty = none (zero address)
//   INTEGRATOR_FEE_BPS  whole number, 0..1000 bps (MAX_INTEGRATOR_FEE_BPS = 10%; 10000 bps would be 100%); unset or empty = 0
// A fee above 0 needs a non-zero INTEGRATOR_ADDRESS.

import { getAddress, isAddress, zeroAddress, type Address } from "viem";

export const DEFAULT_INTEGRATOR_ADDRESS: Address = zeroAddress;
export const DEFAULT_INTEGRATOR_FEE_BPS = 0n;
// Router V2 MAXIMUM_INTEGRATOR_FEE_BPS (read on-chain); larger values revert with RouterIntegratorFeeTooHigh
export const MAX_INTEGRATOR_FEE_BPS = 1000n;

export type IntegratorConfig = { integratorAddress: Address; integratorFeeBps: bigint };

export function loadIntegrator(env: Record<string, string | undefined> = process.env): IntegratorConfig {
  const rawAddr = env.INTEGRATOR_ADDRESS?.trim();
  const rawBps = env.INTEGRATOR_FEE_BPS?.trim();

  if (rawAddr && !isAddress(rawAddr)) throw new Error(`INTEGRATOR_ADDRESS is not a valid address: ${rawAddr}`);
  const integratorAddress = rawAddr ? getAddress(rawAddr) : DEFAULT_INTEGRATOR_ADDRESS;

  if (rawBps && !/^\d+$/.test(rawBps)) throw new Error("INTEGRATOR_FEE_BPS must be a whole number of basis points (e.g. 40)");
  const integratorFeeBps = rawBps ? BigInt(rawBps) : DEFAULT_INTEGRATOR_FEE_BPS;
  if (integratorFeeBps > MAX_INTEGRATOR_FEE_BPS) {
    throw new Error(`INTEGRATOR_FEE_BPS ${integratorFeeBps} is above the router maximum of ${MAX_INTEGRATOR_FEE_BPS}`);
  }
  if (integratorAddress === zeroAddress && integratorFeeBps > 0n) {
    throw new Error("INTEGRATOR_FEE_BPS > 0 needs a non-zero INTEGRATOR_ADDRESS (set INTEGRATOR_FEE_BPS=0 to turn the fee off)");
  }
  return { integratorAddress, integratorFeeBps };
}

export function describeIntegrator({ integratorAddress, integratorFeeBps }: IntegratorConfig): string {
  if (integratorFeeBps === 0n && integratorAddress === zeroAddress) return "none";
  return `${integratorAddress} at ${integratorFeeBps} bps (${(Number(integratorFeeBps) / 100).toFixed(2)}%)`;
}
