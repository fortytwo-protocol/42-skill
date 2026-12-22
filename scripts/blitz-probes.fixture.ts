import type { BlitzTiming } from "./lib/blitz-auto.ts";

export function probes(round: BlitzTiming, rise = Infinity) {
  const { tradingStart, tradingEnd, raceEnd } = round;
  const base = 10n ** 17n;
  const premium = 152n * 10n ** 15n;
  return [
    { t: tradingStart - 1, price: base },
    ...Array.from({ length: tradingEnd - tradingStart }, (_, i) =>
      ({ t: tradingStart + i, price: i < rise ? base : premium })),
    { t: raceEnd - 1, price: premium },
  ];
}
