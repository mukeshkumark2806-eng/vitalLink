const { app, BrowserWindow, dialog, ipcMain, Menu, shell } = require("electron");
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const http = require("http");
const net = require("net");
const path = require("path");

app.commandLine.appendSwitch("enable-experimental-web-platform-features");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

let mainWindow = null;
let backendProcess = null;
let staticServer = null;
let isQuitting = false;
let activeBackendPort = null;
let backendSpawnError = null;
let backendStartupSucceeded = false;
let pendingBleCallback = null;

function clearPendingBleSelection(cancel = true) {
  if (pendingBleCallback) {
    const cb = pendingBleCallback;
    pendingBleCallback = null;
    if (cancel) {
      try {
        cb("");
      } catch {}
    }
  }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}

function findFreePort(preferred) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", () => {
      const fallback = net.createServer();
      fallback.unref();
      fallback.listen(0, "127.0.0.1", () => {
        const port = fallback.address().port;
        fallback.close(() => resolve(port));
      });
    });
    srv.listen(preferred, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

function waitForHealth(url, timeoutMs = 20000) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (backendSpawnError) {
        reject(new Error(backendSpawnError));
        return;
      }
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve();
        } else if (Date.now() - start >= timeoutMs) {
          reject(new Error(`Backend returned HTTP ${res.statusCode}`));
        } else {
          setTimeout(attempt, 250);
        }
      });
      req.on("error", (err) => {
        if (Date.now() - start >= timeoutMs) {
          reject(err);
        } else {
          setTimeout(attempt, 250);
        }
      });
      req.setTimeout(1500, () => req.destroy());
    };
    attempt();
  });
}

function resolveWebDistDir() {
  const packagedDist = path.join(__dirname, "web-dist");
  if (fs.existsSync(packagedDist)) return packagedDist;
  const workspaceDist = path.resolve(__dirname, "..", "frontend", "dist");
  if (fs.existsSync(workspaceDist)) return workspaceDist;
  return null;
}

