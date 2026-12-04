// What reading a shown value back into a roll rests on, checked for every stat of every class, layout and rank; and the
// highest-value target (a9c9ee6) and the compared riven's negative (e241cf8).
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { defaultTarget, groupBar } from "../state";
import { anyCase } from "./arbitraries";
import { CLASSES, GAME, type RivenClass, type StatDef, weaponById } from "./data";
import { whyUnreachable } from "./diagnose";
import { displayNumber, LAYOUTS, type Layout, minimumQualityForDisplay, qualityFromDisplay, rawValue, W_MAX, W_MIN } from "./formula";
import { Planner } from "./planner";
import { poolFor } from "./pool";
import { Solver, type Target } from "./solver";

const traits = CLASSES.flatMap((cls) =>
  GAME.classes[cls].stats.flatMap((stat) => [...(stat.buff ? [{ cls, stat, curse: false }] : []), ...(stat.curse && !stat.spliced ? [{ cls, stat, curse: true }] : [])]),
);
const anyTrait = fc.constantFrom(...traits);
const anyLayout = (curse: boolean) => fc.constantFrom(...LAYOUTS.filter((l) => !curse || l.neg === 1));
const anyRoll = fc.double({ min: W_MIN, max: W_MAX, noNaN: true });
const shownAt = (stat: StatDef, layout: Layout, curse: boolean, w: number, rank?: number) => displayNumber(stat, rawValue(stat, layout, curse, w, rank));
/** +1 when a better roll shows a higher number, -1 when it shows a lower one (recoil, a negative) */
const direction = (stat: StatDef, layout: Layout, curse: boolean) => Math.sign(shownAt(stat, layout, curse, W_MAX) - shownAt(stat, layout, curse, W_MIN));

describe("the number the game shows", () => {
  it("moves one way only as the roll grows", () => {
    fc.assert(
      fc.property(
        anyTrait.chain((t) => fc.tuple(fc.constant(t), anyLayout(t.curse), anyRoll, anyRoll, fc.integer({ min: 0, max: 8 }))),
        ([{ stat, curse }, layout, a, b, rank]) => {
          const [lo, hi] = a <= b ? [a, b] : [b, a];
          const d = direction(stat, layout, curse);
          expect(d * shownAt(stat, layout, curse, lo, rank)).toBeLessThanOrEqual(d * shownAt(stat, layout, curse, hi, rank));
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("reads back as a range of rolls holding the roll that showed it", () => {
    fc.assert(
      fc.property(
        anyTrait.chain((t) => fc.tuple(fc.constant(t), anyLayout(t.curse), anyRoll)),
        ([{ stat, curse }, layout, w]) => {
          const shown = shownAt(stat, layout, curse, w);
          const q = qualityFromDisplay(stat, layout, curse, shown);
          expect(q.valid).toBe(true);
          expect(q.lo).toBeLessThanOrEqual(w + 1e-12);
          expect(w).toBeLessThanOrEqual(q.hi + 1e-12);
          // the roll it reads shows the same number
          expect(shownAt(stat, layout, curse, q.w)).toBe(shown);
        },
      ),
      { numRuns: 3000 },
    );
  });

  it("is reached first by a roll no higher than any roll that shows it", () => {
    fc.assert(
      fc.property(
        anyTrait.filter((t) => !t.curse).chain((t) => fc.tuple(fc.constant(t), anyLayout(false), anyRoll)),
        ([{ stat }, layout, w]) => {
          const shown = shownAt(stat, layout, false, w);
          const first = minimumQualityForDisplay(stat, layout, false, shown);
          expect(first).toBeLessThanOrEqual(w + 1e-12);
          expect(shownAt(stat, layout, false, first)).toBe(shown);
        },
      ),
      { numRuns: 3000 },
    );
  });
});

describe("a target for the highest value a stat shows", () => {
  const draft = defaultTarget();
  // every stat a riven can roll as a positive, in every layout: finitely many, so all of them
  const all = traits.filter((t) => !t.curse).flatMap(({ cls, stat }) => LAYOUTS.map((layout) => ({ cls: cls as RivenClass, stat, layout })));

  it("asks for the lowest roll that shows that value, which in most layouts is below 1.10", () => {
    let below = 0;
    for (const { cls, stat, layout } of all) {
      const bar = groupBar(cls, draft, { tags: [stat.tag], tier: "max" }, stat.tag, layout);
      const top = shownAt(stat, layout, false, W_MAX);
      expect(bar).toBeLessThanOrEqual(W_MAX);
      expect(shownAt(stat, layout, false, bar)).toBe(top);
      if (bar > W_MIN) expect(shownAt(stat, layout, false, bar - 1e-12)).not.toBe(top);
      if (bar < W_MAX) below++;
    }
    expect(below / all.length).toBeGreaterThan(0.9);
  });

  it("can be planned exactly when a roll below 1.10 shows it; otherwise the page says only the exact top would do", () => {
    // a Braton riven with two stats it does not want, and a negative the target takes
    const weapon = weaponById(GAME.weapons.find((w) => w.name.en === "Braton")?.id ?? "");
    if (!weapon) throw new Error("missing Braton");
    const pool = poolFor(weapon);
    fc.assert(
      fc.property(fc.constantFrom(...pool.pos), fc.constantFrom(...LAYOUTS), (tag, layout) => {
        const stat = GAME.classes[weapon.cls].stats.find((s) => s.tag === tag) as StatDef;
        const bar = groupBar(weapon.cls, draft, { tags: [tag], tier: "max" }, tag, layout);
        const target: Target = { groups: [{ tags: [tag], minW: bar, minWBy: { [tag]: { [`${layout.pos}${layout.neg}`]: bar } } }], layouts: [layout], allowedNeg: pool.neg };
        const others = pool.pos.filter((t) => t !== tag).slice(0, 2);
        const card = { layout: { pos: 2, neg: 0 } as Layout, pos: others.map((t) => ({ tag: t, w: 1 })), neg: null, spliced: null };
        const solver = new Solver(pool, target, "cycles");
        const start = solver.solve(card);
        const value = solver.value[start.id];
        expect(Number.isFinite(value)).toBe(bar < W_MAX);
        if (bar >= W_MAX) expect(whyUnreachable(card, target, pool)).toEqual({ kind: "exactMax", tags: [tag] });
        expect(stat.tag).toBe(tag);
      }),
      { numRuns: 120 },
    );
  });
});

describe("a compared riven held back only by its negative", () => {
  it("is named exactly when accepting that negative would finish it", () => {
    fc.assert(
      fc.property(anyCase({ sets: 1, groups: 3, wide: 1 }), (c) => {
        const ask = (target: Target) =>
          new Planner(() => 0.5).plan({ id: 1, weaponId: c.weapon.id, card: c.card, compare: [c.card], target, objective: c.objective, cyclesDone: 0, budget: null, runs: 4 });
        const plan = ask(c.target);
        if (!plan.ok || !c.card.neg) return;
        const neg = c.card.neg.tag;
        const accepting = ask({ ...c.target, allowedNeg: [...c.target.allowedNeg, neg] });
        if (!accepting.ok) return;
        const wanted = c.target.groups.some((g) => g.tags.includes(neg));
        const finishes = plan.compareValues[0] > 0 && accepting.compareValues[0] === 0;
        expect(plan.compareNeg[0]).toBe(finishes && !wanted ? neg : null);
      }),
      { numRuns: 120 },
    );
  });
});
