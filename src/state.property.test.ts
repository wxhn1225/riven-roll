// What the page's session and card editor promise for any input: a saved session read back, a riven typed in, the
// counts kept as cycles are recorded, and text read as a target.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLASSES, GAME, type RivenClass } from "./engine/data";
import { displayNumber, LAYOUTS, rawValue } from "./engine/formula";
import { poolFor } from "./engine/pool";
import { readTarget } from "./quick";
import { afterKeep, afterMissed, type CardDraft, cardProblem, defaultSession, demoSession, repairSession, type Session, toEngineCard, withCounted } from "./state";

/** a saved session as the page writes it, read back as it reads it */
const saved = (s: Session) => repairSession(JSON.parse(JSON.stringify({ ...s, version: 2 })));

const anyClass = fc.constantFrom(...CLASSES);

/** A riven being filled in: stats of its class (now and then one of another), numbers it can show, and some it cannot. */
const anyCard = (cls: RivenClass): fc.Arbitrary<CardDraft> => {
  const stats = GAME.classes[cls].stats;
  const tags = [...stats.map((s) => s.tag), "WeaponNotAStat"];
  const trait = (curse: boolean) =>
    fc.record({
      tag: fc.constantFrom(...tags),
      w: fc.double({ min: 0.85, max: 1.15, noNaN: true }),
      odd: fc.option(fc.oneof(fc.double({ min: -500, max: 500, noNaN: true }), fc.constant(Number.NaN)), { freq: 5 }),
      blank: fc.boolean().map((b) => b && Math.random() < 0.1),
      curse: fc.constant(curse),
    });
  return fc
    .record({
      pos: fc.array(trait(false), { minLength: 0, maxLength: 4 }),
      neg: fc.option(trait(true)),
      cycles: fc.oneof(fc.nat(500), fc.constantFrom(-1, 1.5)),
    })
    .map(({ pos, neg, cycles }) => {
      const layout = { pos: pos.length === 3 ? 3 : 2, neg: neg ? 1 : 0 } as const;
      const shown = (t: { tag: string; w: number; odd: number | null; curse: boolean }) => {
        const stat = stats.find((s) => s.tag === t.tag);
        if (t.odd != null || !stat) return t.odd ?? 1;
        const v = displayNumber(stat, rawValue(stat, layout, t.curse && layout.neg === 1, t.w));
        return Number.isFinite(v) ? v : 1;
      };
      return {
        pos: pos.map((t) => ({ tag: t.blank ? "" : t.tag, shown: shown(t) })),
        neg: neg ? { tag: neg.tag, shown: shown(neg) } : null,
        cycles,
      };
    });
};

describe("a saved session", () => {
  it("reads back as a session from anything stored under its name, and reads back the same when saved again", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.jsonValue(),
          fc.constant(demoSession("en")).map((s) => JSON.parse(JSON.stringify(s))),
        ),
        (stored) => {
          const once = repairSession(stored);
          expect(saved(once)).toEqual(once);
        },
      ),
      { numRuns: 500 },
    );
  });

  it("reads back as it was saved", () => {
    fc.assert(
      fc.property(fc.constantFrom(...(["zh", "cn", "tc", "en"] as const)), (lang) => {
        const demo = demoSession(lang);
        expect(saved(demo)).toEqual(demo);
        expect(saved(defaultSession())).toEqual(defaultSession());
      }),
    );
  });
});

describe("a riven typed in", () => {
  it("is planned exactly when the editor finds nothing wrong with it", () => {
    fc.assert(
      fc.property(
        anyClass.chain((cls) => fc.tuple(fc.constant(cls), anyCard(cls))),
        ([cls, card]) => {
          expect(cardProblem(cls, card) == null).toBe(toEngineCard(cls, card) != null);
        },
      ),
      { numRuns: 2000 },
    );
  });

  it("is read with a layout the game has", () => {
    fc.assert(
      fc.property(
        anyClass.chain((cls) => fc.tuple(fc.constant(cls), anyCard(cls))),
        ([cls, card]) => {
          const engine = toEngineCard(cls, card);
          if (!engine) return;
          expect(LAYOUTS.some((l) => l.pos === engine.layout.pos && l.neg === engine.layout.neg)).toBe(true);
          expect(engine.pos.length + (engine.spliced ? 1 : 0)).toBe(engine.layout.pos);
          expect(engine.neg != null).toBe(engine.layout.neg === 1);
        },
      ),
      { numRuns: 2000 },
    );
  });
});

