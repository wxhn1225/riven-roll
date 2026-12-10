// Properties behind the reading fixes: a trait line wrapped onto two lines (ad88e3c, 0eb4d75, d11c97e) and a weapon
// name with one character read wrong (ab19d8a, 80c6fd5, 06d5084), checked over every stat and weapon in the game data.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { CLASSES, GAME, LANGS, type Lang, type RivenClass, type StatDef } from "../engine/data";
import { foldOcr } from "../hant";
import { remapTag } from "../state";
import en_baza from "./fixtures/en_baza.json";
import zh_amanata from "./fixtures/zh_amanata_photo.json";
import { type OcrItem, parseScreen } from "./parse";

const HAN = /[一-鿿]/;
const squash = (s: string) => s.replace(/\s+/g, "").replace(/，/g, ",").toLowerCase();
const squashWeapon = (s: string) => squash(s).replace(/[·・•]/g, "");

/** A trait line as the game prints it, from the stat's own template. */
function line(stat: StatDef, lang: Lang, value: number, curse: boolean): { text: string; shown: number } {
  const body = stat.fmt === "mult" ? `x${value.toFixed(2)}` : `${curse ? "-" : "+"}${Number.isInteger(value) ? value : value.toFixed(1)}`;
  const shown = stat.fmt === "mult" ? Number(value.toFixed(2)) : (curse ? -1 : 1) * Number(value.toFixed(1));
  return { text: stat.template[lang].replace(/\|val\||\|STAT1\|/, body), shown };
}

/** How wide a line is on the card: a Chinese or full-width character takes two places. */
const width = (s: string) => [...s].reduce((a, c) => a + (c.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);

/** Places a line can wrap: at a space, or between two characters where one is Chinese; never inside the value. */
function wrapPoints(text: string): number[] {
  const value = /[+\-x]\d+(?:\.\d+)?[%s]?/.exec(text);
  const [from, to] = value ? [value.index, value.index + value[0].length] : [0, 0];
  const out: number[] = [];
  for (let i = 1; i < text.length; i++) {
    if (i > from && i < to) continue;
    const [a, b] = [text[i - 1], text[i]];
    if ((a === " " || b === " " || HAN.test(a) || HAN.test(b)) && text.slice(0, i).trim() && text.slice(i).trim()) out.push(i);
  }
  return out;
}

// en_baza holds a trait wrapped onto two lines ("θ +257.4% Weak Point" / "Damage"): its geometry carries the lines tried
const UPPER = "θ +257.4% Weak Point";
const LOWER = "Damage";
const screen = (upper: string, lower: string | null) =>
  parseScreen(
    en_baza.items.flatMap((i): OcrItem[] => (i.text === UPPER ? [{ ...i, text: upper }] : i.text === LOWER ? (lower == null ? [] : [{ ...i, text: lower }]) : [i])),
    en_baza.width,
  );
/** what the page keeps of the third trait read: the weapon class's stat, its number and sign, and the lock */
const third = (cls: RivenClass, s: ReturnType<typeof parseScreen>) => {
  const t = s.cards[0]?.traits[2];
  return t && { tag: remapTag(cls, t.tag), shown: t.shown, curse: t.curse, locked: t.locked };
};

const stats = CLASSES.flatMap((cls) => GAME.classes[cls].stats.map((stat) => ({ cls, stat })));

describe("a trait line wrapped onto a second line", () => {
  it("reads the same as the line whole, wherever it wraps", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...stats),
        fc.constantFrom(...LANGS),
        fc.integer({ min: 1, max: 3000 }),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 20, max: 26 }),
        ({ cls, stat }, lang, n, curse, lock, room) => {
          const value = stat.fmt === "mult" ? 0.5 + (n % 150) / 100 : n / 10;
          const { text } = line(stat, lang, value, curse && stat.fmt !== "mult");
          const mark = lock ? "θ " : "";
          const whole = `${mark}${text}`;
          // The card wraps a line that does not fit at the last place it can, as text does. A line holds 20 to 26
          // places: en_baza fits "θ +257.4% Weak Point" and not "θ +257.4% Weak Point Damage". The lock is an icon
          // drawn in front of the line, never a line of its own.
          const cut = wrapPoints(whole)
            .filter((i) => i > mark.length && width(whole.slice(0, i).trimEnd()) <= room)
            .at(-1);
          fc.pre(width(whole) > room && cut != null && width(whole.slice(cut).trim()) <= room);
          expect(third(cls, screen(whole.slice(0, cut).trim(), whole.slice(cut).trim()))).toEqual(third(cls, screen(whole, null)));
        },
      ),
      { numRuns: 400, maxSkipsPerRun: 1000 },
    );
  });

  it("reads every stat whole with its value, sign and lock", () => {
    fc.assert(
      fc.property(fc.constantFrom(...stats), fc.constantFrom(...LANGS), fc.integer({ min: 1, max: 3000 }), fc.boolean(), fc.boolean(), ({ cls, stat }, lang, n, curse, lock) => {
        const value = stat.fmt === "mult" ? 0.5 + (n % 150) / 100 : n / 10;
        const { text, shown } = line(stat, lang, value, curse && stat.fmt !== "mult");
        const read = third(cls, screen(`${lock ? "θ " : ""}${text}`, null));
        // stats of one class can share a name (two faction damages): the reading must be one of the same name
        const sameName = GAME.classes[cls].stats.filter((s) => squash(s.name[lang]) === squash(stat.name[lang])).map((s) => s.tag);
        expect(read && sameName.includes(read.tag as string)).toBe(true);
        expect(read?.shown).toBe(shown);
        expect(read?.locked).toBe(lock);
      }),
      { numRuns: 400 },
    );
  });
});

