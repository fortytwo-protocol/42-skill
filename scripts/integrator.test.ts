import { describe, expect, test } from "bun:test";
import { zeroAddress } from "viem";
import { DEFAULT_INTEGRATOR_ADDRESS, DEFAULT_INTEGRATOR_FEE_BPS, loadIntegrator } from "./integrator.ts";

describe("loadIntegrator", () => {
  test("defaults to Binance's integrator at 40 bps", () => {
    expect(DEFAULT_INTEGRATOR_ADDRESS).toBe("0x75145EbAF0568f22baCE4052bc18422686cE0524");
    expect(DEFAULT_INTEGRATOR_FEE_BPS).toBe(40n);
    expect(loadIntegrator({})).toEqual({ integratorAddress: DEFAULT_INTEGRATOR_ADDRESS, integratorFeeBps: 40n });
  });
  test("empty values (as copied from .env.example) mean default", () => {
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: "", INTEGRATOR_FEE_BPS: " " })).toEqual(loadIntegrator({}));
  });
  test("user can override address and fee", () => {
    const a = "0x1111111111111111111111111111111111111111";
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: a, INTEGRATOR_FEE_BPS: "25" })).toEqual({ integratorAddress: a, integratorFeeBps: 25n });
  });
  test("fee 0 turns it off, including with the zero address", () => {
    expect(loadIntegrator({ INTEGRATOR_FEE_BPS: "0" }).integratorFeeBps).toBe(0n);
    expect(loadIntegrator({ INTEGRATOR_ADDRESS: zeroAddress, INTEGRATOR_FEE_BPS: "0" }).integratorAddress).toBe(zeroAddress);
  });
  test("rejects bad input", () => {
    expect(() => loadIntegrator({ INTEGRATOR_ADDRESS: "0x123" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "91.4" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "-1" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_FEE_BPS: "1001" })).toThrow();
    expect(() => loadIntegrator({ INTEGRATOR_ADDRESS: zeroAddress })).toThrow(); // zero address with default 40 bps
  });
});
