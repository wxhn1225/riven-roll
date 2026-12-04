// What the solver promises for any weapon, target and riven, checked on random ones built the way the page builds them.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { anyCase, type Case } from "./arbitraries";
import { LAYOUTS, W_MAX } from "./formula";
import { type Card, cycleCost, KUVA_UNLOCKED, Solver, type Target } from "./solver";

type Inner = {
  states: { id: number }[];
  actions: ({ kind: "cycle" | "splice"; cost: number; dist: { to: Map<number, number> } }[] | undefined)[];
  best: Int32Array;
};
const inner = (s: Solver) => s as unknown as Inner;

const solved = ({ pool, target, objective, card }: Case, change: Partial<Target> = {}) => {
  const solver = new Solver(pool, { ...target, ...change }, objective);
  const start = solver.solve(card);
  return { solver, start, value: solver.value[start.id] };
};

/** a ≤ b, with room for rounding */
const atMost = (a: number, b: number) => a <= b || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

/**
 * The value of a cycle from a riven worth `v` by the rule "cycle, keep the better one": it is the least, over how many of
 * the best results are kept, of (price + their summed value) / their chance.
 */
function cycleValue(price: number, results: [number, number][]): number {
  const sorted = results.filter(([, p]) => p > 0).sort((a, b) => a[0] - b[0]);
  let best = Number.POSITIVE_INFINITY;
  let sum = 0;
  let chance = 0;
  for (const [v, p] of sorted) {
    if (!Number.isFinite(v)) break;
    sum += p * v;
    chance += p;
    best = Math.min(best, (price + sum) / chance);
  }
  return best;
}

describe("the solved values", () => {
  it("every move's results add up to certainty", () => {
    fc.assert(
      fc.property(anyCase(), (c) => {
        const { solver } = solved(c);
        const dists = new Set(inner(solver).actions.flatMap((acts) => (acts ?? []).map((a) => a.dist)));
        for (const d of dists) {
          const total = [...d.to.values()].reduce((x, y) => x + y, 0);
          expect(Math.abs(total - 1)).toBeLessThan(1e-9);
        }
      }),
      { numRuns: 80 },
    );
  });

  it("satisfy the optimality equation in every state: done is worth 0, otherwise the best move's value", () => {
    fc.assert(
      fc.property(anyCase(), (c) => {
        const { solver } = solved(c);
        const { states, actions, best } = inner(solver);
        // a cycle's value depends on its results only, which many rivens share
        const cycles = new Map<unknown, number>();
        const ofCycle = (a: { cost: number; dist: { to: Map<number, number> } }) => {
          let v = cycles.get(a.dist);
          if (v == null) {
            v = cycleValue(
              a.cost,
              [...a.dist.to].map(([to, p]) => [solver.value[to], p]),
            );
            cycles.set(a.dist, v);
          }
          return v;
        };
        for (const s of states) {
          const acts = actions[s.id];
          if (!acts) continue;
          const v = solver.value[s.id];
          if (solver.isGoal(s as never)) {
            expect(v).toBe(0);
            continue;
          }
          const q = acts.map((a) => (a.kind === "splice" ? [...a.dist.to].reduce((x, [to, p]) => x + p * solver.value[to], 0) : ofCycle(a)));
          const least = Math.min(...q);
          if (!Number.isFinite(least)) expect(v).toBe(Number.POSITIVE_INFINITY);
          else {
            expect(Math.abs(v - least)).toBeLessThanOrEqual(1e-9 * Math.max(1, least));
            expect(Math.abs(q[best[s.id]] - least)).toBeLessThanOrEqual(1e-9 * Math.max(1, least));
          }
        }
      }),
      { numRuns: 80 },
    );
  });
});

