const el = {
    authView: document.getElementById("authView"),
    portalView: document.getElementById("portalView"),
    loginForm: document.getElementById("loginForm"),
    loginAlert: document.getElementById("loginAlert"),
    loginBtn: document.getElementById("loginBtn"),
    loginStatusHint: document.getElementById("loginStatusHint"),
    digitalId: document.getElementById("digitalId"),
    password: document.getElementById("password"),
    togglePassword: document.getElementById("togglePassword"),

    homeNavBtn: document.getElementById("homeNavBtn"),
    navLinks: Array.from(document.querySelectorAll(".nav-link")),
    navArchiveCount: document.getElementById("navArchiveCount"),
    userAvatar: document.getElementById("userAvatar"),
    userLabel: document.getElementById("userLabel"),
    logoutBtn: document.getElementById("logoutBtn"),

    coursesView: document.getElementById("coursesView"),
    courseDetailView: document.getElementById("courseDetailView"),
    downloadsView: document.getElementById("downloadsView"),

    categoryBtns: Array.from(document.querySelectorAll(".seg-btn")),
    courseFilter: document.getElementById("courseFilter"),
    refreshCoursesBtn: document.getElementById("refreshCoursesBtn"),
    courseCountPill: document.getElementById("courseCountPill"),
    coursesStatusMsg: document.getElementById("coursesStatusMsg"),
    courseGrid: document.getElementById("courseGrid"),

    backToCoursesBtn: document.getElementById("backToCoursesBtn"),
    selectedCourseName: document.getElementById("selectedCourseName"),
    selectedCourseMeta: document.getElementById("selectedCourseMeta"),
    saveDir: document.getElementById("saveDir"),
    selectAllBtn: document.getElementById("selectAllBtn"),
    selectNewBtn: document.getElementById("selectNewBtn"),
    selectNoneBtn: document.getElementById("selectNoneBtn"),
    selectedCountPill: document.getElementById("selectedCountPill"),
    pdfOnly: document.getElementById("pdfOnly"),
    createZip: document.getElementById("createZip"),
    downloadBtn: document.getElementById("downloadBtn"),
    downloadProgressWrap: document.getElementById("downloadProgressWrap"),
    progressLabel: document.getElementById("progressLabel"),
    progressStats: document.getElementById("progressStats"),
    progressBar: document.getElementById("progressBar"),
    folderHint: document.getElementById("folderHint"),
    documentList: document.getElementById("documentList"),

    archiveCount: document.getElementById("archiveCount"),
    archiveList: document.getElementById("archiveList"),
    logConsole: document.getElementById("logConsole"),
    clearLogBtn: document.getElementById("clearLogBtn"),
    toast: document.getElementById("toast"),
};

const TILE_CLASSES = [
    "tile-blue",
    "tile-indigo",
    "tile-teal",
    "tile-sky",
    "tile-slate",
    "tile-emerald",
];

const appState = {
    connected: false,
    busy: false,
    activeCategory: "inprogress",
    activeView: "courses",
    courses: [],
    selectedCourse: null,
    sections: [],
};

let toastTimer = null;

function showToast(message) {
    el.toast.textContent = message;
    el.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        el.toast.classList.add("hidden");
    }, 3200);
}

