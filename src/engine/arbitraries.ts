// Random weapons, targets and rivens for the property tests, built the way the page builds them.
import fc from "fast-check";
import { defaultTarget, type GroupDraft, type TargetDraft, toEngineTarget } from "../state";
import { GAME, statsOf, type Weapon } from "./data";
import type { Layout } from "./formula";
import { type Pool, poolFor } from "./pool";
import type { Card, Objective, Target } from "./solver";

export interface Case {
  weapon: Weapon;
  pool: Pool;
  draft: TargetDraft;
  target: Target;
  card: Card;
  objective: Objective;
}

/** Up to `n` distinct items of a list. */
const some = <T>(xs: T[], n: number) => fc.shuffledSubarray(xs, { minLength: Math.min(1, xs.length), maxLength: Math.min(n, xs.length) });

const roll = fc.double({ min: 0.9, max: 1.1, noNaN: true });

const groupOf = (wantable: string[], wide: number): fc.Arbitrary<GroupDraft> =>
  fc.oneof(
    some(wantable, wide).map((tags): GroupDraft => ({ tags, tier: "any" })),
    some(wantable, wide).map((tags): GroupDraft => ({ tags, tier: "mid" })),
    some(wantable, wide).map((tags): GroupDraft => ({ tags, tier: "hi" })),
    some(wantable, wide).map((tags): GroupDraft => ({ tags, tier: "max" })),
    fc.tuple(some(wantable, wide), fc.integer({ min: 90, max: 110 })).map(([tags, w]): GroupDraft => ({ tags, tier: "w", w: w / 100 })),
    fc.tuple(some(wantable, wide), fc.integer({ min: 0, max: 250 })).map(([tags, value]): GroupDraft => ({ tags, tier: "value", value })),
  );

/**
 * A weapon, a target for it as the page would send it, and a riven of that weapon. `size` keeps the state space small
 * enough for checks that walk all of it.
 */
export const anyCase = (size: { sets: number; groups: number; wide: number } = { sets: 2, groups: 2, wide: 2 }): fc.Arbitrary<Case> =>
  fc
    .constantFrom(...GAME.weapons)
    .chain((weapon) => {
      const base = poolFor(weapon);
      const wantable = [...base.pos, ...base.spliced];
      const all = statsOf(weapon.cls);
      const draft = fc.record({
        sets: fc.array(fc.array(groupOf(wantable, size.wide), { minLength: 1, maxLength: size.groups }), { minLength: 1, maxLength: size.sets }),
        atLeast: fc.record({ on: fc.boolean(), k: fc.integer({ min: 1, max: 3 }), tier: fc.constantFrom("hi" as const, "mid" as const) }),
        wantNeg: fc.boolean(),
        allowedNeg: fc.subarray(base.neg),
        layouts: fc.subarray(["20", "21", "30", "31"]),
        objective: fc.constantFrom<Objective>("kuva", "cycles"),
      });
      const layout = fc.record({ pos: fc.constantFrom<2 | 3>(2, 3), neg: fc.constantFrom<0 | 1>(0, 1) }) as fc.Arbitrary<Layout>;
      const card = layout.chain((l) =>
        fc
          .record({
            spliced: fc.option(fc.tuple(fc.constantFrom(...all.filter((s) => s.spliced).map((s) => s.tag)), roll), { freq: 4 }),
            pos: fc.shuffledSubarray(base.pos, { minLength: l.pos, maxLength: l.pos }),
            rolls: fc.array(roll, { minLength: 3, maxLength: 3 }),
            neg: fc.tuple(fc.constantFrom(...base.neg), roll),
          })
          .map(({ spliced, pos, rolls, neg }): Card => {
            const kept = spliced ? pos.slice(0, l.pos - 1) : pos;
            return {
              layout: l,
              pos: kept.map((tag, i) => ({ tag, w: rolls[i] })),
              neg: l.neg && !kept.includes(neg[0]) ? { tag: neg[0], w: neg[1] } : null,
              spliced: spliced ? { tag: spliced[0], w: spliced[1] } : null,
            };
          })
          .filter((c) => (c.neg != null) === (l.neg === 1)),
      );
      return fc.tuple(fc.constant(weapon), draft, card);
    })
    .map(([weapon, d, card]) => {
      const draft: TargetDraft = { ...defaultTarget(), ...d, layoutsAuto: d.layouts.length === 0 };
      const target = toEngineTarget(draft, weapon.cls);
      const seen = { pos: [...card.pos.map((t) => t.tag), ...(card.spliced ? [card.spliced.tag] : [])], neg: card.neg ? [card.neg.tag] : [] };
      return target && { weapon, pool: poolFor(weapon, seen), draft, target, card, objective: d.objective };
    })
    .filter((c): c is Case => c != null);