// zh_amanata: a riven card whose title the tests replace ("天雍刀Acrg-": the weapon's name, then the riven's own)
const titled = (text: string) =>
  parseScreen(
    zh_amanata.items.flatMap((i) => (i.text === "天雍刀Acrg-" ? [{ ...i, text }] : i.text === "loctitox" ? [] : [i])),
    zh_amanata.width,
  ).weaponId;

/** every weapon name as the reader compares it: squashed without middle dots, 繁中 written as 简中 */
const names = GAME.weapons.flatMap((w) => LANGS.map((lang) => ({ id: w.id, name: foldOcr(squashWeapon(w.name[lang])) })));

/** Another weapon this title could be: its name starts the title, or does but for one Chinese character. */
function rival(title: string, id: string): boolean {
  const t = foldOcr(squashWeapon(title));
  return names.some(({ id: other, name }) => {
    if (other === id || name.length > t.length) return false;
    let off = 0;
    let han = true;
    for (let i = 0; i < name.length; i++)
      if (name[i] !== t[i]) {
        off++;
        han &&= HAN.test(name[i]) && HAN.test(t[i]);
      }
    if (off === 0) return name.length >= 2 || HAN.test(name);
    return off === 1 && han && (name.length >= 3 || (name.length === 2 && /[a-z]/.test(t[2] ?? "")));
  });
}

describe("a weapon name with one character read wrong", () => {
  // every Chinese weapon name long enough to be told apart with a character wrong (two characters only before the
  // riven's own Latin name)
  const chinese = GAME.weapons.flatMap((w) =>
    (["zh", "cn", "tc"] as const).flatMap((lang) => {
      const name = squashWeapon(w.name[lang]);
      return name.length >= 2 && [...name].every((c) => HAN.test(c)) ? [{ id: w.id, name }] : [];
    }),
  );
  const used = [...new Set(chinese.flatMap(({ name }) => [...name]))];

  it("still names the weapon when no other weapon is as close", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...chinese),
        fc.nat(),
        fc.oneof(
          fc.constantFrom(...used),
          fc.integer({ min: 0x4e00, max: 0x9fa5 }).map((c) => String.fromCharCode(c)),
        ),
        ({ id, name }, at, c) => {
          const i = at % name.length;
          const misread = name.slice(0, i) + c + name.slice(i + 1);
          const title = `${misread}Acrg-`;
          fc.pre(c !== name[i] && !rival(title, id));
          expect(titled(title)).toBe(id);
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("any text the reader returns", () => {
  it("is read without failing, into cards whose traits are stats of the game", () => {
    const bits = ["+", "-", "x", "%", "θ", " ", "1", "4", "4.5", "1,49", "暴击", "伤害", "剩余赤毒", "段位", "MR", "Damage", "Critical", "Chance", "射擊", "裂罅", "Acrg-"];
    const known = new Set(CLASSES.flatMap((c) => GAME.classes[c].stats.map((s) => s.tag)));
    const item = fc.record({
      text: fc.oneof(
        fc.string({ maxLength: 30 }),
        fc.array(fc.constantFrom(...bits), { maxLength: 8 }).map((b) => b.join("")),
      ),
      box: fc.record({ x: fc.integer({ min: -50, max: 2000 }), y: fc.integer({ min: -50, max: 1200 }), w: fc.integer({ min: 0, max: 600 }), h: fc.integer({ min: 0, max: 80 }) }),
      conf: fc.double({ min: 0, max: 1, noNaN: true }),
    });
    fc.assert(
      fc.property(fc.array(item, { maxLength: 40 }), fc.integer({ min: 1, max: 4000 }), (items, w) => {
        const s = parseScreen(items, w);
        for (const card of s.cards) for (const t of card.traits) expect(known.has(t.tag)).toBe(true);
      }),
      { numRuns: 1000 },
    );
  });
});
