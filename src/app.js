const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { chromium } = require("playwright");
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
const IS_PROD = process.env.NODE_ENV === "production";
const PUBLIC_DIR = path.join(process.cwd(), "public");
const SESSIONS_ROOT_DIR = path.join(process.cwd(), "downloads", "sessions");

const MAX_SESSIONS = Number(process.env.MAX_SESSIONS) || 3;
const SESSION_IDLE_MS = Number(process.env.SESSION_IDLE_MS) || 15 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 60 * 1000;
const COOKIE_NAME = "ssn_sid";

const MIME_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".ico": "image/x-icon",
};

/** @type {Map<string, object>} */
const sessions = new Map();
let sharedBrowser = null;
let sharedBrowserPromise = null;

/**
 * Launch (or reuse) a single headless Chromium process shared across all students.
 * Each student gets their own isolated BrowserContext inside it.
 */
async function getSharedBrowser() {
    if (sharedBrowser && sharedBrowser.isConnected()) {
        return sharedBrowser;
    }

    if (!sharedBrowserPromise) {
        sharedBrowserPromise = chromium
            .launch({
                headless: true,
                args: [
                    "--no-sandbox",
                    "--disable-setuid-sandbox",
                    "--disable-dev-shm-usage",
                    "--disable-gpu",
                    "--disable-extensions",
                    "--disable-background-networking",
                ],
            })
            .then((browser) => {
                sharedBrowser = browser;
                browser.on("disconnected", () => {
                    if (sharedBrowser === browser) {
                        sharedBrowser = null;
                    }
                });
                return browser;
            })
            .finally(() => {
                sharedBrowserPromise = null;
            });
    }

    return sharedBrowserPromise;
}

function parseCookies(req) {
    const header = req.headers.cookie || "";
    const cookies = {};
    for (const part of header.split(";")) {
        const idx = part.indexOf("=");
        if (idx === -1) continue;
        const key = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (key) cookies[key] = decodeURIComponent(value);
    }
    return cookies;
}

function setSessionCookie(res, sid) {
    const parts = [
        `${COOKIE_NAME}=${encodeURIComponent(sid)}`,
        "HttpOnly",
        "SameSite=Lax",
        "Path=/",
    ];
    res.setHeader("Set-Cookie", parts.join("; "));
}

function createSessionObject(sid) {
    return {
        id: sid,
        browser: null,
        context: null,
        page: null,
        ownsBrowser: false,
        connected: false,
        userId: null,
        busy: false,
        currentCourse: null,
        scannedSections: null,
        cachedAllCourses: null,
        cachedMoodleCategories: new Map(),
        tempDir: path.join(SESSIONS_ROOT_DIR, sid),
        archivePaths: new Map(),
        logs: [],
        sseClients: new Set(),
        lastActive: Date.now(),
    };
}

/**
 * Return the existing session for this browser/phone, or create a new isolated one.
 */
function getOrCreateSession(req, res) {
    const cookies = parseCookies(req);
    let sid = cookies[COOKIE_NAME];

    if (sid && sessions.has(sid)) {
        const existing = sessions.get(sid);
        existing.lastActive = Date.now();
        return existing;
    }

    // Generate a safe UUID session ID.
    sid = crypto.randomUUID();
    const session = createSessionObject(sid);
    sessions.set(sid, session);
    setSessionCookie(res, sid);
    return session;
}

function getEffectiveSaveDir(session, requestedSaveDir) {
    // In production/cloud mode, always confine files to this student's private folder.
    if (IS_PROD) {
        return session.tempDir;
    }
    const trimmed = String(requestedSaveDir || "").trim();
    return trimmed || session.tempDir;
}

function emit(session, event, data) {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of session.sseClients) {
        try {
            res.write(payload);
        } catch {
            session.sseClients.delete(res);
        }
    }
}