function formatBytes(bytes) {
    if (!bytes) return "0 B";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Clean up Moodle's "UCS3663---Computer Graphics (TCP)---CSE---Section A" strings
 * into a human-friendly title, course code, and subtitle.
 */
function parseCourseName(rawName) {
    const cleaned = String(rawName || "").replace(/\s+/g, " ").trim();
    const parts = cleaned
        .split(/\s*-{2,}\s*/)
        .map((p) => p.trim())
        .filter(Boolean);

    if (parts.length >= 2) {
        const codeMatch = parts[0].match(/^([A-Z]{2,5}\d{3,4})\s*(.*)$/);
        const code = codeMatch ? codeMatch[1] : "";
        const title = codeMatch && codeMatch[2] ? codeMatch[2] : parts[1];
        const rest = codeMatch && codeMatch[2] ? parts.slice(1) : parts.slice(2);
        return {
            code,
            title: title || cleaned,
            meta: rest.join(" · "),
        };
    }

    const singleMatch = cleaned.match(/^([A-Z]{2,5}\d{3,4})\s+(.+)$/);
    if (singleMatch) {
        return {
            code: singleMatch[1],
            title: singleMatch[2],
            meta: "",
        };
    }

    return { code: "", title: cleaned, meta: "" };
}

function getInitials(text) {
    const words = String(text || "")
        .replace(/[^a-zA-Z0-9\s]/g, " ")
        .trim()
        .split(/\s+/)
        .filter(Boolean);
    if (words.length === 0) return "CS";
    if (words.length === 1) return words[0].slice(0, 2).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
}

function getUserDisplay(userId) {
    if (!userId) return { initials: "SS", label: "Student" };
    const short = userId.split("@")[0];
    const letters = short.replace(/[^a-zA-Z]/g, "").slice(0, 2).toUpperCase() || "SS";
    return { initials: letters, label: short };
}

function switchView(view) {
    appState.activeView = view;
    el.coursesView.classList.toggle("hidden", view !== "courses");
    el.courseDetailView.classList.toggle("hidden", view !== "course");
    el.downloadsView.classList.toggle("hidden", view !== "downloads");

    el.navLinks.forEach((btn) => {
        const target = btn.dataset.view;
        const active = target === view || (view === "course" && target === "courses");
        btn.classList.toggle("active", active);
    });
}

function appendLog(entry) {
    const row = document.createElement("div");
    row.className = `log-entry ${entry.level || "info"}`;

    const time = document.createElement("span");
    time.className = "log-time";
    time.textContent = entry.time || "";

    const msg = document.createElement("span");
    msg.className = "log-msg";
    msg.textContent = entry.message || "";

    row.appendChild(time);
    row.appendChild(msg);
    el.logConsole.appendChild(row);
    el.logConsole.scrollTop = el.logConsole.scrollHeight;
}

function updateSelectedCount() {
    const count = el.documentList.querySelectorAll('input[type="checkbox"]:checked').length;
    el.selectedCountPill.textContent = `${count} selected`;
    el.downloadBtn.disabled = appState.busy || count === 0;
}

function applyStatus(status) {
    appState.connected = Boolean(status.connected);
    appState.busy = Boolean(status.busy);

    if (appState.connected) {
        el.authView.classList.add("hidden");
        el.portalView.classList.remove("hidden");

        const user = getUserDisplay(status.userId);
        el.userAvatar.textContent = user.initials;
        el.userLabel.textContent = user.label;
    } else {
        el.portalView.classList.add("hidden");
        el.authView.classList.remove("hidden");
    }

    el.loginBtn.disabled = appState.busy;
    el.loginBtn.textContent = appState.busy ? "CONNECTING..." : "ENTER PORTAL →";
    el.refreshCoursesBtn.disabled = appState.busy;
    el.categoryBtns.forEach((btn) => {
        btn.disabled = appState.busy;
    });
    updateSelectedCount();

    if (Array.isArray(status.archives)) {
        renderArchives(status.archives);
    }
}

function renderArchives(archives) {
    el.archiveCount.textContent = String(archives.length);
    el.navArchiveCount.textContent = String(archives.length);
    el.archiveList.innerHTML = "";

    if (!archives.length) {
        el.archiveList.className = "archive-list empty-note";
        el.archiveList.textContent =
            "No ZIP archives created yet. Open a course and download files to generate one.";
        return;
    }

    el.archiveList.className = "archive-list";
    for (const item of archives) {
        const row = document.createElement("div");
        row.className = "archive-row";

        const info = document.createElement("div");
        const name = document.createElement("div");
        name.className = "archive-name";
        name.textContent = item.filename;

        const size = document.createElement("div");
        size.className = "archive-size";
        size.textContent = item.path
            ? `${formatBytes(item.sizeBytes)} · ${item.path}`
            : formatBytes(item.sizeBytes);

        info.appendChild(name);
        info.appendChild(size);

        const link = document.createElement("a");
        link.className = "btn btn-outline btn-sm";
        link.href = item.downloadUrl;
        link.textContent = "Download ZIP";

        row.appendChild(info);
        row.appendChild(link);
        el.archiveList.appendChild(row);
    }
}

function renderCourses() {
    const query = el.courseFilter.value.trim().toLowerCase();
    const visible = appState.courses.filter((c) =>
        c.name.toLowerCase().includes(query)
    );

    el.courseCountPill.textContent = `${visible.length} course${visible.length === 1 ? "" : "s"}`;
    el.courseGrid.innerHTML = "";

    if (!visible.length) {
        const empty = document.createElement("div");
        empty.className = "empty-card";
        empty.textContent = appState.courses.length
            ? "No courses match your search."
            : "No courses found in this category.";
        el.courseGrid.appendChild(empty);
        return;
    }

    visible.forEach((course, idx) => {
        const parsed = parseCourseName(course.name);
        const card = document.createElement("button");
        card.type = "button";
        card.className = "course-card";

        const top = document.createElement("div");
        top.className = "course-card-top";

        if (parsed.code) {
            const codePill = document.createElement("span");
            codePill.className = "course-code-pill";
            codePill.textContent = parsed.code;
            top.appendChild(codePill);
        }

        const title = document.createElement("div");
        title.className = "course-card-title";
        title.textContent = parsed.title;

        const meta = document.createElement("div");
        meta.className = "course-card-meta";

        const dept = document.createElement("span");
        dept.textContent = parsed.meta || "SSN LMS Course";

        const open = document.createElement("span");
        open.className = "open-link";
        open.textContent = "Open →";

        meta.appendChild(dept);
        meta.appendChild(open);

        if (parsed.code) {
            card.appendChild(top);
        }
        card.appendChild(title);
        card.appendChild(meta);
        card.addEventListener("click", () => {
            if (appState.busy) {
                showToast("Please wait for the current action to finish...");
                return;
            }
            selectCourse(course);
        });
        el.courseGrid.appendChild(card);
    });
}

function renderDocuments(sections) {
    el.documentList.innerHTML = "";
    appState.sections = sections;

    const nonEmpty = sections.filter((s) => s.items && s.items.length > 0);
    if (!nonEmpty.length) {
        const empty = document.createElement("div");
        empty.className = "empty-card";
        empty.textContent = "No downloadable files, folders, or lab attachments were found in this course.";
        el.documentList.appendChild(empty);
        updateSelectedCount();
        return;
    }

    for (const section of nonEmpty) {
        const card = document.createElement("div");
        card.className = "section-card";

        const head = document.createElement("div");
        head.className = "section-card-head";

        const h3 = document.createElement("h3");
        h3.textContent = section.name;

        const count = document.createElement("span");
        count.className = "section-count";
        count.textContent = `${section.items.length} item${section.items.length === 1 ? "" : "s"}`;

        head.appendChild(h3);
        head.appendChild(count);
        card.appendChild(head);

        for (const item of section.items) {
            const row = document.createElement("div");
            row.className = "doc-row";

            const label = document.createElement("label");
            const checkbox = document.createElement("input");
            checkbox.type = "checkbox";
            checkbox.value = item.id;
            checkbox.dataset.downloaded = item.alreadyDownloaded ? "1" : "0";
            // Always start unchecked so the user chooses what to download.
            checkbox.checked = false;
            checkbox.addEventListener("change", updateSelectedCount);

            const nameSpan = document.createElement("span");
            nameSpan.textContent = item.name;

            label.appendChild(checkbox);
            label.appendChild(nameSpan);

            const badges = document.createElement("div");
            badges.className = "doc-badges";

            if (item.type === "folder") {
                const b = document.createElement("span");
                b.className = "badge badge-folder";
                b.textContent = "Folder";
                badges.appendChild(b);
            } else if (item.type === "assign") {
                const b = document.createElement("span");
                b.className = "badge badge-assign";
                b.textContent = "Lab / Assign";
                badges.appendChild(b);
            } else {
                const b = document.createElement("span");
                b.className = "badge";
                b.textContent = "File";
                badges.appendChild(b);
            }

            if (item.alreadyDownloaded) {
                const b = document.createElement("span");
                b.className = "badge badge-local";
                b.textContent = "Already saved";
                badges.appendChild(b);
            }

            row.appendChild(label);
            row.appendChild(badges);
            card.appendChild(row);
        }

        el.documentList.appendChild(card);
    }

    updateSelectedCount();
}

function getSelectedDocIds() {
    return Array.from(
        el.documentList.querySelectorAll('input[type="checkbox"]:checked')
    ).map((cb) => cb.value);
}

async function apiPost(url, body = {}) {
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    const contentType = res.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
        throw new Error(
            res.status === 502 || res.status === 503 || res.status === 504
                ? `Server is waking up or restarting (HTTP ${res.status}). Wait a few seconds and try again.`
                : `Unexpected server response (HTTP ${res.status}).`
        );
    }
    const data = await res.json();
    if (!res.ok || !data.ok) {
        throw new Error(data.error || `Request failed (${res.status})`);
    }
    return data;
}

