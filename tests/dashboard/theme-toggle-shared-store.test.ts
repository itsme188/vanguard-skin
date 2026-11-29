import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { anchorIndex } from "@/tests/helpers/source-anchor";
import { readTheme, serverTheme, subscribeTheme, toggleTheme, THEME_STORAGE_KEY } from "@/app/dashboard/components/theme-store";

/**
 * The page has several theme buttons (header, Settings, phone drawer). Each
 * used to keep its own copy of the theme, so a click on one left the others
 * stale and a stale button's next click set the theme it already had.
 */
describe("theme toggle: one shared source for every button", () => {
  let attrs: Record<string, string>;
  let stored: Record<string, string>;
  let observers: Array<() => void>;

  beforeEach(() => {
    attrs = { "data-theme": "light" };
    stored = {};
    observers = [];
    vi.stubGlobal("document", {
      documentElement: {
        getAttribute: (k: string) => attrs[k] ?? null,
        setAttribute: (k: string, v: string) => {
          attrs[k] = v;
          for (const o of [...observers]) o();
        },
      },
    });
    vi.stubGlobal("localStorage", {
      setItem: (k: string, v: string) => {
        stored[k] = v;
      },
    });
    vi.stubGlobal(
      "MutationObserver",
      class {
        private cb: () => void;
        constructor(cb: () => void) {
          this.cb = cb;
        }
        observe(_node: unknown, opts: { attributeFilter?: string[] }) {
          expect(opts.attributeFilter).toEqual(["data-theme"]);
          observers.push(this.cb);
        }
        disconnect() {
          observers = observers.filter((o) => o !== this.cb);
        }
      },
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  it("a toggle reads the live theme, so a click always flips it whoever changed it last", () => {
    expect(readTheme()).toBe("light");
    toggleTheme();
    expect(readTheme()).toBe("dark");
    expect(stored[THEME_STORAGE_KEY]).toBe("dark");
    // Another button, or anything else, changed the theme: the next click still flips.
    attrs["data-theme"] = "light";
    toggleTheme();
    expect(readTheme()).toBe("dark");
    toggleTheme();
    expect(readTheme()).toBe("light");
    expect(stored[THEME_STORAGE_KEY]).toBe("light");
  });

  it("every subscriber hears a change; an unsubscribed one does not", () => {
    const a = vi.fn();
    const b = vi.fn();
    const offA = subscribeTheme(a);
    subscribeTheme(b);
    toggleTheme();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    offA();
    toggleTheme();
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it("the theme still changes when storage is unavailable", () => {
    vi.stubGlobal("localStorage", {
      setItem: () => {
        throw new Error("blocked");
      },
    });
    toggleTheme();
    expect(readTheme()).toBe("dark");
  });

  it("the server render is the light theme; an unknown attribute reads as light", () => {
    expect(serverTheme()).toBe("light");
    attrs["data-theme"] = "sepia";
    expect(readTheme()).toBe("light");
  });

  it("the button keeps no theme copy of its own", () => {
    const src = fs.readFileSync(path.join(process.cwd(), "app/dashboard/components/ThemeToggle.tsx"), "utf8");
    anchorIndex(src, "useSyncExternalStore(subscribeTheme, readTheme, serverTheme)");
    anchorIndex(src, "onClick={toggleTheme}");
    expect(src).not.toContain("useState");
    expect(src).not.toContain("localStorage");
  });
});