function log(session, message, level = "info") {
    const clean = String(message).replace(/\x1b\[[0-9;]*m/g, "");
    const entry = {
        time: new Date().toLocaleTimeString("en-GB", { hour12: false }),
        level,
        message: clean,
    };
    session.logs.push(entry);
    if (session.logs.length > 200) {
        session.logs.shift();
    }
    emit(session, "log", entry);
    console.log(`[${entry.time}] [${session.id.slice(0, 6)}] ${entry.message}`);
}

function listSessionArchives(session) {
    const items = [];
    for (const [name, fullPath] of session.archivePaths.entries()) {
        if (!fs.existsSync(fullPath)) continue;
        const stat = fs.statSync(fullPath);
        items.push({
            filename: name,
            path: IS_PROD ? undefined : fullPath,
            sizeBytes: stat.size,
            updatedAt: stat.mtime.toISOString(),
            downloadUrl: `/api/archives/${encodeURIComponent(name)}`,
        });
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function getPublicStatus(session) {
    return {
        connected: session.connected,
        userId: session.userId,
        busy: session.busy,
        currentCourse: session.currentCourse,
        archives: listSessionArchives(session),
    };
}

/**
 * Close a single student's browser context and delete their temporary files.
 */
async function closeSession(session, { removeFiles = false } = {}) {
    if (session.context) {
        await session.context.close().catch(() => {});
    }
    if (session.ownsBrowser && session.browser) {
        await session.browser.close().catch(() => {});
    }

    session.context = null;
    session.page = null;
    session.browser = null;
    session.ownsBrowser = false;
    session.connected = false;
    session.userId = null;
    session.currentCourse = null;
    session.scannedSections = null;
    session.cachedAllCourses = null;
    session.cachedMoodleCategories.clear();

    if (removeFiles) {
        session.archivePaths.clear();
        session.logs = [];
        try {
            fs.rmSync(session.tempDir, { recursive: true, force: true });
        } catch {
            // Ignore cleanup errors
        }
    }

    emit(session, "status", getPublicStatus(session));
}

function countConnectedSessions() {
    let total = 0;
    for (const s of sessions.values()) {
        if (s.connected || s.busy) total++;
    }
    return total;
}

// Periodically clean up idle sessions so RAM and disk stay healthy on Render.
const cleanupTimer = setInterval(async () => {
    const now = Date.now();
    for (const [sid, session] of sessions.entries()) {
        if (session.busy) continue;
        if (now - session.lastActive > SESSION_IDLE_MS) {
            if (session.connected) {
                log(session, "Session expired due to inactivity.");
            }
            await closeSession(session, { removeFiles: true });
            if (session.sseClients.size === 0) {
                sessions.delete(sid);
            }
        }
    }
}, CLEANUP_INTERVAL_MS);
cleanupTimer.unref();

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
    const session = getOrCreateSession(req, res);

    // Per-user live SSE event stream
    if (req.method === "GET" && pathname === "/api/events") {
        res.writeHead(200, {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            Connection: "keep-alive",
        });
        res.write(`event: status\ndata: ${JSON.stringify(getPublicStatus(session))}\n\n`);
        for (const entry of session.logs.slice(-50)) {
            res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        }
        session.sseClients.add(res);
        req.on("close", () => session.sseClients.delete(res));
        return;
    }

    if (req.method === "GET" && pathname === "/api/status") {
        sendJson(res, 200, { ok: true, ...getPublicStatus(session) });
        return;
    }

    // Serve ZIP archive only if it belongs to this student's session.
    if (req.method === "GET" && pathname.startsWith("/api/archives/")) {
        const rawName = decodeURIComponent(pathname.slice("/api/archives/".length));
        const filename = path.basename(rawName);
        if (!filename.toLowerCase().endsWith(".zip")) {
            sendJson(res, 400, { ok: false, error: "Invalid archive name." });
            return;
        }
        const filePath = session.archivePaths.get(filename);
        if (!filePath || !fs.existsSync(filePath)) {
            sendJson(res, 404, { ok: false, error: "Archive not found for this session." });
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
        if (session.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        if (!session.connected && countConnectedSessions() >= MAX_SESSIONS) {
            sendJson(res, 503, {
                ok: false,
                error: "Server is busy right now. Please try again in a minute.",
            });
            return;
        }

        session.busy = true;
        emit(session, "status", getPublicStatus(session));
        try {
            const body = await readJsonBody(req);
            const digitalId = String(body.digitalId || "").trim();
            const password = String(body.password || "");
            const showBrowser = !IS_PROD && Boolean(body.showBrowser);

            if (!digitalId || !password) {
                throw new Error("SSN Digital ID and password are required.");
            }

            await closeSession(session);
            log(session, `Connecting to SSN LMS as ${digitalId}...`);

            // Reuse one shared Chromium for headless users; launch separately only if showBrowser is checked locally.
            const browserToReuse = showBrowser ? null : await getSharedBrowser();

            const result = await loginToLms({
                digitalId,
                password,
                headless: !showBrowser,
                browser: browserToReuse,
                onLog: (msg) => log(session, msg),
            });

            session.browser = result.browser;
            session.context = result.context;
            session.page = result.page;
            session.ownsBrowser = result.ownsBrowser;
            session.connected = true;
            session.userId = digitalId;

            if (result.ownsBrowser) {
                result.browser.on("disconnected", () => {
                    if (session.browser === result.browser) {
                        session.browser = null;
                        session.context = null;
                        session.page = null;
                        session.connected = false;
                        session.userId = null;
                        log(session, "Browser session closed.", "warn");
                        emit(session, "status", getPublicStatus(session));
                    }
                });
            }

            log(session, "Opening My Courses...");
            await session.page.goto(MY_COURSES_URL, {
                waitUntil: "domcontentloaded",
                timeout: 45000,
            }).catch(() => {});

            log(session, "Ready.", "success");
            sendJson(res, 200, { ok: true, ...getPublicStatus(session) });
        } catch (error) {
            log(session, `Login failed: ${error.message}`, "error");
            await closeSession(session);
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            session.busy = false;
            emit(session, "status", getPublicStatus(session));
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/logout") {
        await closeSession(session, { removeFiles: true });
        log(session, "Signed out and cleared session data.");
        sendJson(res, 200, { ok: true, ...getPublicStatus(session) });
        return;
    }

    if (req.method === "POST" && pathname === "/api/courses") {
        if (!session.connected || !session.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (session.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        session.busy = true;
        emit(session, "status", getPublicStatus(session));
        try {
            const body = await readJsonBody(req);
            const category = String(body.category || "all").trim();
            const forceRefresh = Boolean(body.forceRefresh);
            if (forceRefresh) {
                session.cachedAllCourses = null;
                session.cachedMoodleCategories.clear();
            }

            const cacheKey = category.toLowerCase();
            if (!forceRefresh && session.cachedMoodleCategories.has(cacheKey)) {
                const cached = session.cachedMoodleCategories.get(cacheKey);
                log(session, `Loaded ${cached.length} cached "${category}" course(s).`);
                sendJson(res, 200, { ok: true, category, courses: cached });
                return;
            }

            const courses = await listCoursesByCategory(session.page, category, {
                onLog: (msg) => log(session, msg),
            });
            session.cachedMoodleCategories.set(cacheKey, courses);
            sendJson(res, 200, { ok: true, category, courses });
        } catch (error) {
            log(session, `Failed to load courses: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            session.busy = false;
            emit(session, "status", getPublicStatus(session));
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/search") {
        if (!session.connected || !session.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (session.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        session.busy = true;
        emit(session, "status", getPublicStatus(session));
        try {
            const body = await readJsonBody(req);
            const courses = await searchCourses(session.page, body.courseName, {
                onLog: (msg) => log(session, msg),
            });
            sendJson(res, 200, { ok: true, courses });
        } catch (error) {
            log(session, `Search failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            session.busy = false;
            emit(session, "status", getPublicStatus(session));
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/scan") {
        if (!session.connected || !session.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (session.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        session.busy = true;
        emit(session, "status", getPublicStatus(session));
        try {
            const body = await readJsonBody(req);
            const courseName = String(body.courseName || "").trim();
            const courseUrl = String(body.courseUrl || "").trim();
            const saveDir = getEffectiveSaveDir(session, body.saveDir);

            if (!courseName || !courseUrl) {
                throw new Error("Course name and URL are required.");
            }

            log(session, `Opening course: ${courseName}`);
            await session.page.goto(courseUrl, {
                waitUntil: "domcontentloaded",
                timeout: 20000,
            });
            await session.page
                .locator('li.section, section.course-section, [data-for="section"], #region-main')
                .first()
                .waitFor({ state: "attached", timeout: 8000 })
                .catch(() => {});

            const scanResult = await scanCourseSections(session.page, courseName, { saveDir });
            session.currentCourse = {
                name: courseName,
                url: session.page.url(),
                folderPath: IS_PROD ? "Session temp storage (download as ZIP)" : scanResult.courseFolder,
            };
            session.scannedSections = scanResult.sections;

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
                session,
                `Found ${totalDocs} document(s) across ${summary.length} section(s) (${localDocs} already downloaded).`,
                "success"
            );

            const otherEntries = Object.entries(scanResult.otherActivityCounts || {});
            if (otherEntries.length > 0) {
                const details = otherEntries.map(([k, v]) => `${k}: ${v}`).join(", ");
                log(session, `Other links detected (not downloaded): ${details}`, "warn");
            }

            sendJson(res, 200, {
                ok: true,
                course: session.currentCourse,
                folderExists: scanResult.folderExists,
                sections: summary,
            });
        } catch (error) {
            log(session, `Scan failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            session.busy = false;
            emit(session, "status", getPublicStatus(session));
        }
        return;
    }

    if (req.method === "POST" && pathname === "/api/download") {
        if (!session.connected || !session.page) {
            sendJson(res, 401, { ok: false, error: "Connect to SSN LMS first." });
            return;
        }
        if (session.busy) {
            sendJson(res, 409, { ok: false, error: "Another operation is running." });
            return;
        }
        session.busy = true;
        emit(session, "status", getPublicStatus(session));
        try {
            const body = await readJsonBody(req);
            const courseName = String(
                body.courseName || session.currentCourse?.name || ""
            ).trim();
            const courseUrl = String(
                body.courseUrl || session.currentCourse?.url || ""
            ).trim();
            const selectedDocIds = Array.isArray(body.selectedDocIds)
                ? body.selectedDocIds.map(String)
                : null;
            const saveDir = getEffectiveSaveDir(session, body.saveDir);
            const pdfOnly = body.pdfOnly !== false;
            const makeZip = IS_PROD ? true : body.createZip !== false;

            if (!courseName || !courseUrl) {
                throw new Error("Select a course before downloading.");
            }

            if (!selectedDocIds || selectedDocIds.length === 0) {
                throw new Error("Select at least one document to download.");
            }

            const usePreScanned =
                session.currentCourse &&
                session.currentCourse.url === courseUrl &&
                Array.isArray(session.scannedSections);

            if (!usePreScanned) {
                await session.page.goto(courseUrl, { waitUntil: "domcontentloaded" });
                await session.page.waitForTimeout(800);
            }

            const result = await downloadCourseMaterials(session.page, courseName, {
                selectedDocIds,
                saveDir,
                pdfOnly,
                sections: usePreScanned ? session.scannedSections : null,
                onLog: (msg) => log(session, msg),
                onProgress: (progress) => emit(session, "progress", progress),
            });

            let archive = null;
            if (makeZip && result.filesDownloaded > 0) {
                const zipFilename = `${sanitizeName(courseName)}.zip`;
                const zipPath = path.join(result.saveRoot, zipFilename);
                log(session, `Creating archive: ${zipFilename}...`);
                const zipInfo = await createZipArchive(result.downloadRoot, zipPath);
                session.archivePaths.set(zipInfo.filename, zipInfo.zipPath);
                archive = {
                    filename: zipInfo.filename,
                    path: IS_PROD ? undefined : zipInfo.zipPath,
                    sizeBytes: zipInfo.sizeBytes,
                    downloadUrl: `/api/archives/${encodeURIComponent(zipInfo.filename)}`,
                };
                log(session, `Archive ready: ${zipInfo.filename}`, "success");
            }

            sendJson(res, 200, {
                ok: true,
                summary: {
                    courseName,
                    filesDownloaded: result.filesDownloaded,
                    filesSkipped: result.filesSkipped,
                    filesFailed: result.filesFailed,
                    downloadRoot: IS_PROD ? "Ready in Downloads tab" : result.downloadRoot,
                },
                archive,
                archives: listSessionArchives(session),
            });
        } catch (error) {
            log(session, `Download failed: ${error.message}`, "error");
            sendJson(res, 400, { ok: false, error: error.message });
        } finally {
            session.busy = false;
            emit(session, "status", getPublicStatus(session));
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
    console.log(`  SSN COURSE PORTAL (Multi-User)`);
    console.log(`  http://localhost:${PORT}`);
    console.log(`  Max concurrent sessions: ${MAX_SESSIONS}`);
    console.log(`========================================\n`);
});

async function shutdown() {
    console.log("\nShutting down...");
    clearInterval(cleanupTimer);
    for (const session of sessions.values()) {
        await closeSession(session, { removeFiles: true });
    }
    if (sharedBrowser) {
        await sharedBrowser.close().catch(() => {});
    }
    server.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
