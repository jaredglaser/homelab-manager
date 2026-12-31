import { afterEach, expect } from "bun:test";
import { cleanup, prettyDOM } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";

expect.extend(matchers);

// A failed expect() prints the value it received. For an element, Bun would follow React's links
// through the whole page, which can take over 20 seconds, even inside a waitFor that passes on its
// next try. Bun prints what this method returns instead: the element's own HTML.
Object.defineProperty(Element.prototype, Symbol.for('nodejs.util.inspect.custom'), {
  configurable: true,
  value(this: Element) {
    return prettyDOM(this, undefined, { highlight: false });
  },
});

// Optional: cleans up `render` after each test
afterEach(() => {
  cleanup();
  // Browser layout atoms persist here, so a row expanded in one test would start expanded in the next.
  localStorage.clear();
});