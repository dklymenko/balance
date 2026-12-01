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

// The interface follows the window width: the full Transactions table with
// the Accounts rail from 1280px, the compact table from 768px, and the phone
// layout (a card per transaction) below that, down to 420px. The main window
// opens wide and never shrinks past the minimum, both clamped to the
// display's work area so a small screen still gets a window that fits.
export const MAIN_WINDOW_DEFAULT: Size = { width: 1440, height: 960 };
export const MAIN_WINDOW_MIN: Size = { width: 420, height: 560 };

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