async function loadCourses(category, forceRefresh = false) {
    appState.activeCategory = category;
    el.categoryBtns.forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.category === category);
    });

    el.coursesStatusMsg.textContent = "Loading courses from SSN LMS...";
    el.coursesStatusMsg.classList.remove("hidden");

    try {
        const data = await apiPost("/api/courses", { category, forceRefresh });
        appState.courses = data.courses || [];
        el.coursesStatusMsg.classList.add("hidden");
        renderCourses();
    } catch (error) {
        el.coursesStatusMsg.textContent = `Could not load courses: ${error.message}`;
    }
}

async function selectCourse(course) {
    appState.selectedCourse = course;
    const parsed = parseCourseName(course.name);

    el.selectedCourseName.textContent = parsed.title;
    el.selectedCourseMeta.textContent = [parsed.code, parsed.meta]
        .filter(Boolean)
        .join(" · ") || course.name;
    el.folderHint.textContent = "";
    el.downloadProgressWrap.classList.add("hidden");

    el.documentList.innerHTML = "";
    const loading = document.createElement("div");
    loading.className = "empty-card";
    loading.textContent = "Scanning course materials...";
    el.documentList.appendChild(loading);

    switchView("course");
    updateSelectedCount();

    try {
        const data = await apiPost("/api/scan", {
            courseName: course.name,
            courseUrl: course.url,
            saveDir: el.saveDir.value.trim(),
        });
        const folderNote = data.folderExists
            ? "Existing folder found"
            : "Folder will be created when you click Download";
        el.folderHint.textContent = `${folderNote}: ${data.course.folderPath}`;
        renderDocuments(data.sections || []);
    } catch (error) {
        el.documentList.innerHTML = "";
        const err = document.createElement("div");
        err.className = "empty-card";
        err.textContent = `Could not scan this course: ${error.message}`;
        el.documentList.appendChild(err);
    }
}

