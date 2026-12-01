import { describe, expect, it } from "vitest";
import { mainWindowSize, shouldRestoreMainWindow } from "../windowLifecycle";

describe("main-window restoration after App Lock", () => {
  it("restores the app whenever its main window is absent or destroyed", () => {
    expect(shouldRestoreMainWindow(null)).toBe(true);
    expect(shouldRestoreMainWindow({ isDestroyed: () => true })).toBe(true);
    expect(shouldRestoreMainWindow({ isDestroyed: () => false })).toBe(false);
  });
});

describe("main-window size", () => {
  it("opens at the default size with a 420 × 560 minimum on a large display", () => {
    expect(mainWindowSize({ width: 2560, height: 1440 })).toEqual({ width: 1440, height: 960, minWidth: 420, minHeight: 560 });
  });

  it("fits a smaller display's work area", () => {
    expect(mainWindowSize({ width: 1280, height: 777 })).toEqual({ width: 1280, height: 777, minWidth: 420, minHeight: 560 });
  });

  it("can be narrowed to the phone layout on a laptop display", () => {
    expect(mainWindowSize({ width: 900, height: 600 })).toEqual({ width: 900, height: 600, minWidth: 420, minHeight: 560 });
  });

  it("never asks for more than the display offers", () => {
    expect(mainWindowSize({ width: 400, height: 500 })).toEqual({ width: 400, height: 500, minWidth: 400, minHeight: 500 });
  });
});