describe("cycles recorded", () => {
  const anyCompare = fc.record({
    ids: fc.uniqueArray(
      fc.oneof(
        fc.nat(300).map((n) => `cycle:${n}`),
        fc.string({ unit: fc.constantFrom(..."0123456789abcdef"), minLength: 8, maxLength: 8 }),
      ),
      { minLength: 1, maxLength: 2 },
    ),
    cycles: fc.tuple(fc.option(fc.nat(300)), fc.option(fc.nat(300))),
    locked: fc.boolean(),
    kuvaShown: fc.boolean(),
  });
  const anyStep = fc.oneof(
    fc.record({ kind: fc.constant("missed" as const), price: fc.nat(7000) }),
    fc.record({ kind: fc.constant("keep" as const), compare: anyCompare, which: fc.constantFrom<0 | 1>(0, 1) }),
  );

  it("never take the count back, count one comparison once, and keep at most 40 names", () => {
    fc.assert(
      fc.property(fc.array(anyStep, { maxLength: 30 }), (steps) => {
        let s = demoSession("zh");
        for (const step of steps) {
          const before = s;
          if (step.kind === "missed") s = afterMissed(s, step.price);
          else {
            s = afterKeep(s, step.compare, step.which, (cycles) => ({ ...s.card, cycles }));
            // the same comparison again changes no count
            const again = afterKeep(s, step.compare, step.which, (cycles) => ({ ...s.card, cycles }));
            expect([again.card.cycles, again.total, again.kuva]).toEqual([s.card.cycles, s.total, s.kuva]);
          }
          expect(s.card.cycles).toBeGreaterThanOrEqual(before.card.cycles);
          expect(s.total.cycles - before.total.cycles).toBeLessThanOrEqual(1);
          expect(s.kuva == null || s.kuva >= 0).toBe(true);
          expect(s.counted.length).toBeLessThanOrEqual(40);
          expect(new Set(s.counted).size).toBe(s.counted.length);
        }
      }),
      { numRuns: 500 },
    );
  });

  it("keep the newest names, each once", () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 3 }), { maxLength: 60 }), fc.uniqueArray(fc.string({ maxLength: 3 }), { maxLength: 5 }), (counted, ids) => {
        const kept = withCounted([...new Set(counted)], ids);
        expect(kept.slice(kept.length - Math.min(ids.length, 40))).toEqual(ids.slice(-40));
        expect(kept.length).toBeLessThanOrEqual(40);
        expect(new Set(kept).size).toBe(kept.length);
      }),
    );
  });
});

describe("a target typed as text", () => {
  it("never fails on any text, and only names stats the weapon can have", () => {
    const words = ["暴击", "暴伤", "多重", "伤害", "腐蚀", "病毒", "或", "负", "任意", "3+1", "2+0", "110", "x1.5", "crit", "multishot", "neg", "any", ",", " ", "高", "中"];
    fc.assert(
      fc.property(
        fc.constantFrom(...GAME.weapons),
        fc.oneof(
          fc.string(),
          fc.array(fc.constantFrom(...words), { maxLength: 12 }).map((w) => w.join(" ")),
        ),
        (weapon, text) => {
          const pool = poolFor(weapon);
          const read = readTarget(text, weapon.cls, pool);
          const wantable = new Set([...pool.pos, ...pool.spliced]);
          for (const g of read.sets.flat()) for (const tag of g.tags) expect(wantable.has(tag)).toBe(true);
        },
      ),
      { numRuns: 1000 },
    );
  });
});
