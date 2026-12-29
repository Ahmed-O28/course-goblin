const http = require("http");
const fs = require("fs");
const path = require("path");
const { loginToLms } = require("./lms/login");
const {
    listCoursesByCategory,
    searchCourses,
    MY_COURSES_URL,
} = require("./lms/courseFinder");
const {
    sanitizeName,
    scanCourseSections,
    downloadCourseMaterials,
} = require("./lms/downloader");
const { createZipArchive } = require("./archive/zipCreator");

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || "0.0.0.0";
const PUBLIC_DIR = path.join(process.cwd(), "public");
const DOWNLOADS_DIR = path.join(process.cwd(), "downloads");

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

const state = {
    browser: null,
    page: null,
    connected: false,
    userId: null,
    busy: false,
    currentCourse: null,
    scannedSections: null,
    archivePaths: new Map(),
    logs: [],
    sseClients: new Set(),
};

function emit(event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of state.sseClients) {
        try {
            res.write(payload);
        } catch {
            state.sseClients.delete(res);
        }
    }
}

function log(message, level = "info") {
    const clean = String(message).replace(/\x1b\[[0-9;]*m/g, "");
    const entry = {
        time: new Date().toLocaleTimeString("en-GB", { hour12: false }),
        level,
        message: clean,
    };
    state.logs.push(entry);
    if (state.logs.length > 250) {
        state.logs.shift();
    }
    emit("log", entry);
    console.log(`[${entry.time}] ${entry.message}`);
}

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
}

function readJsonBody(req, maxBytes = 1024 * 1024) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;

        req.on("data", (chunk) => {
            total += chunk.length;
            if (total > maxBytes) {
                reject(new Error("Request body too large."));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });

        req.on("end", () => {
            if (chunks.length === 0) {
                resolve({});
                return;
            }
            try {
                resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
                reject(new Error("Invalid JSON body."));
            }
        });

        req.on("error", reject);
    });
}

function listRecentArchives() {
    const items = new Map();

    // Include archives created in custom save directories during this session.
    for (const [name, fullPath] of state.archivePaths.entries()) {
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        items.set(name, {
            filename: name,
            path: fullPath,
            sizeBytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            downloadUrl: `/api/archives/${encodeURIComponent(name)}`,
        });
    }

    if (fs.existsSync(DOWNLOADS_DIR)) {
        for (const name of fs.readdirSync(DOWNLOADS_DIR)) {
            if (!name.toLowerCase().endsWith(".zip")) continue;
            if (items.has(name)) continue;
            const fullPath = path.join(DOWNLOADS_DIR, name);
            const stat = fs.statSync(fullPath);
            items.set(name, {
                filename: name,
                path: fullPath,
                sizeBytes: stat.size,
                updatedAt: stat.mtime.toISOString(),
                downloadUrl: `/api/archives/${encodeURIComponent(name)}`,
            });
        }
    }

    return Array.from(items.values()).sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt)
    );
}

async function closeSession() {
    if (state.browser) {
        try {
            await state.browser.close();
        } catch {
            // Browser may already be closed
        }
    }
    state.browser = null;
    state.page = null;
    state.connected = false;
    state.userId = null;
    state.currentCourse = null;
    state.scannedSections = null;
    emit("status", getPublicStatus());
}

function getPublicStatus() {
    return {
        connected: state.connected,
        userId: state.userId,
        busy: state.busy,
        currentCourse: state.currentCourse,
        archives: listRecentArchives(),
    };
}