describe("a target asked for with less", () => {
  it("costs no more when it accepts more negatives, more layouts, or another alternative", () => {
    fc.assert(
      fc.property(anyCase(), fc.subarray(LAYOUTS, { minLength: 1 }), fc.integer({ min: 0, max: 2 }), (c, extra, how) => {
        // Not for a riven that already has a spliced trait: one that counts for the target keeps its lock, so a looser
        // target can make the plan keep a splice it would otherwise cycle away, at more cost.
        fc.pre(c.card.spliced == null);
        const before = solved(c).value;
        const relaxed: Partial<Target>[] = [
          { allowedNeg: c.pool.neg },
          { layouts: LAYOUTS.filter((l) => c.target.layouts.includes(l) || extra.includes(l)) },
          // the same groups again with every bar at the lowest roll, as one more alternative
          {
            groups: [...c.target.groups, ...c.target.groups.map((g) => ({ tags: g.tags, minW: 0.9 }))],
            sets: [...(c.target.sets ?? [c.target.groups.map((_, i) => i)]), c.target.groups.map((_, i) => c.target.groups.length + i)],
          },
        ];
        expect(atMost(solved(c, relaxed[how]).value, before)).toBe(true);
      }),
      { numRuns: 120 },
    );
  });
});

describe("routes", () => {
  it("recommend one move, worth the riven's value; every other move costs at least as much", () => {
    fc.assert(
      fc.property(anyCase(), (c) => {
        const { solver, value } = solved(c);
        const routes = solver.routes(c.card);
        if (!Number.isFinite(value) || value === 0) return;
        expect(routes.filter((r) => r.optimal)).toHaveLength(1);
        const recommended = routes.find((r) => r.optimal);
        expect(Math.abs((recommended?.expected ?? Number.NaN) - value)).toBeLessThanOrEqual(1e-9 * Math.max(1, value));
        for (const r of routes) {
          expect(atMost(value, r.expected)).toBe(true);
          expect(r.stepChance > 0 && r.stepChance <= 1).toBe(true);
          if (r.outcomes.length) expect(Math.abs(r.outcomes.reduce((x, o) => x + o.prob, 0) - 1)).toBeLessThan(1e-9);
        }
      }),
      { numRuns: 80 },
    );
  });

  it("cost more Kuva, never less, the more cycles the riven has done", () => {
    fc.assert(
      fc.property(anyCase(), fc.integer({ min: 0, max: 9 }), (c, done) => {
        const { solver, value } = solved(c);
        if (!Number.isFinite(value) || value === 0) return;
        const routes = solver.routes(c.card);
        const now = solver.expectedKuvas(c.card, routes, done);
        const later = solver.expectedKuvas(c.card, routes, done + 1);
        routes.forEach((_, i) => {
          expect(atMost(now[i], later[i])).toBe(true);
          // no cycle is cheaper than the first price, nor dearer than a locked one at the full price
          expect(now[i] >= 0).toBe(true);
        });
        // past the discounted cycles a plan for least Kuva costs what it was solved for
        if (c.objective === "kuva") {
          const r = routes.findIndex((x) => x.optimal);
          expect(Math.abs(solver.expectedKuvas(c.card, routes, 9)[r] - value)).toBeLessThanOrEqual(1e-9 * value);
        }
        expect(cycleCost(9, false)).toBe(KUVA_UNLOCKED);
      }),
      { numRuns: 60 },
    );
  });
});

describe("a better roll", () => {
  it("never makes the riven cost more", () => {
    fc.assert(
      fc.property(anyCase(), fc.array(fc.double({ min: 0, max: 0.2, noNaN: true }), { minLength: 4, maxLength: 4 }), (c, up) => {
        const raise = (w: number, i: number) => Math.min(W_MAX, w + up[i]);
        const better: Card = {
          ...c.card,
          pos: c.card.pos.map((t, i) => ({ ...t, w: raise(t.w, i) })),
          neg: c.card.neg && { ...c.card.neg, w: raise(c.card.neg.w, 3) },
          // a spliced trait keeps its roll: one that comes to count for the target keeps its lock, so a better roll
          // there can make the plan keep a splice it would otherwise cycle away, at more cost
          spliced: c.card.spliced,
        };
        expect(atMost(solved({ ...c, card: better }).value, solved(c).value)).toBe(true);
      }),
      { numRuns: 120 },
    );
  });
});