function startStaticServer(distDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqUrl = (req.url || "/").split("?")[0];
      const decoded = decodeURIComponent(reqUrl);
      const safePath = path.normalize(decoded).replace(/^(\.\.[/\\])+/, "");
      let filePath = path.join(distDir, safePath === "/" || safePath === "\\" ? "index.html" : safePath);

      if (!filePath.startsWith(distDir)) {
        res.writeHead(403);
        res.end("Forbidden");
        return;
      }

      if (fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
        filePath = path.join(filePath, "index.html");
      }

      if (!fs.existsSync(filePath)) {
        const ext = path.extname(filePath);
        if (!ext || ext === ".html") {
          filePath = path.join(distDir, "index.html");
        } else {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
      }

      const ext = path.extname(filePath).toLowerCase();
      const mime = MIME_TYPES[ext] || "application/octet-stream";
      const headers = { "Content-Type": mime };
      if (ext === ".html") {
        headers["Cache-Control"] = "no-store";
      }
      res.writeHead(200, headers);
      fs.createReadStream(filePath).pipe(res);
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      staticServer = server;
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function resolvePackagedBackendExe() {
  const candidates = [
    path.join(process.resourcesPath, "backend", "vitallink-backend", "vitallink-backend.exe"),
    path.join(process.resourcesPath, "backend", "vitallink-backend.exe"),
    path.join(__dirname, "backend", "vitallink-backend", "vitallink-backend.exe"),
    path.join(__dirname, "backend", "vitallink-backend.exe"),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function startBackend(port) {
  activeBackendPort = port;
  backendSpawnError = null;
  const dataDir = path.join(app.getPath("userData"), "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const logStream = fs.createWriteStream(path.join(dataDir, "backend.log"), { flags: "a" });

  const env = {
    ...process.env,
    VITALLINK_DATA_DIR: dataDir,
    VITALLINK_PORT: String(port),
    PYTHONUNBUFFERED: "1",
  };

  const exePath = resolvePackagedBackendExe();
  if (exePath) {
    backendProcess = spawn(exePath, [], {
      cwd: path.dirname(exePath),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } else if (app.isPackaged) {
    backendSpawnError = `Bundled backend executable was not found in ${path.join(process.resourcesPath, "backend")}.`;
    logStream.write(`[main] ${backendSpawnError}\n`);
    logStream.end();
    return false;
  } else {
    const backendDir = path.resolve(__dirname, "..", "backend");
    const venvPython = path.join(backendDir, ".venv", "Scripts", "python.exe");
    const pythonBin = fs.existsSync(venvPython)
      ? venvPython
      : (process.platform === "win32" ? "python.exe" : "python");
    backendProcess = spawn(
      pythonBin,
      ["-m", "uvicorn", "server:app", "--host", "127.0.0.1", "--port", String(port)],
      { cwd: backendDir, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
    );
  }

  backendProcess.on("error", (err) => {
    backendSpawnError = err?.message || String(err);
    try {
      logStream.write(`[main] Backend spawn error: ${backendSpawnError}\n`);
    } catch {}
    backendProcess = null;
  });

  backendProcess.stdout?.pipe(logStream, { end: false });
  backendProcess.stderr?.pipe(logStream, { end: false });
  backendProcess.on("exit", (code) => {
    try {
      logStream.end();
    } catch {}
    backendProcess = null;
    if (!backendStartupSucceeded && !backendSpawnError) {
      backendSpawnError = `Backend process exited early with code ${code}`;
    }
    if (!isQuitting && activeBackendPort && backendStartupSucceeded) {
      setTimeout(() => {
        if (!isQuitting && !backendProcess) {
          startBackend(activeBackendPort);
        }
      }, 800);
    }
  });
  return true;
}

function stopChildren() {
  isQuitting = true;
  if (staticServer) {
    try {
      staticServer.close();
    } catch {}
    staticServer = null;
  }
  if (backendProcess && !backendProcess.killed) {
    try {
      if (process.platform === "win32" && backendProcess.pid) {
        execFileSync("taskkill", ["/PID", String(backendProcess.pid), "/T", "/F"], {
          windowsHide: true,
          stdio: "ignore",
        });
      } else {
        backendProcess.kill("SIGTERM");
      }
    } catch {}
    backendProcess = null;
  }
}

function buildMenu() {
  const template = [
    {
      label: "VitalLink",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "toggleDevTools" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

async function createWindow() {
  const backendPort = process.env.VITALLINK_PORT
    ? Number(process.env.VITALLINK_PORT)
    : await findFreePort(8001);
  const backendUrl = process.env.VITALLINK_BACKEND_URL || `http://127.0.0.1:${backendPort}`;

  if (!process.env.VITALLINK_SKIP_BACKEND) {
    const started = startBackend(backendPort);
    let backendLogs = "";
    if (backendProcess) {
      backendProcess.stdout?.on("data", (d) => { backendLogs += d.toString(); });
      backendProcess.stderr?.on("data", (d) => { backendLogs += d.toString(); });
    }
    try {
      if (!started || backendSpawnError) {
        throw new Error(backendSpawnError || "Backend process could not be started.");
      }
      await waitForHealth(`${backendUrl}/health`, 25000);
      backendStartupSucceeded = true;
    } catch (err) {
      const detail = backendSpawnError || err.message;
      dialog.showErrorBox(
        "VitalLink Backend Failed to Start",
        `${detail}\n\n${backendLogs.slice(-1200)}`,
      );
      stopChildren();
      app.quit();
      return;
    }
  }

  let appUrl = process.env.VITALLINK_DEV_URL;
  if (!appUrl) {
    const distDir = resolveWebDistDir();
    if (!distDir) {
      dialog.showErrorBox(
        "Missing Frontend Build",
        "Could not find frontend web export (frontend/dist or web-dist). Run expo export first.",
      );
      app.quit();
      return;
    }
    appUrl = await startStaticServer(distDir);
  }

  const iconCandidate = path.join(__dirname, "icon.png");
  mainWindow = new BrowserWindow({
    title: "VitalLink",
    width: 460,
    height: 860,
    minWidth: 380,
    minHeight: 680,
    backgroundColor: "#F9F8F6",
    autoHideMenuBar: true,
    icon: fs.existsSync(iconCandidate) ? iconCandidate : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      additionalArguments: [`--vitallink-api=${backendUrl}`],
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  const ses = mainWindow.webContents.session;
  ses.setPermissionCheckHandler((_wc, permission) => {
    if (permission === "bluetooth" || permission === "bluetoothScanning" || permission === "notifications") {
      return true;
    }
    return true;
  });
  ses.setPermissionRequestHandler((_wc, _permission, callback) => {
    callback(true);
  });
  ses.setDevicePermissionHandler((details) => details.deviceType === "bluetooth");
  ses.setBluetoothPairingHandler((details, callback) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      callback({ confirmed: false });
      return;
    }
    if (details.pairingKind === "confirm") {
      callback({ confirmed: true });
    } else if (details.pairingKind === "confirmPin") {
      dialog
        .showMessageBox(mainWindow, {
          type: "question",
          buttons: ["Pair Device", "Cancel"],
          defaultId: 0,
          cancelId: 1,
          title: "Bluetooth Pairing Request",
          message: `Confirm Bluetooth pairing PIN: ${details.pin}`,
        })
        .then((res) => callback({ confirmed: res.response === 0 }))
        .catch(() => callback({ confirmed: false }));
    } else {
      callback({ confirmed: false });
    }
  });

  mainWindow.webContents.on("select-bluetooth-device", (event, deviceList, callback) => {
    event.preventDefault();
    pendingBleCallback = callback;
    const mapped = Array.isArray(deviceList)
      ? deviceList.map((d) => ({
          id: d.deviceId,
          name: d.deviceName || "Unnamed BLE Device",
        }))
      : [];
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("vitallink-ble-devices", mapped);
    }
  });

  mainWindow.webContents.on("did-start-navigation", () => {
    clearPendingBleSelection(true);
  });

  mainWindow.on("closed", () => {
    clearPendingBleSelection(true);
    mainWindow = null;
  });

  await mainWindow.loadURL(appUrl);
}

ipcMain.handle("vitallink-ble-select", (_event, deviceId) => {
  if (!pendingBleCallback) return { ok: false };
  const cb = pendingBleCallback;
  pendingBleCallback = null;
  try {
    cb(String(deviceId || ""));
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle("vitallink-ble-cancel", () => {
  clearPendingBleSelection(true);
  return { ok: true };
});

app.whenReady().then(() => {
  if (!gotLock) return;
  buildMenu();
  createWindow();
});

app.on("window-all-closed", () => {
  stopChildren();
  app.quit();
});

app.on("before-quit", () => {
  stopChildren();
});