function serveStaticFile(reqPath, res) {
    const cleanPath = reqPath === "/" ? "/index.html" : reqPath;
    const normalized = path.normalize(cleanPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const filePath = path.join(PUBLIC_DIR, normalized);

    if (!filePath.startsWith(PUBLIC_DIR)) {
        sendJson(res, 403, { ok: false, error: "Forbidden." });
        return;
    }

    if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        sendJson(res, 404, { ok: false, error: "Not found." });
        return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || "application/octet-stream";
    res.writeHead(200, { "Content-Type": contentType });
    fs.createReadStream(filePath).pipe(res);
}

async function handleApi(req, res, url) {
    const { pathname } = url;

    // Live SSE event stream
    if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        });
        res.write(`event: status\ndata: ${JSON.stringify(getPublicStatus())}\n\n`);
        for (const entry of state.logs.slice(-50)) {
            res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
        state.sseClients.add(res);
        req.on("close", () => state.sseClients.delete(res));
        return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, { ok: true, ...getPublicStatus() });
        return;
    }

    if (req.method === "GET" && pathname.startsWith("/api/archives/")) {
        const rawName = decodeURIComponent(pathname.slice("/api/archives/".length));
        const filename = path.basename(rawName);
        if (!filename.toLowerCase().endsWith(".zip")) {
            sendJson(res, 400, { ok: false, error: "Invalid archive name." });
            return;
        }
        const trackedPath = state.archivePaths.get(filename);
        const filePath =
            trackedPath && fs.existsSync(trackedPath)
                ? trackedPath
                : path.join(DOWNLOADS_DIR, filename);

        if (!fs.existsSync(filePath)) {
            sendJson(res, 404, { ok: false, error: "Archive not found." });
            return;
        }
        if (!trackedPath && !filePath.startsWith(DOWNLOADS_DIR)) {
            sendJson(res, 403, { ok: false, error: "Forbidden." });
            return;
        }
        const stat = fs.statSync(filePath);
        res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Length": stat.size,
            "Content-Disposition": `attachment; filename="${filename.replace(/"/g, "")}"`,
        });
        fs.createReadStream(filePath).pipe(res);
        return;
    }

    if (req.method === "POST" && pathname === "/api/login") {
        if (state.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        state.busy = true;
        emit("status", getPublicStatus());
        try {
            const body = await readJsonBody(req);
            const digitalId = String(body.digitalId || "").trim();
            const password = String(body.password || "");
            const showBrowser = Boolean(body.showBrowser);

            if (!digitalId || !password) {
                throw new Error("SSN Digital ID and password are required.");
            }

            await closeSession();
            log(`Connecting to SSN LMS as ${digitalId}...`);

            const { browser, page } = await loginToLms({
                digitalId,
                password,
                headless: !showBrowser,
                onLog: (msg) => log(msg),
            });

            state.browser = browser;
            state.page = page;
            state.connected = true;
            state.userId = digitalId;

            browser.on("disconnected", () => {
                if (state.browser === browser) {
                    state.browser = null;
                    state.page = null;
                    state.connected = false;
                    state.userId = null;
                    state.currentCourse = null;
                    state.scannedSections = null;
                    log("Browser session closed.", "warn");
                    emit("status", getPublicStatus());
                }
            });

            log("Opening My Courses...");
            await page.goto(MY_COURSES_URL, {
                waitUntil: "domcontentloaded",
                timeout: 20000,
            });

            log("Ready.", "success");
            sendJson(res, 200, { ok: true, ...getPublicStatus() });
        } catch (error) {
            log(`Login failed: ${error.message}`, "error");
            await closeSession();
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            state.busy = false;
            emit("status", getPublicStatus());
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/logout") {
        await closeSession();
        log("Disconnected from SSN LMS.");
        sendJson(res, 200, { ok: true, ...getPublicStatus() });
        return;
    }

    if (req.method === "POST" && pathname === "/api/courses") {
        if (!state.connected || !state.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (state.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        state.busy = true;
        emit("status", getPublicStatus());
        try {
            const body = await readJsonBody(req);
            const category = String(body.category || "all").trim();
            const courses = await listCoursesByCategory(state.page, category, {
                onLog: (msg) => log(msg),
            });
            sendJson(res, 200, { ok: true, category, courses });
        } catch (error) {
            log(`Failed to load courses: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            state.busy = false;
            emit("status", getPublicStatus());
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/search") {
        if (!state.connected || !state.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (state.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        state.busy = true;
        emit("status", getPublicStatus());
        try {
            const body = await readJsonBody(req);
            const courses = await searchCourses(state.page, body.courseName, {
                onLog: (msg) => log(msg),
            });
            sendJson(res, 200, { ok: true, courses });
        } catch (error) {
            log(`Search failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            state.busy = false;
            emit("status", getPublicStatus());
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/scan") {
        if (!state.connected || !state.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (state.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        state.busy = true;
        emit("status", getPublicStatus());
        try {
            const body = await readJsonBody(req);
            const courseName = String(body.courseName || "").trim();
            const courseUrl = String(body.courseUrl || "").trim();
            const saveDir = String(body.saveDir || "").trim();

            if (!courseName || !courseUrl) {
                throw new Error("Course name and URL are required.");
            }

            log(`Opening course: ${courseName}`);
            await state.page.goto(courseUrl, {
                waitUntil: "domcontentloaded",
                timeout: 20000,
            });
            await state.page
                .locator('li.section, section.course-section, [data-for="section"], #region-main')
                .first()
                .waitFor({ state: "attached", timeout: 8000 })
                .catch(() => {});

            const scanResult = await scanCourseSections(state.page, courseName, { saveDir });
            state.currentCourse = {
                name: courseName,
                url: state.page.url(),
                folderPath: scanResult.courseFolder,
            };
            state.scannedSections = scanResult.sections;

            log(
                scanResult.folderExists
                    ? `Checked existing folder: ${scanResult.courseFolder}`
                    : `No folder created yet. Will save to: ${scanResult.courseFolder}`
            );

            const summary = scanResult.sections.map((s) => ({
                index: s.index,
                name: s.name,
                items: s.items.map((item) => ({
                    id: item.id,
                    name: item.name,
                    type: item.type,
                    alreadyDownloaded: item.alreadyDownloaded,
                })),
            }));

            const totalDocs = summary.reduce((sum, s) => sum + s.items.length, 0);
            const localDocs = summary.reduce(
                (sum, s) => sum + s.items.filter((i) => i.alreadyDownloaded).length,
                0
            );
            log(
                `Found ${totalDocs} document(s) across ${summary.length} section(s) (${localDocs} already downloaded).`,
                "success"
            );

            const otherEntries = Object.entries(scanResult.otherActivityCounts || {});
            if (otherEntries.length > 0) {
                const details = otherEntries.map(([k, v]) => `${k}: ${v}`).join(", ");
                log(`Other links detected (not downloaded): ${details}`, "warn");
            }

            sendJson(res, 200, {
                ok: true,
                course: state.currentCourse,
                folderExists: scanResult.folderExists,
                sections: summary,
            });
        } catch (error) {
            log(`Scan failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            state.busy = false;
            emit("status", getPublicStatus());
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/download") {
        if (!state.connected || !state.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (state.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        state.busy = true;
        emit("status", getPublicStatus());
        try {
            const body = await readJsonBody(req);
            const courseName = String(
                body.courseName || state.currentCourse?.name || ""
            ).trim();
            const courseUrl = String(
                body.courseUrl || state.currentCourse?.url || ""
            ).trim();
            const selectedDocIds = Array.isArray(body.selectedDocIds)
                ? body.selectedDocIds.map(String)
                : null;
            const saveDir = String(body.saveDir || "").trim();
            const pdfOnly = body.pdfOnly !== false;
            const makeZip = body.createZip !== false;

            if (!courseName || !courseUrl) {
                throw new Error("Select a course before downloading.");
            }

            if (!selectedDocIds || selectedDocIds.length === 0) {
                throw new Error("Select at least one document to download.");
            }

            const usePreScanned =
                state.currentCourse &&
                state.currentCourse.url === courseUrl &&
                Array.isArray(state.scannedSections);

            if (!usePreScanned) {
                await state.page.goto(courseUrl, { waitUntil: "domcontentloaded" });
                await state.page.waitForTimeout(1000);
            }

            const result = await downloadCourseMaterials(state.page, courseName, {
                selectedDocIds,
                saveDir,
                pdfOnly,
                sections: usePreScanned ? state.scannedSections : null,
                onLog: (msg) => log(msg),
                onProgress: (progress) => emit("progress", progress),
            });

            let archive = null;
            if (makeZip && result.filesDownloaded > 0) {
                const zipFilename = `${sanitizeName(courseName)}.zip`;
                const zipPath = path.join(result.saveRoot, zipFilename);
                log(`Creating archive: ${zipPath}...`);
                const zipInfo = await createZipArchive(result.downloadRoot, zipPath);
                state.archivePaths.set(zipInfo.filename, zipInfo.zipPath);
                archive = {
                    filename: zipInfo.filename,
                    path: zipInfo.zipPath,
                    sizeBytes: zipInfo.sizeBytes,
                    downloadUrl: `/api/archives/${encodeURIComponent(zipInfo.filename)}`,
                };
                log(`Archive saved to: ${zipInfo.zipPath}`, "success");
            }

            sendJson(res, 200, {
                ok: true,
                summary: {
                    courseName,
                    filesDownloaded: result.filesDownloaded,
                    filesSkipped: result.filesSkipped,
                    filesFailed: result.filesFailed,
                    downloadRoot: result.downloadRoot,
                },
                archive,
                archives: listRecentArchives(),
            });
        } catch (error) {
            log(`Download failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            state.busy = false;
            emit("status", getPublicStatus());
        }
        return;
    }

    sendJson(res, 404, { ok: false, error: "API endpoint not found." });
}

const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

    if (url.pathname.startsWith("/api/")) {
        await handleApi(req, res, url);
        return;
    }

    serveStaticFile(url.pathname, res);
});

server.on("error", (err) => {
    if (err.code === "EADDRINUSE") {
        console.error(`\nPort ${PORT} is already in use.`);
        console.error(`Stop the existing server with: pkill -f "node src/app.js"`);
        console.error(`Or run on another port with: PORT=3001 npm start\n`);
        process.exit(1);
    }
    throw err;
});

server.listen(PORT, HOST, () => {
    console.log(`\n========================================`);
    console.log(`  COURSE GOBLIN DASHBOARD`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`========================================\n`);
});

async function shutdown() {
    console.log("\nShutting down...");
    await closeSession();
    server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
