const readline = require("readline");

const MY_COURSES_URL = "https://lms.ssn.edu.in/my/courses.php";

const CATEGORY_MAP = {
    all: { value: "all", label: "All" },
    inprogress: { value: "inprogress", label: "In progress" },
    past: { value: "past", label: "Past" },
};

/**
 * Current active CSE courses.
 * For CSE, only courses matching these keywords appear under "In progress";
 * all other CSE courses are placed under "Past".
 * Add up to 2 more course names here whenever they are added for the semester.
 * Courses from other departments always use Moodle's normal categories.
 */
const CSE_IN_PROGRESS_KEYWORDS = [
    "compiler design",
    "computer graphics",
    "arm microcontroller",
    "arm micro controller",
    "linux kernel",
];

// Courses to always show under "Past" instead of "In progress".
const FORCE_PAST_KEYWORDS = [
    "biomedical",
    "total quality",
];

function isForcedPast(courseName) {
    const lowered = String(courseName || "").toLowerCase();
    return FORCE_PAST_KEYWORDS.some((keyword) => lowered.includes(keyword));
}

function isCseCourse(courseName) {
    const name = String(courseName || "");
    return /\bCSE[A-Z]?\b/i.test(name) || /^UCS\d{4}/i.test(name.trim());
}

function isCurrentCseCourse(courseName) {
    const lowered = String(courseName || "").toLowerCase();
    return CSE_IN_PROGRESS_KEYWORDS.some((keyword) => lowered.includes(keyword));
}

function askQuestion(question) {
    return new Promise((resolve) => {
        const rl = readline.createInterface({
            input: process.stdin,
            output: process.stdout,
        });

        rl.question(question, (answer) => {
            rl.close();
            resolve(answer);
        });
    });
}

/**
 * Make sure we are on Moodle's "My courses" page.
 */
async function openMyCourses(page) {
    if (!page.url().includes("/my/courses.php")) {
        try {
            await page.goto(MY_COURSES_URL, {
                waitUntil: "domcontentloaded",
                timeout: 45000,
            });
        } catch {
            // Retry once if Render/Moodle was briefly slow.
            await page.goto(MY_COURSES_URL, {
                waitUntil: "commit",
                timeout: 45000,
            });
        }
    }
    await page
        .locator('[data-region="courses-view"], #groupingdropdown, a[href*="/course/view.php"]')
        .first()
        .waitFor({ state: "attached", timeout: 15000 })
        .catch(() => {});
}

/**
 * Collect all unique course links currently visible on the page.
 */
async function extractVisibleCourses(page, filterText = "") {
    const query = filterText.trim().toLowerCase();

    // Prefer links inside Moodle's course overview container when present.
    const scopedLinks = page.locator(
        '[data-region="courses-view"] a[href*="/course/view.php"], .course-info-container a[href*="/course/view.php"]'
    );
    const links = (await scopedLinks.count()) > 0
        ? scopedLinks
        : page.locator('a[href*="/course/view.php"]');

    const count = await links.count();
    const courses = [];
    const seenUrls = new Set();

    for (let i = 0; i < count; i++) {
        const link = links.nth(i);
        const text = (await link.innerText()).replace(/\s+/g, " ").trim();
        const href = await link.getAttribute("href");

        if (!text || !href) continue;
        if (query && !text.toLowerCase().includes(query)) continue;

        const fullUrl = new URL(href, page.url()).href;
        if (seenUrls.has(fullUrl)) continue;

        seenUrls.add(fullUrl);
        courses.push({ name: text, url: fullUrl });
    }

    return courses;
}

/**
 * Fetch raw courses from a single Moodle grouping ("all" | "inprogress" | "past").
 */
async function fetchMoodleCategory(page, target) {
    await openMyCourses(page);

    // Clear any leftover search text so all courses in the category appear.
    const searchBox = page.getByRole("searchbox", { name: /search/i }).first();
    if (await searchBox.count()) {
        await searchBox.fill("");
    }

    // Click the Moodle grouping dropdown (e.g. "All", "In progress", "Past").
    const dropdownBtn = page.locator("#groupingdropdown").first();
    if (await dropdownBtn.count()) {
        await dropdownBtn.click({ force: true });
        await page.waitForTimeout(250);

        let option = page
            .locator(`[data-filter="grouping"][data-value="${target.value}"]`)
            .first();

        if (!(await option.count())) {
            option = page.getByRole("menuitem", { name: target.label, exact: true }).first();
        }

        if (!(await option.count())) {
            option = page.locator(".dropdown-item").filter({ hasText: target.label }).first();
        }

        if (await option.count()) {
            const visible = await option.isVisible().catch(() => false);
            if (visible) {
                await option.click();
            } else {
                await option.evaluate((node) => node.click());
            }

            await page
                .locator('[data-region="courses-view"] a[href*="/course/view.php"], .course-info-container a[href*="/course/view.php"]')
                .first()
                .waitFor({ state: "attached", timeout: 5000 })
                .catch(() => {});
            await page.waitForTimeout(800);
        }
    }

    // Try switching Moodle's "Show X per page" dropdown to "All" if present.
    const allLimitOption = page.locator('[data-limit="0"]').first();
    if (await allLimitOption.count()) {
        try {
            await allLimitOption.evaluate((node) => node.click());
            await page.waitForTimeout(700);
        } catch {
            // Fall through to pagination loop below.
        }
    }

    // Collect courses across all pagination pages so nothing is missed.
    const courseMap = new Map();
    const maxPages = 20;

    for (let pageNum = 1; pageNum <= maxPages; pageNum++) {
        const pageCourses = await extractVisibleCourses(page);
        let added = 0;

        for (const course of pageCourses) {
            if (!courseMap.has(course.url)) {
                courseMap.set(course.url, course);
                added++;
            }
        }

        const nextBtn = page
            .locator(
                '[data-region="paging-bar"] [data-control="next"]:not(.disabled) a, ' +
                '[data-region="paging-bar"] li.page-item:not(.disabled) [data-action="next"], ' +
                'a[aria-label*="Next page"]:not([aria-disabled="true"])'
            )
            .first();

        if (!(await nextBtn.count())) {
            break;
        }

        const isDisabled = await nextBtn.evaluate((el) => {
            const parent = el.closest("li, .page-item");
            return (
                el.getAttribute("aria-disabled") === "true" ||
                el.classList.contains("disabled") ||
                Boolean(parent && parent.classList.contains("disabled"))
            );
        }).catch(() => true);

        if (isDisabled || (pageNum > 1 && added === 0)) {
            break;
        }

        await nextBtn.evaluate((el) => el.click()).catch(() => {});
        await page.waitForTimeout(800);
    }

    let courses = Array.from(courseMap.values());

    if (courses.length === 0) {
        await page.waitForTimeout(1500);
        courses = await extractVisibleCourses(page);
    }

    return courses;
}

