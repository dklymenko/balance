// A matchMedia stand-in driven by a pretend window width, so tests can render
// a page at a given width and then "resize" it. Only width queries are
// evaluated; listeners hear a change whenever their query's answer flips.
type Listener = () => void;

let width = 1440;
const queries = new Map<string, Set<Listener>>();

function evaluate(query: string): boolean {
  const max = /max-width:\s*(\d+)px/.exec(query);
  const min = /min-width:\s*(\d+)px/.exec(query);
  return (!max || width <= Number(max[1])) && (!min || width >= Number(min[1]));
}

function matchMedia(query: string): MediaQueryList {
  const listeners = queries.get(query) ?? new Set<Listener>();
  queries.set(query, listeners);
  return {
    get matches() { return evaluate(query); },
    media: query,
    onchange: null,
    addEventListener: (_type: string, cb: Listener) => listeners.add(cb),
    removeEventListener: (_type: string, cb: Listener) => listeners.delete(cb),
    addListener: (cb: Listener) => listeners.add(cb),
    removeListener: (cb: Listener) => listeners.delete(cb),
    dispatchEvent: () => false,
  } as unknown as MediaQueryList;
}

const original = window.matchMedia;

export function useWindowWidth(initial: number): void {
  width = initial;
  queries.clear();
  window.matchMedia = matchMedia;
}

export function resizeWindow(next: number): void {
  const before = new Map([...queries.keys()].map((q) => [q, evaluate(q)]));
  width = next;
  for (const [query, listeners] of queries) {
    if (before.get(query) !== evaluate(query)) listeners.forEach((cb) => cb());
  }
}

export function restoreWindowWidth(): void {
  window.matchMedia = original;
  queries.clear();
}