// Event Listeners
el.togglePassword.addEventListener("click", () => {
    const hidden = el.password.type === "password";
    el.password.type = hidden ? "text" : "password";
    el.togglePassword.textContent = hidden ? "Hide" : "Show";
});

el.loginForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    el.loginAlert.classList.add("hidden");
    el.loginStatusHint.textContent = "Connecting to SSN LMS...";

    try {
        const status = await apiPost("/api/login", {
            digitalId: el.digitalId.value.trim(),
            password: el.password.value,
            showBrowser: false,
        });
        applyStatus(status);
        switchView("courses");
        await loadCourses(appState.activeCategory);
    } catch (error) {
        el.loginAlert.textContent = error.message;
        el.loginAlert.classList.remove("hidden");
        el.loginStatusHint.textContent = "Your password is never saved. It is only used for this session.";
    }
});

el.logoutBtn.addEventListener("click", async () => {
    try {
        const status = await apiPost("/api/logout");
        appState.courses = [];
        appState.selectedCourse = null;
        appState.sections = [];
        el.loginAlert.classList.add("hidden");
        el.password.value = "";
        el.loginStatusHint.textContent = "Your password is never saved. It is only used for this session.";
        applyStatus(status);
    } catch {
        // Logged via SSE
    }
});

el.homeNavBtn.addEventListener("click", () => switchView("courses"));
el.backToCoursesBtn.addEventListener("click", () => switchView("courses"));

