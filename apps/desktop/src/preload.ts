import { contextBridge, ipcRenderer } from "electron";

// The whole native surface the UI can see. App logic goes through the server, so it also works from a phone.
contextBridge.exposeInMainWorld("hewr", {
  platform: process.platform,
  connect: () => ipcRenderer.invoke("connect"),
  updateReady: () => ipcRenderer.invoke("update-ready"),
  updateRestart: () => ipcRenderer.invoke("update-restart"),
});
