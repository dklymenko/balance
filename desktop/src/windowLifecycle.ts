interface WindowState {
  isDestroyed(): boolean;
}

// A closing auxiliary window (such as the App Lock dialog) may still appear
// in BrowserWindow.getAllWindows() for a short time after successful unlock.
// Restoration must depend on the main window itself, not the global count.
export function shouldRestoreMainWindow(mainWindow: WindowState | null): boolean {
  return !mainWindow || mainWindow.isDestroyed();
}

interface Size {
  width: number;
  height: number;
}

// The Transactions table, its row actions and the Accounts rail need about
// 1280px; below 1024px the page falls back to its compact layout. The main
// window opens wide and never shrinks past the minimum, both clamped to the
// display's work area so a small screen still gets a window that fits.
export const MAIN_WINDOW_DEFAULT: Size = { width: 1440, height: 960 };
export const MAIN_WINDOW_MIN: Size = { width: 1024, height: 640 };

export function mainWindowSize(workArea: Size): Size & { minWidth: number; minHeight: number } {
  const minWidth = Math.min(MAIN_WINDOW_MIN.width, workArea.width);
  const minHeight = Math.min(MAIN_WINDOW_MIN.height, workArea.height);
  return {
    width: Math.max(minWidth, Math.min(MAIN_WINDOW_DEFAULT.width, workArea.width)),
    height: Math.max(minHeight, Math.min(MAIN_WINDOW_DEFAULT.height, workArea.height)),
    minWidth,
    minHeight,
  };
}
