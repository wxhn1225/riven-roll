// Properties behind the reader's fixes: screenshots chosen one after another (616dabe), and its files downloaded in
// parts, fetched again when they fail and kept between visits (2848cca, f3c9998, d7f31d5, d600bf5, 986f37c).
import fc from "fast-check";
import { afterEach, expect, it, vi } from "vitest";

type FileKey = "wasm" | "detection" | "recognition" | "dictionary";
declare const __READER_PARTS__: Record<FileKey, [string, number][]>;

const PARTS = (Object.entries(__READER_PARTS__) as [FileKey, [string, number][]][]).flatMap(([key, list]) =>
  list.map(([name, size]) => ({ key, url: new URL(import.meta.env.BASE_URL + name, "https://example.test").href, size })),
);
const partAt = (url: unknown) => PARTS.find((part) => part.url === String(url)) as (typeof PARTS)[number];
/** every byte of a part says which part it is */
const bytesOf = (part: (typeof PARTS)[number], size = part.size) => new Uint8Array(size).fill(PARTS.indexOf(part) + 1);

const mocks = vi.hoisted(() => ({ initialize: vi.fn(), destroy: vi.fn(), recognize: vi.fn(), options: vi.fn(), env: { wasm: {} as Record<string, unknown> } }));
vi.mock("onnxruntime-web", () => ({ env: mocks.env }));
vi.mock("ppu-paddle-ocr/web", () => ({
  PaddleOcrService: class {
    initialize = mocks.initialize;
    destroy = mocks.destroy;
    recognize = mocks.recognize;
    constructor(options: unknown) {
      mocks.options(options);
    }
  },
}));

type Posted = { id?: number; ok?: boolean; error?: string; model?: { phase: string } };
type Scope = { onmessage: (event: { data: unknown }) => Promise<void> | void; postMessage: ReturnType<typeof vi.fn> };

/** A worker as a page starts it: a fresh copy of the script, with what the browser has kept in `store`. */
async function start(store?: Map<string, ArrayBuffer>, fetchPart = async (url: string) => new Response(bytesOf(partAt(url)))) {
  vi.resetModules();
  vi.resetAllMocks();
  mocks.initialize.mockResolvedValue(undefined);
  mocks.destroy.mockResolvedValue(undefined);
  mocks.recognize.mockResolvedValue({ results: [] });
  mocks.env.wasm = {};
  vi.stubGlobal("self", { onmessage: () => {}, postMessage: vi.fn(), location: { origin: "https://example.test" }, crossOriginIsolated: false });
  vi.stubGlobal("navigator", { hardwareConcurrency: 4 });
  vi.stubGlobal("fetch", vi.fn(fetchPart));
  vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue({ width: 1920, height: 1080, close: () => {} }));
  vi.stubGlobal(
    "OffscreenCanvas",
    class {
      getContext() {
        return { drawImage: () => {} };
      }
    },
  );
  if (store) {
    const cache = {
      keys: async () => [...store.keys()].map((url) => new Request(url)),
      match: async (url: string) => (store.has(url) ? new Response(store.get(url)) : undefined),
      put: async (url: string, response: Response) => void store.set(url, await response.arrayBuffer()),
      delete: async (request: Request | string) => store.delete(typeof request === "string" ? request : request.url),
    };
    vi.stubGlobal("caches", { open: async () => cache });
  }
  await import("./ocr.worker");
  const scope = globalThis.self as unknown as Scope;
  const posted = () => scope.postMessage.mock.calls.map(([m]) => m as Posted);
  return { scope, posted, ready: () => posted().some((m) => m.model?.phase === "ready") };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("answers every screenshot once, reads the last one chosen, and never answers an older one after a newer one", async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 6 }).chain((n) =>
        fc.tuple(
          fc.shuffledSubarray(
            Array.from({ length: n }, (_, i) => i + 1),
            { minLength: n, maxLength: n },
          ),
          fc.array(fc.boolean(), { minLength: n, maxLength: 4 * n }),
        ),
      ),
      async ([arrivals, steps]) => {
        const { scope, posted, ready } = await start();
        await scope.onmessage({ data: { warm: true } });
        await vi.waitFor(() => expect(ready()).toBe(true));
        // each reading waits until the test lets it finish; count how many run at once
        const waiting: (() => void)[] = [];
        let running = 0;
        let most = 0;
        mocks.recognize.mockImplementation(
          () =>
            new Promise((resolve) => {
              most = Math.max(most, ++running);
              waiting.push(() => {
                running--;
                resolve({ results: [] });
              });
            }),
        );
        // screenshots are numbered when chosen and can reach the worker in any order, while readings finish
        const sent: unknown[] = [];
        let next = 0;
        const send = () => sent.push(scope.onmessage({ data: { id: arrivals[next++], image: new ArrayBuffer(1) } }));
        for (const arrive of steps) {
          if (arrive && next < arrivals.length) send();
          else waiting.shift()?.();
          await flush();
        }
        while (next < arrivals.length) {
          send();
          await flush();
        }
        for (let guard = 0; guard < 100 && waiting.length; guard++) {
          waiting.shift()?.();
          await flush();
        }
        await Promise.all(sent);

        const answers = posted().filter((m) => m.id != null && m.model == null);
        const n = arrivals.length;
        expect(answers.map((m) => m.id).sort((a, b) => (a as number) - (b as number))).toEqual(arrivals.slice().sort((a, b) => a - b));
        expect(answers.find((m) => m.id === n)).toEqual(expect.objectContaining({ ok: true }));
        const read = answers.filter((m) => m.ok).map((m) => m.id as number);
        expect(read).toEqual(read.slice().sort((a, b) => a - b));
        expect(answers.filter((m) => !m.ok).every((m) => m.error === "superseded")).toBe(true);
        expect(most).toBeLessThanOrEqual(1);
      },
    ),
    { numRuns: 30 },
  );
}, 60_000);

