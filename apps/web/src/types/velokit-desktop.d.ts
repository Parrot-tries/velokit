/**
 * API exposed by the VeloKit Windows desktop shell (apps/desktop/preload.cjs)
 * through contextBridge. Undefined in a normal browser tab.
 */
export interface DesktopYouTubeImportData {
  videoId: string;
  sourceUrl: string;
  title: string;
  artist: string;
  durationSec: number;
  ext: string;
  mime: string;
  sizeBytes: number;
  data: ArrayBuffer;
}

export type DesktopYouTubeImportResult =
  | { ok: true; data: DesktopYouTubeImportData }
  | { ok: false; error: string };

export interface VeloKitDesktopBridge {
  isDesktop: true;
  platform: string;
  versions: {
    app: string;
    electron: string;
    chrome: string;
  };
  importYouTube: (url: string) => Promise<DesktopYouTubeImportResult>;
}

declare global {
  interface Window {
    velokitDesktop?: VeloKitDesktopBridge;
  }
}

export {};
