const fs = require("fs");
const path = require("path");
const os = require("os");

/**
 * Make a filename or folder name safe for the filesystem.
 */
function sanitizeName(name) {
    return String(name || "")
        .replace(/[<>:"/\\|?*\x00-\x1F]/g, "_")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Resolve a user-provided save location (supports "~" for home directory).
 * Defaults to ./downloads when empty.
 */
function resolveSaveRoot(saveDir) {
    const trimmed = String(saveDir || "").trim();
    if (!trimmed) {
        return path.join(process.cwd(), "downloads");
    }
    if (trimmed === "~") {
        return os.homedir();
    }
    if (trimmed.startsWith("~/")) {
        return path.join(os.homedir(), trimmed.slice(2));
    }
    return path.resolve(trimmed);
}

/**
 * Create the course folder if it does not exist, or reuse the existing folder.
 */
function ensureCourseFolder(courseName, saveDir) {
    const saveRoot = resolveSaveRoot(saveDir);
    const courseFolder = path.join(saveRoot, sanitizeName(courseName));
    const existed = fs.existsSync(courseFolder);
    fs.mkdirSync(courseFolder, { recursive: true });
    return {
        saveRoot,
        courseFolder,
        created: !existed,
    };
}

/**
 * Return a list of lowercase filenames already saved in a section folder.
 */
function getExistingFiles(sectionFolder) {
    if (!fs.existsSync(sectionFolder)) {
        return [];
    }
    return fs
        .readdirSync(sectionFolder)
        .filter((file) => !fs.statSync(path.join(sectionFolder, file)).isDirectory())
        .map((file) => file.toLowerCase());
}

/**
 * Clean up Moodle activity link labels like "Unit 1 Notes\nFile".
 */
function cleanActivityName(rawText) {
    return String(rawText || "")
        .replace(/\b(file|folder)\s*$/i, "")
        .replace(/\s+/g, " ")
        .trim();
}

/**
 * Check if a Moodle resource label already matches a file saved locally.
 */
function isItemAlreadyDownloaded(itemName, existingFiles) {
    if (existingFiles.length === 0) return false;
    const normalized = sanitizeName(itemName).toLowerCase();
    if (!normalized) return false;

    return existingFiles.some((filename) => {
        const base = path.basename(filename, path.extname(filename)).toLowerCase();
        return filename === normalized || base === normalized || filename === `${normalized}.pdf`;
    });
}

function isPdfFile(filename, contentType) {
    if (path.extname(filename).toLowerCase() === ".pdf") return true;
    return Boolean(contentType && contentType.toLowerCase().includes("application/pdf"));
}

function extractFilenameFromUrl(fileUrl, fallbackName) {
    const urlObject = new URL(fileUrl);
    const rawFilename = decodeURIComponent(path.basename(urlObject.pathname));
    let filename = sanitizeName(rawFilename);

    if (!filename || filename === ".") {
        filename = `${sanitizeName(fallbackName || "document")}.pdf`;
    }

    return filename;
}

function extractFilenameFromHeaders(headers, fileUrl, fallbackName) {
    const disposition = headers["content-disposition"] || "";

    // RFC 5987 filename*=UTF-8''...
    const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;\r\n]+)/i);
    if (utf8Match && utf8Match[1]) {
        const decoded = sanitizeName(decodeURIComponent(utf8Match[1].trim()));
        if (decoded && decoded !== ".") return decoded;
    }

    // Standard filename="..." or filename=...
    const plainMatch = disposition.match(/filename\s*=\s*"?([^";\r\n]+)"?/i);
    if (plainMatch && plainMatch[1]) {
        const decoded = sanitizeName(plainMatch[1].trim());
        if (decoded && decoded !== ".") return decoded;
    }

    return extractFilenameFromUrl(fileUrl, fallbackName);
}

function isFileResponse(directRes) {
    const headers = directRes.headers();
    const contentType = (headers["content-type"] || "").toLowerCase();
    const disposition = (headers["content-disposition"] || "").toLowerCase();
    const url = directRes.url();

    if (disposition.includes("attachment") || disposition.includes("filename=")) {
        return true;
    }
    if (url.includes("/pluginfile.php/")) {
        return true;
    }
    if (contentType && !contentType.includes("text/html")) {
        return true;
    }
    return false;
}

function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Find Moodle course section containers across different themes
 * (Boost, Classic, Tiles, Flexsections, etc.).
 */
async function findCourseSectionLocators(page) {
    const candidates = [
        "li.section",
        "section.course-section",
        '[data-for="section"]',
        "div.section.main",
    ];

    for (const selector of candidates) {
        const locator = page.locator(selector);
        if ((await locator.count()) > 0) {
            return locator;
        }
    }

    // Fallback: treat the main content area as one section.
    return page.locator("#region-main, main").first();
}

