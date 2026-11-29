const { contextBridge, ipcRenderer } = require("electron");

const argPrefix = "--vitallink-api=";
const apiArg = process.argv.find((a) => a.startsWith(argPrefix));
const backendUrl = apiArg
  ? apiArg.slice(argPrefix.length)
  : process.env.VITALLINK_BACKEND_URL || "http://127.0.0.1:8001";

contextBridge.exposeInMainWorld("__VITALLINK_BACKEND_URL__", backendUrl);

contextBridge.exposeInMainWorld("vitallinkDesktopBle", {
  isElectron: true,
  selectDevice: (deviceId) => ipcRenderer.invoke("vitallink-ble-select", deviceId),
  cancelScan: () => ipcRenderer.invoke("vitallink-ble-cancel"),
  onDevicesUpdated: (handler) => {
    const listener = (_event, devices) => handler(devices);
    ipcRenderer.on("vitallink-ble-devices", listener);
    return () => ipcRenderer.removeListener("vitallink-ble-devices", listener);
  },
});
