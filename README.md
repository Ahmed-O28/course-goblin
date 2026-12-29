# SSN Course Portal (Course Goblin)

A simple web portal for **SSN students** to sign into SSN LMS, browse their courses, pick the exact study materials they need (lecture notes, PDFs, folders, and lab/assignment attachments), and download them organized by section — or as a single ZIP file.

> **Privacy:** Your SSN Digital ID and password are only used in memory for the current session and are never saved to disk.

---

## Features

- Clean web dashboard — no command-line prompts needed
- Browse courses by **In progress**, **All**, and **Past**
- Works for theory, TCP, and laboratory courses (detects **Files**, **Folders**, direct PDF links, and **Lab/Assignment** attachments)
- Duplicate check — shows an **Already saved** badge and skips re-downloading existing files
- Choose a custom **Save Location** folder and optionally export as a **ZIP**
- Supports multiple isolated user sessions simultaneously
- Automatic cleanup when you sign out (or after 15 minutes of inactivity)

---

## Workflow

```mermaid
flowchart LR
    A["1. Sign In<br/>(SSN Digital ID & Password)"] --> B["2. Pick Category<br/>(In Progress / All / Past)"]
    B --> C["3. Open Course<br/>(Scans Sections & Docs)"]
    C --> D["4. Select Files<br/>& Save Location"]
    D --> E["5. Download<br/>(Folder + Optional ZIP)"]
```

1. **Sign In** — Enter your SSN Digital ID and password on the portal.
2. **Browse Courses** — Switch between **In progress**, **All**, or **Past**, or filter by name/code.
3. **Open a Course** — The app scans all sections and lists available files, folders, and lab attachments.
4. **Select & Choose Folder** — Tick only the documents you want, toggle **PDF only** / **Save as ZIP**, and optionally enter a custom folder path (defaults to `./downloads`).
5. **Download** — Folders are created only when you click **Download selected**, and existing files are automatically skipped.

---

## Run Locally

### Prerequisites
- [Node.js](https://nodejs.org/) v18 or higher (v20+ recommended)
- Git

### Steps

1. **Clone the repository**
   ```bash
   git clone https://github.com/Ahmed-O28/course-goblin.git
   cd course-goblin
   ```

2. **Install dependencies**
   ```bash
   npm install
   ```

3. **Install Chromium for Playwright** *(one-time setup)*
   ```bash
   npx playwright install chromium
   ```

4. **Start the app**
   ```bash
   npm start
   ```

5. **Open in your browser**
   ```text
   http://localhost:3000
   ```

To stop the server, press `Ctrl + C` in the terminal.

---

## Project Structure

```text
course-goblin/
├── public/              # Frontend UI (HTML, CSS, JS)
│   ├── index.html
│   ├── styles.css
│   └── app.js
├── src/
│   ├── app.js           # HTTP server, multi-user sessions, API & SSE logs
│   ├── lms/
│   │   ├── login.js         # Playwright login & session context
│   │   ├── courseFinder.js  # Course categories & search
│   │   └── downloader.js    # Scanning, duplicate checks & downloads
│   └── archive/
│       └── zipCreator.js    # ZIP packaging (archiver)
├── Dockerfile           # Container setup for cloud hosting (e.g. Render)
├── render.yaml          # Render Blueprint config
└── package.json
```

---

## Troubleshooting

- **Port `3000` already in use:**
  Stop the existing process with `pkill -f "node src/app.js"` or start on another port:
  ```bash
  PORT=3001 npm start
  ```
- **First login says session timed out:**
  The app automatically refreshes the Moodle session token and retries once.
- **Downloaded files location:**
  Saved inside `./downloads/` (or your custom Save Location) and ignored by Git.