/**
 * Summarize other Moodle activity types present on the course page
 * so we can immediately see if documents are stored under another activity type.
 */
async function summarizeOtherCourseLinks(page) {
    return page.evaluate(() => {
        const counts = {};
        const anchors = document.querySelectorAll("#region-main a[href], main a[href]");

        for (const a of anchors) {
            const href = a.getAttribute("href") || "";
            const modMatch = href.match(/\/mod\/([a-z0-9_]+)\/view\.php/i);
            if (modMatch) {
                const mod = modMatch[1].toLowerCase();
                if (mod === "resource" || mod === "folder" || mod === "assign") continue;
                counts[`mod/${mod}`] = (counts[`mod/${mod}`] || 0) + 1;
            } else if (/drive\.google\.com|docs\.google\.com/i.test(href)) {
                counts["google-drive"] = (counts["google-drive"] || 0) + 1;
            }
        }

        return counts;
    }).catch(() => ({}));
}

/**
 * Scan all sections and documents inside the currently opened course page.
 * Does NOT create any folders — only checks existing files if the folder already exists.
 */
async function scanCourseSections(page, courseName, options = {}) {
    const saveRoot = resolveSaveRoot(options.saveDir);
    const courseFolder = path.join(saveRoot, sanitizeName(courseName));
    const courseUrl = page.url();
    const sectionLocators = await findCourseSectionLocators(page);
    const sectionCount = await sectionLocators.count();
    const sections = [];
    const globalSeenUrls = new Set();

    for (let i = 0; i < sectionCount; i++) {
        const section = sectionLocators.nth(i);
        const heading = section
            .locator(".sectionname, .section-title, [data-for='section_title'], h2, h3, h4")
            .first();

        let sectionName = "";
        if (await heading.count()) {
            sectionName = (await heading.innerText()).replace(/\s+/g, " ").trim();
        }
        if (!sectionName) {
            sectionName = sectionCount === 1 ? "Course Materials" : `Section ${i + 1}`;
        }

        const safeSectionName = sanitizeName(sectionName) || `Section ${i + 1}`;
        const sectionFolder = path.join(courseFolder, safeSectionName);
        const existingFiles = getExistingFiles(sectionFolder);

        const links = section.locator(
            'a[href*="/mod/resource/view.php"], a[href*="/mod/folder/view.php"], a[href*="/mod/assign/view.php"], a[href*="/pluginfile.php/"]'
        );
        const linkCount = await links.count();
        const items = [];

        for (let j = 0; j < linkCount; j++) {
            const link = links.nth(j);
            const href = await link.getAttribute("href");
            if (!href) continue;

            const isResource = href.includes("/mod/resource/view.php");
            const isFolder = href.includes("/mod/folder/view.php");
            const isAssign = href.includes("/mod/assign/view.php");
            const isDirectFile = href.includes("/pluginfile.php/");
            if (!isResource && !isFolder && !isAssign && !isDirectFile) continue;

            const fullUrl = new URL(href, courseUrl).href;
            if (globalSeenUrls.has(fullUrl)) continue;
            globalSeenUrls.add(fullUrl);

            let rawName = cleanActivityName(await link.innerText());
            rawName = rawName.replace(/\bassignment\s*$/i, "").trim();
            if (!rawName && isDirectFile) {
                rawName = decodeURIComponent(path.basename(new URL(fullUrl).pathname));
            }
            const name =
                rawName ||
                (isFolder
                    ? "Folder"
                    : isAssign
                    ? "Lab / Assignment"
                    : isDirectFile
                    ? "Document"
                    : "Unnamed document");

            items.push({
                id: `${i}-${items.length}`,
                name,
                url: fullUrl,
                type: isFolder
                    ? "folder"
                    : isAssign
                    ? "assign"
                    : isDirectFile
                    ? "file"
                    : "resource",
                alreadyDownloaded: isItemAlreadyDownloaded(name, existingFiles),
            });
        }

        sections.push({
            index: i,
            name: sectionName,
            folderPath: sectionFolder,
            items,
        });
    }

    const otherActivityCounts = await summarizeOtherCourseLinks(page);

    return {
        saveRoot,
        courseFolder,
        folderExists: fs.existsSync(courseFolder),
        sections,
        otherActivityCounts,
    };
}

/**
 * Save a single file from a Moodle /pluginfile.php/ URL into sectionFolder.
 * Skips saving if a file with the exact same name already exists there.
 */