/**
 * Switch Moodle's Course overview dropdown to All, In progress, or Past.
 * Applies the CSE current-semester rule while leaving other departments untouched.
 */
async function listCoursesByCategory(page, category = "all", options = {}) {
    const { onLog = console.log } = options;
    const key = String(category || "all").toLowerCase().replace(/\s+/g, "");
    const target = CATEGORY_MAP[key] || CATEGORY_MAP.all;

    onLog(`Loading "${target.label}" courses...`);

    if (target.value === "all") {
        const courses = await fetchMoodleCategory(page, CATEGORY_MAP.all);
        onLog(`Found ${courses.length} course(s) in "All".`);
        return courses;
    }

    const moodleCourses = await fetchMoodleCategory(page, target);
    const allCourses = await fetchMoodleCategory(page, CATEGORY_MAP.all);

    const hasCseCourses = allCourses.some((c) => isCseCourse(c.name));
    if (!hasCseCourses) {
        onLog(`Found ${moodleCourses.length} course(s) in "${target.label}".`);
        return moodleCourses;
    }

    // Keep non-CSE courses as Moodle categorized them, except courses explicitly marked as past.
    const nonCseFromMoodle = moodleCourses.filter((c) => {
        if (isCseCourse(c.name)) return false;
        if (target.value === "inprogress" && isForcedPast(c.name)) return false;
        return true;
    });

    const forcedPastExtra =
        target.value === "past"
            ? allCourses.filter((c) => !isCseCourse(c.name) && isForcedPast(c.name))
            : [];

    // Apply CSE rule: only the active semester list is "In progress"; all other CSE courses are "Past".
    const cseFiltered = allCourses.filter((c) => {
        if (!isCseCourse(c.name)) return false;
        return target.value === "inprogress"
            ? isCurrentCseCourse(c.name)
            : !isCurrentCseCourse(c.name);
    });

    const merged = new Map();
    for (const c of [...cseFiltered, ...nonCseFromMoodle, ...forcedPastExtra]) {
        if (!merged.has(c.url)) merged.set(c.url, c);
    }

    const result = Array.from(merged.values());
    onLog(`Found ${result.length} course(s) in "${target.label}".`);
    return result;
}

/**
 * Search courses by name using Moodle's search box.
 */
async function searchCourses(page, courseName, options = {}) {
    const { onLog = console.log } = options;
    const query = String(courseName || "").trim();

    if (!query) {
        throw new Error("Please enter a course name to search.");
    }

    await openMyCourses(page);
    onLog(`Searching for: ${query}`);

    const searchBox = page.getByRole("searchbox", { name: /search/i }).first();
    await searchBox.waitFor({ state: "visible", timeout: 10000 });
    await searchBox.fill(query);
    await page.waitForTimeout(1500);

    const matches = await extractVisibleCourses(page, query);
    onLog(`Found ${matches.length} matching course(s).`);
    return matches;
}

async function findCourse(page, courseName) {
    const matches = await searchCourses(page, courseName);

    if (matches.length === 0) {
        console.log("No matching course found.");
        return null;
    }

    if (matches.length === 1) {
        console.log(`Course found: ${matches[0].name}`);
        return matches[0];
    }

    console.log("\nMultiple courses found:\n");
    matches.forEach((course, index) => {
        console.log(`${index + 1}. ${course.name}`);
    });
    console.log("");

    while (true) {
        const choice = await askQuestion(`Select a course (1-${matches.length}): `);
        const number = Number(choice);

        if (Number.isInteger(number) && number >= 1 && number <= matches.length) {
            return matches[number - 1];
        }

        console.log("Invalid choice. Please enter a valid number.");
    }
}

module.exports = {
    listCoursesByCategory,
    searchCourses,
    findCourse,
    MY_COURSES_URL,
};
