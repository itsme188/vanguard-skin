/**
 * The one source of the page theme for every theme button (header, Settings,
 * phone drawer). The truth is the `data-theme` attribute on <html>, set before
 * paint by the script in app/layout.tsx. A button never keeps its own copy: it
 * subscribes here, so all of them agree and one click always flips the theme.
 */

export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "vgs:theme";

const THEME_ATTRIBUTE = "data-theme";

/** The theme on the page now. Anything but "dark" reads as light, as the layout script treats it. */
export function readTheme(): Theme {
  if (typeof document === "undefined") return "light";
  return document.documentElement.getAttribute(THEME_ATTRIBUTE) === "dark" ? "dark" : "light";
}

/** The server cannot know the stored theme; it renders light and the client corrects after hydration. */
export function serverTheme(): Theme {
  return "light";
}

/** Tells the caller whenever the attribute changes, whoever changed it. Returns the unsubscribe. */
export function subscribeTheme(onChange: () => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributes: true, attributeFilter: [THEME_ATTRIBUTE] });
  return () => observer.disconnect();
}

/** Flips the live theme (never a remembered one) and stores the choice. */
export function toggleTheme(): void {
  const next: Theme = readTheme() === "dark" ? "light" : "dark";
  document.documentElement.setAttribute(THEME_ATTRIBUTE, next);
  try {
    localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // Storage unavailable (private mode): the attribute change still applies for this session.
  }
}
