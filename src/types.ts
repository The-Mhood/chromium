export type Page = 'overview' | 'activity' | 'filters' | 'allowlist' | 'youtube' | 'bookmarks' | 'downloads' | 'settings' | 'newtab' | 'external';

export interface BrowserTab {
  id: string;
  title: string;
  url: string;
  history: string[];
  historyIndex: number;
  openerId?: string;
}

export interface Protection {
  enabled: boolean;
  network: boolean;
  tracking: boolean;
  cosmetic: boolean;
  popups: boolean;
  youtube: boolean;
}

export interface FilterList {
  id: string;
  name: string;
  description: string;
  rules: number;
  enabled: boolean;
  url: string;
  category: string;
  updated?: string;
  custom?: boolean;
}

export interface ActivityItem {
  id: string;
  domain: string;
  request: string;
  type: 'Ad' | 'Tracker' | 'Pop-up' | 'Threat';
  time: string;
}

export interface Bookmark {
  id: string;
  title: string;
  url: string;
}

export interface NativeStats {
  ads: number;
  trackers: number;
  popups: number;
  threats: number;
  events: ActivityItem[];
}

export interface Release {
  platform: 'win32' | 'darwin' | 'android';
  arch: 'x64' | 'arm64' | 'universal';
  name: string;
  file: string;
  size: string;
  // sha256 is present when the manifest is auto-generated at release time
  // (the workflow computes it from the built asset). It is optional so a
  // hand-written manifest still validates; the checksum is shown only when
  // available, and SHA256SUMS.txt is always offered as the authoritative sum.
  sha256?: string;
  // Permanent GitHub Release asset URL. When present the Downloads page
  // links DIRECTLY to the published release asset (stable, never expires)
  // instead of a local /download/<file> path that may not be served.
  url?: string;
  // Release tag the asset belongs to (e.g. "v1.0.30"), for display.
  tag?: string;
}

export interface EngineGroupStatus {
  source: 'baseline' | 'fallback' | 'cache' | 'cache-stale' | 'fetched' | 'empty';
  rules: number;
  updatedAt: string | null;
}

export interface EngineStatus {
  ready: boolean;
  totalRules: number;
  ads: EngineGroupStatus;
  trackers: EngineGroupStatus;
  threats: EngineGroupStatus;
}

export interface FullscreenState {
  media: boolean;
  window: boolean;
}

/** Why a tab's page is not on screen: blocked by protection, the host could
 *  not be reached, or the renderer froze/crashed after loading (the card
 *  then offers Reload and Close — the frozen-tab recovery path). */
export interface TabIssue {
  kind: 'blocked' | 'failed' | 'unresponsive';
  url: string;
  type?: 'Ad' | 'Tracker' | 'Pop-up' | 'Threat';
  /** unresponsive only: true when the renderer process died (crash/OOM)
   *  instead of merely freezing — the card wording follows suit. */
  crashed?: boolean;
}

export interface DesktopBridge {
  platform: string;
  // `seq` is the navigation sequence (a monotonic counter bumped on every
  // user navigation). The main process uses it to tell a fresh navigation
  // apart from a re-focus of an already-loaded tab: a fresh nav reloads even
  // when the url string is unchanged (the "Try again" retry), while a plain
  // tab switch (same seq) must not reload the page.
  navigate: (id: string, url: string, seq?: number) => Promise<void>;
  focusTab: (id: string, external: boolean) => Promise<void>;
  closeTab: (id: string) => Promise<void>;
  tabAction: (id: string, action: 'back' | 'forward' | 'reload') => Promise<void>;
  setProtection: (settings: Protection) => Promise<void>;
  setAllowlist: (domains: string[]) => Promise<void>;
  setFilters: (filters: FilterList[]) => Promise<void>;
  setPrivacy: (doNotTrack: boolean) => Promise<void>;
  getStats: () => Promise<NativeStats>;
  getEngineStatus: () => Promise<EngineStatus>;
  clearData: () => Promise<void>;
  windowAction: (action: 'minimize' | 'maximize' | 'close' | 'fullscreen') => void;
  onTabUpdate: (callback: (tab: { id: string; title: string; url: string }) => void) => () => void;
  onOpenTab: (callback: (tab: { url: string; title: string }) => void) => () => void;
  onStats: (callback: (stats: NativeStats) => void) => () => void;
  onChromeVisibility: (callback: (visible: boolean) => void) => () => void;
  onFullscreenState: (callback: (state: FullscreenState) => void) => () => void;
  onPopupBlocked: (callback: (info: { url: string; source: string; reason?: string }) => void) => () => void;
  onNavigationBlocked: (callback: (info: { id: string; url: string; type: TabIssue['type'] }) => void) => () => void;
  onLoadFailed: (callback: (info: { id: string; url: string }) => void) => () => void;
  onTabUnresponsive: (callback: (info: { id: string; url: string; crashed?: boolean }) => void) => () => void;
  onTabResponsive: (callback: (info: { id: string }) => void) => () => void;
  onTabClosed: (callback: (info: { id: string }) => void) => () => void;
  onToast: (callback: (info: { text: string; tone: 'success' | 'info' | 'error' }) => void) => () => void;
  onDialogData: (callback: (data: { url: string; title: string; media: boolean; sourceTabId: string | null }) => void) => () => void;
  dialogAction: (action: 'close' | 'open-link' | 'open-tab' | 'open-window' | 'copy' | 'download', payload?: { url: string; sourceTabId?: string | null }) => Promise<void>;
}

declare global {
  interface Window {
    chromiumCore?: DesktopBridge;
  }
}