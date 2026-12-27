"use strict";

const { contextBridge, ipcRenderer } = require("electron");

/**
 * The only bridge between the VeloKit web client and the desktop shell.
 * Node and Electron APIs stay out of the page; the page can only call
 * these named channels.
 */
const versionFlag = "--velokit-app-version=";
const versionArg = process.argv.find((arg) => arg.startsWith(versionFlag));

contextBridge.exposeInMainWorld("velokitDesktop", {
  isDesktop: true,
  platform: process.platform,
  versions: {
    app: versionArg ? versionArg.slice(versionFlag.length) : "",
    electron: process.versions.electron || "",
    chrome: process.versions.chrome || "",
  },
  /** Resolves to { ok: true, data } or { ok: false, error }. */
  importYouTube: (url) => ipcRenderer.invoke("velokit:import-youtube", url),
});