async function saveFileIfMissing(page, fileUrl, sectionFolder, fallbackName, pdfOnly, onLog) {
    const response = await page.context().request.get(fileUrl);
    if (!response.ok()) {
        throw new Error(`HTTP ${response.status()}`);
    }

    const contentType = response.headers()["content-type"] || "";
    const filename = extractFilenameFromUrl(fileUrl, fallbackName);

    if (pdfOnly && !isPdfFile(filename, contentType)) {
        onLog(`  Skipped non-PDF: ${filename}`);
        return { status: "skipped", reason: "non-pdf", filename };
    }

    fs.mkdirSync(sectionFolder, { recursive: true });
    const destination = path.join(sectionFolder, filename);

    // Check whether this exact file is already downloaded in the folder.
    if (fs.existsSync(destination)) {
        onLog(`  Already downloaded: ${filename}`);
        return { status: "skipped", reason: "exists", filename, path: destination };
    }

    const buffer = await response.body();
    fs.writeFileSync(destination, buffer);

    onLog(`  Saved: ${filename} (${formatBytes(buffer.length)})`);
    return { status: "downloaded", filename, path: destination };
}

/**
 * Download only the selected documents (creates the course folder here, not before).
 */
async function downloadCourseMaterials(page, courseName, options = {}) {
    const {
        selectedDocIds = null,
        saveDir = "",
        pdfOnly = true,
        onLog = console.log,
        onProgress = () => {},
        sections: preScannedSections = null,
    } = options;

    const { saveRoot, courseFolder, created } = ensureCourseFolder(courseName, saveDir);
    onLog(
        created
            ? `Created course folder: ${courseFolder}`
            : `Using existing course folder: ${courseFolder}`
    );

    const allSections =
        preScannedSections || (await scanCourseSections(page, courseName, { saveDir })).sections;
    const selectedSet = Array.isArray(selectedDocIds) ? new Set(selectedDocIds) : null;

    // Build flat queue of documents to fetch.
    const queue = [];
    for (const section of allSections) {
        const safeSectionName = sanitizeName(section.name) || `Section ${section.index + 1}`;
        const sectionFolder = path.join(courseFolder, safeSectionName);

        for (const item of section.items) {
            if (selectedSet && !selectedSet.has(item.id)) continue;
            queue.push({ sectionName: section.name, sectionFolder, item });
        }
    }

    onLog(`Selected ${queue.length} document(s) to process.`);

    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    const downloadedFiles = [];

    for (let i = 0; i < queue.length; i++) {
        const { sectionName, sectionFolder, item } = queue[i];
        onProgress({
            current: i + 1,
            total: queue.length,
            section: sectionName,
            item: item.name,
            downloaded,
            skipped,
            failed,
        });

        try {
            if (item.type === "file") {
                const result = await saveFileIfMissing(
                    page,
                    item.url,
                    sectionFolder,
                    item.name,
                    pdfOnly,
                    onLog
                );
                if (result.status === "downloaded") {
                    downloaded++;
                    downloadedFiles.push(result.path);
                } else {
                    skipped++;
                }
                continue;
            }

            if (item.type === "assign") {
                onLog(`Checking lab/assignment: ${item.name}`);
                await page.goto(item.url, { waitUntil: "domcontentloaded", timeout: 20000 });

                // Only grab instructor attachments (intro files), never student submissions.
                const attachLinks = page.locator(
                    'a[href*="/mod_assign/introattachment/"], ' +
                    '#intro a[href*="/pluginfile.php/"], ' +
                    '.activity-description a[href*="/pluginfile.php/"], ' +
                    '.fileuploadsubmission ~ a[href*="/mod_assign/intro/"]'
                );
                const count = await attachLinks.count();

                if (count === 0) {
                    onLog(`  Skipped (no instructor attachment): ${item.name}`);
                    skipped++;
                    continue;
                }

                const seenUrls = new Set();
                for (let k = 0; k < count; k++) {
                    const aLink = attachLinks.nth(k);
                    const href = await aLink.getAttribute("href");
                    if (!href) continue;

                    const fileUrl = new URL(href, page.url()).href;
                    if (seenUrls.has(fileUrl)) continue;
                    seenUrls.add(fileUrl);

                    const aText = cleanActivityName(await aLink.innerText());
                    const result = await saveFileIfMissing(
                        page,
                        fileUrl,
                        sectionFolder,
                        aText || item.name,
                        pdfOnly,
                        onLog
                    );

                    if (result.status === "downloaded") {
                        downloaded++;
                        downloadedFiles.push(result.path);
                    } else {
                        skipped++;
                    }
                }
                continue;
            }

            if (item.type === "folder") {
                onLog(`Opening folder: ${item.name}`);
                await page.goto(item.url, { waitUntil: "domcontentloaded" });
                await page.waitForTimeout(400);

                const fileLinks = page.locator('a[href*="/pluginfile.php/"]');
                const count = await fileLinks.count();

                if (count === 0) {
                    onLog(`  Skipped empty folder: ${item.name}`);
                    skipped++;
                    continue;
                }

                const seenUrls = new Set();
                for (let k = 0; k < count; k++) {
                    const fLink = fileLinks.nth(k);
                    const href = await fLink.getAttribute("href");
                    if (!href) continue;

                    const fileUrl = new URL(href, page.url()).href;
                    if (seenUrls.has(fileUrl)) continue;
                    seenUrls.add(fileUrl);

                    const fText = cleanActivityName(await fLink.innerText());
                    const result = await saveFileIfMissing(
                        page,
                        fileUrl,
                        sectionFolder,
                        fText || item.name,
                        pdfOnly,
                        onLog
                    );

                    if (result.status === "downloaded") {
                        downloaded++;
                        downloadedFiles.push(result.path);
                    } else {
                        skipped++;
                    }
                }
                continue;
            }

            // Standard Moodle file resource: try fast direct request first.
            const directRes = await page.context().request.get(item.url, {
                maxRedirects: 5,
            });

            if (directRes.ok() && isFileResponse(directRes)) {
                const headers = directRes.headers();
                const directType = headers["content-type"] || "";
                const filename = extractFilenameFromHeaders(
                    headers,
                    directRes.url(),
                    item.name
                );

                if (pdfOnly && !isPdfFile(filename, directType)) {
                    onLog(`  Skipped non-PDF: ${filename}`);
                    skipped++;
                    continue;
                }

                fs.mkdirSync(sectionFolder, { recursive: true });
                const destination = path.join(sectionFolder, filename);
                if (fs.existsSync(destination)) {
                    onLog(`  Already downloaded: ${filename}`);
                    skipped++;
                    continue;
                }

                const buffer = await directRes.body();
                fs.writeFileSync(destination, buffer);
                onLog(`  Saved: ${filename} (${formatBytes(buffer.length)})`);
                downloaded++;
                downloadedFiles.push(destination);
                continue;
            }

            // Fallback: open in browser and capture either a /pluginfile.php/ redirect
            // or a direct browser download event.
            let capturedDownload = null;
            const downloadPromise = page
                .waitForEvent("download", { timeout: 8000 })
                .then((dl) => {
                    capturedDownload = dl;
                    return dl;
                })
                .catch(() => null);

            await page
                .goto(item.url, { waitUntil: "domcontentloaded", timeout: 20000 })
                .catch((err) => {
                    if (!String(err.message || "").includes("Download is starting")) {
                        throw err;
                    }
                });

            await downloadPromise;

            if (capturedDownload) {
                const filename = sanitizeName(
                    capturedDownload.suggestedFilename() || `${item.name}.pdf`
                );
                if (pdfOnly && !isPdfFile(filename, "")) {
                    await capturedDownload.cancel().catch(() => {});
                    onLog(`  Skipped non-PDF: ${filename}`);
                    skipped++;
                    continue;
                }
                fs.mkdirSync(sectionFolder, { recursive: true });
                const destination = path.join(sectionFolder, filename);
                if (fs.existsSync(destination)) {
                    await capturedDownload.cancel().catch(() => {});
                    onLog(`  Already downloaded: ${filename}`);
                    skipped++;
                    continue;
                }
                await capturedDownload.saveAs(destination);
                const size = fs.statSync(destination).size;
                onLog(`  Saved: ${filename} (${formatBytes(size)})`);
                downloaded++;
                downloadedFiles.push(destination);
                continue;
            }

            const fileUrl = page.url();
            if (!fileUrl.includes("/pluginfile.php/")) {
                onLog(`  Skipped (not a direct file): ${item.name}`);
                skipped++;
                continue;
            }

            const result = await saveFileIfMissing(
                page,
                fileUrl,
                sectionFolder,
                item.name,
                pdfOnly,
                onLog
            );

            if (result.status === "downloaded") {
                downloaded++;
                downloadedFiles.push(result.path);
            } else {
                skipped++;
            }
        } catch (error) {
            failed++;
            onLog(`  Failed (${item.name}): ${error.message}`);
        }
    }

    onProgress({
        current: queue.length,
        total: queue.length,
        section: "Done",
        item: "",
        downloaded,
        skipped,
        failed,
    });

    onLog(`Complete: ${downloaded} downloaded, ${skipped} skipped, ${failed} failed.`);

    return {
        saveRoot,
        downloadRoot: courseFolder,
        filesDownloaded: downloaded,
        filesSkipped: skipped,
        filesFailed: failed,
        files: downloadedFiles,
    };
}

module.exports = {
    sanitizeName,
    resolveSaveRoot,
    ensureCourseFolder,
    scanCourseSections,
    downloadCourseMaterials,
};