el.navLinks.forEach((btn) => {
    btn.addEventListener("click", () => switchView(btn.dataset.view));
});

el.categoryBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
        if (!appState.connected || appState.busy) return;
        loadCourses(btn.dataset.category);
    });
});

el.courseFilter.addEventListener("input", renderCourses);

el.refreshCoursesBtn.addEventListener("click", () => {
    if (!appState.connected || appState.busy) return;
    loadCourses(appState.activeCategory, true);
});

el.selectAllBtn.addEventListener("click", () => {
    el.documentList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = true;
    });
    updateSelectedCount();
});

el.selectNewBtn.addEventListener("click", () => {
    el.documentList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = cb.dataset.downloaded !== "1";
    });
    updateSelectedCount();
});

el.selectNoneBtn.addEventListener("click", () => {
    el.documentList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = false;
    });
    updateSelectedCount();
});

el.downloadBtn.addEventListener("click", async () => {
    if (!appState.selectedCourse) return;
    const selectedDocIds = getSelectedDocIds();
    if (selectedDocIds.length === 0) {
        showToast("Please select at least one document.");
        return;
    }

    el.downloadProgressWrap.classList.remove("hidden");
    el.progressBar.style.width = "0%";
    el.progressLabel.textContent = "Starting download...";
    el.progressStats.textContent = "";

    try {
        const data = await apiPost("/api/download", {
            courseName: appState.selectedCourse.name,
            courseUrl: appState.selectedCourse.url,
            selectedDocIds,
            saveDir: el.saveDir.value.trim(),
            pdfOnly: el.pdfOnly.checked,
            createZip: el.createZip.checked,
        });

        el.progressBar.style.width = "100%";
        el.progressLabel.textContent = "Complete";
        el.progressStats.textContent =
            `${data.summary.filesDownloaded} saved · ${data.summary.filesSkipped} skipped · ${data.summary.filesFailed} failed`;

        if (data.archives) {
            renderArchives(data.archives);
        }

        showToast(
            data.archive
                ? `Downloaded ${data.summary.filesDownloaded} file(s) and saved ZIP.`
                : `Downloaded ${data.summary.filesDownloaded} file(s).`
        );

        // Mark downloaded items locally (instant, no slow extra Moodle re-scan needed).
        const selectedSet = new Set(selectedDocIds);
        el.documentList.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
            if (selectedSet.has(cb.value)) {
                cb.dataset.downloaded = "1";
                cb.checked = false;
                const row = cb.closest(".doc-row");
                const badges = row?.querySelector(".doc-badges");
                if (badges && !badges.querySelector(".badge-local")) {
                    const b = document.createElement("span");
                    b.className = "badge badge-local";
                    b.textContent = "Already saved";
                    badges.appendChild(b);
                }
            }
        });
        updateSelectedCount();

        if (data.archive) {
            el.folderHint.textContent = `ZIP ready: ${data.archive.filename} — open the Downloads tab to save it to your phone.`;
        }
    } catch (error) {
        el.progressLabel.textContent = "Download failed";
        el.progressStats.textContent = error.message;
        showToast(`Download failed: ${error.message}`);
    }
});

el.clearLogBtn.addEventListener("click", () => {
    el.logConsole.innerHTML = "";
});

// Live SSE stream
function initEvents() {
    const source = new EventSource("/api/events");

    source.addEventListener("status", (event) => {
        applyStatus(JSON.parse(event.data));
    });

    source.addEventListener("log", (event) => {
        appendLog(JSON.parse(event.data));
    });

    source.addEventListener("progress", (event) => {
        const p = JSON.parse(event.data);
        const pct = p.total > 0 ? Math.round((p.current / p.total) * 100) : 0;
        el.downloadProgressWrap.classList.remove("hidden");
        el.progressBar.style.width = `${pct}%`;
        el.progressLabel.textContent =
            p.section === "Done"
                ? "Finishing up..."
                : `Downloading ${p.current} of ${p.total} (${pct}%)`;
        el.progressStats.textContent =
            `${p.downloaded || 0} saved · ${p.skipped || 0} skipped · ${p.failed || 0} failed`;
    });
}

initEvents();
