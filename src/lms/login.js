const { chromium } = require("playwright");
const readline = require("readline");

const LMS_LOGIN_URL = "https://lms.ssn.edu.in/login/index.php";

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
 * Log into SSN LMS.
 * Pass an existing Playwright `browser` to reuse a shared Chromium process
 * with an isolated incognito-like BrowserContext per user.
 */
async function loginToLms(options = {}) {
    const {
        digitalId: providedId,
        password: providedPassword,
        headless = false,
        browser: sharedBrowser = null,
        onLog = console.log,
    } = options;

    const digitalId = providedId ?? (await askQuestion("SSN Digital ID: "));
    const password = providedPassword ?? (await askQuestion("SSN Password: "));

    if (!digitalId || !password) {
        throw new Error("SSN Digital ID and password are required.");
    }

    const ownsBrowser = !sharedBrowser;
    if (ownsBrowser) {
        onLog("Launching browser...");
    }

    const browser = sharedBrowser || (await chromium.launch({ headless }));

    const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
        userAgent:
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30000);

    try {
        onLog("Opening SSN LMS login page...");

        await page.goto(LMS_LOGIN_URL, {
            waitUntil: "domcontentloaded",
            timeout: 30000,
        });

        onLog(`Loaded: ${page.url()} (${await page.title().catch(() => "untitled")})`);

        const usernameInput = page.locator('input[name="username"]').first();
        const passwordInput = page.locator('input[name="password"]').first();

        try {
            await usernameInput.waitFor({ state: "visible", timeout: 15000 });
        } catch {
            const snippet = await page
                .locator("body")
                .innerText()
                .then((t) => t.replace(/\s+/g, " ").trim().slice(0, 220))
                .catch(() => "");
            throw new Error(
                `Login form not found at ${page.url()} (title: "${await page.title().catch(() => "")}"). Page text: ${snippet || "empty"}`
            );
        }

        await usernameInput.fill(digitalId);
        await passwordInput.fill(password);

        onLog("Credentials entered. Submitting...");

        await page.locator('button[type="submit"]').click();

        // Wait until Moodle either leaves /login/ or shows a login error alert.
        await Promise.race([
            page.waitForURL((url) => !url.pathname.includes("/login/"), {
                timeout: 20000,
            }),
            page.locator(".loginerrors, .alert-danger, #loginerrormessage").first().waitFor({
                state: "visible",
                timeout: 20000,
            }),
        ]).catch(() => {});

        await page.waitForLoadState("domcontentloaded").catch(() => {});

        const currentUrl = page.url();
        onLog(`Current URL: ${currentUrl}`);

        if (currentUrl.includes("/login/")) {
            const errorBanner = page.locator(".loginerrors, .alert-danger, #loginerrormessage").first();
            const errorText = (await errorBanner.count())
                ? (await errorBanner.innerText()).replace(/\s+/g, " ").trim()
                : "";

            // Moodle occasionally returns a stale-session warning on the very first submit.
            if (errorText.toLowerCase().includes("session")) {
                onLog("Refreshing Moodle session token and retrying once...");
                await page.locator('input[name="username"]').first().fill(digitalId);
                await page.locator('input[name="password"]').first().fill(password);
                await page.locator('button[type="submit"]').click();
                await page
                    .waitForURL((url) => !url.pathname.includes("/login/"), { timeout: 15000 })
                    .catch(() => {});
                if (!page.url().includes("/login/")) {
                    onLog(`Current URL: ${page.url()}`);
                } else {
                    throw new Error(errorText || "Moodle reported a session problem during login.");
                }
            } else if (errorText) {
                throw new Error(errorText);
            } else {
                const pageText = (await page.locator("body").innerText()).toLowerCase();
                if (pageText.includes("session")) {
                    throw new Error("Moodle reported a session problem during login.");
                }
                throw new Error("Login did not complete. Moodle is still on the login page.");
            }
        }

        // After login succeeds, block heavy images/fonts in headless mode to speed up browsing.
        if (headless) {
            await page.route("**/*", (route) => {
                const type = route.request().resourceType();
                if (type === "image" || type === "media" || type === "font") {
                    return route.abort();
                }
                return route.continue();
            });
        }

        onLog("Login successful.");

        return {
            browser,
            context,
            page,
            ownsBrowser,
        };
    } catch (error) {
        await context.close().catch(() => {});
        if (ownsBrowser) {
            await browser.close().catch(() => {});
        }
        throw error;
    }
}

module.exports = {
    loginToLms,
    LMS_LOGIN_URL,
};