it("hands the reader every file whole, whatever was kept and whatever fails on the way, and keeps every part", async () => {
  type Failure = "busy" | "network" | "short" | "cut";
  await fc.assert(
    fc.asyncProperty(
      // per part: what the browser kept of it from an earlier visit, and how its first fetches fail
      fc.array(fc.tuple(fc.constantFrom("none", "whole", "short"), fc.array(fc.constantFrom<Failure>("busy", "network", "short", "cut"), { maxLength: 3 })), {
        minLength: PARTS.length,
        maxLength: PARTS.length,
      }),
      async (plan) => {
        vi.useFakeTimers();
        const store = new Map<string, ArrayBuffer>();
        PARTS.forEach((part, i) => {
          if (plan[i][0] === "whole") store.set(part.url, bytesOf(part).buffer);
          if (plan[i][0] === "short") store.set(part.url, bytesOf(part, Math.max(0, part.size - 7)).buffer);
        });
        const failures = new Map(PARTS.map((part, i) => [part.url, [...plan[i][1]]]));
        const fetched = new Map<string, number>();
        const { scope, posted, ready } = await start(store, async (url) => {
          fetched.set(url, (fetched.get(url) ?? 0) + 1);
          const part = partAt(url);
          switch (failures.get(url)?.shift()) {
            case "busy":
              return new Response("busy", { status: 503 });
            case "network":
              throw new TypeError("network error");
            case "short":
              return new Response(bytesOf(part, part.size - 1));
            case "cut":
              return new Response(
                new ReadableStream({
                  start(c) {
                    c.enqueue(bytesOf(part, Math.ceil(part.size / 2)));
                    c.error(new TypeError("connection reset"));
                  },
                }),
              );
            default:
              return new Response(bytesOf(part));
          }
        });
        void scope.onmessage({ data: { warm: true } });
        for (let guard = 0; guard < 400 && !ready(); guard++) await vi.advanceTimersByTimeAsync(500);
        expect(ready()).toBe(true);
        expect(posted().some((m) => m.ok === false)).toBe(false);

        const { model } = mocks.options.mock.calls[0][0] as { model: Record<string, ArrayBuffer> };
        const files: Record<FileKey, ArrayBuffer> = {
          wasm: mocks.env.wasm.wasmBinary as ArrayBuffer,
          detection: model.detection,
          recognition: model.recognition,
          dictionary: model.charactersDictionary,
        };
        for (const key of Object.keys(files) as FileKey[]) {
          const want = PARTS.filter((p) => p.key === key).flatMap((p) => [...bytesOf(p)]);
          expect(new Uint8Array(files[key]).length).toBe(want.length);
          expect(Buffer.from(files[key]).equals(Buffer.from(want))).toBe(true);
        }
        // a part kept whole is not fetched again; every part is kept whole for the next visit
        PARTS.forEach((part, i) => {
          if (plan[i][0] === "whole") expect(fetched.get(part.url) ?? 0).toBe(0);
        });
        await vi.advanceTimersByTimeAsync(0);
        for (const part of PARTS) expect(Buffer.from(store.get(part.url) ?? new ArrayBuffer(0)).equals(Buffer.from(bytesOf(part)))).toBe(true);
      },
    ),
    { numRuns: 12 },
  );
}, 120_000);
