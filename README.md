# UniVenue — Smart Campus Venue Availability & Booking

UniVenue is a pure **Node.js + Express** campus venue booking platform serving a fast Vanilla HTML + Tailwind CSS + ES Module frontend from `public/`. It runs cleanly in a single terminal on **port 3000** (`http://localhost:3000`).

- **3 Role-Protected Panels (no client-side role switcher):**
  1. **Admin Panel** — Email + Password + **6-digit Email OTP on every login** (enforced once `SMTP_PASS` is set). Full control over bookings, approvals, rooms, maintenance holds, usage analytics, activity history, and user roles.
  2. **Venue Booker Panel (Department Head / Organizer)** — Email + Password sign-in (with self-registration + Email OTP verification). Can browse rooms and **submit department booking requests** (`Pending` status). Cannot approve bookings, edit rooms, or access admin pages.
  3. **Viewer Panel** — **Email-based sign-in** (read-only access; strictly blocks Admin/Booker emails with `403`). Automatically subscribes to **live pop-up booking alerts & BCC email notifications** whenever venues are booked or updated (with an opt-in/out toggle in the notification bell).
- **Light & Dark Theme Toggle** — Sun/Moon toggle pinned in the top-right corner on both the login screen and the main app header.
- **Zero demo bookings or fake activity entries** — starts with a clean schedule and 8 customizable campus rooms.
- **Default Admin & SMTP Email:** `bravechitti@gmail.com`

---

## Run UniVenue in VS Code (Single Command)

### Prerequisites
- **Node.js** (v22+ recommended)
- **VS Code**

Open the project folder in VS Code (`File → Open Folder...`), open **Terminal → New Terminal**, and run:

```bash
npm install && npm run build && npm start
```

Or run in development mode (TypeScript server via `tsx`):

```bash
npm install && npm run build && npm run dev
```

Then open **`http://localhost:3000`** in your browser.

---

## Optional: Configure SMTP Email & Gemini AI in `.env`

Copy `.env.example` to `.env` in the project root:

- **macOS / Linux:** `cp .env.example .env`
- **Windows (PowerShell):** `copy .env.example .env`

Edit `.env`:

```env
# Optional: enables the Doc Helper tab
GEMINI_API_KEY=

# Same SMTP settings power Admin login OTP, Booker registration OTP & Viewer BCC alerts
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=bravechitti@gmail.com
SMTP_PASS=your_16_char_gmail_app_password
SMTP_FROM=UniVenue Campus <bravechitti@gmail.com>
```

How to get a Gmail App Password:
1. Open your Google Account → **Security** → enable **2-Step Verification**.
2. Search for **App passwords** and create one named `UniVenue`.
3. Paste the 16-character password into `SMTP_PASS` and restart the server.

> If `SMTP_PASS` is left empty, Admin sign-in still works (with a setup banner), Admin can manually verify Venue Bookers from **Admin → Users**, and Viewer notifications still appear live in-app.

---

## First-Time Setup & Using All 3 Panels

1. **First-time Admin setup:** On first visit to `http://localhost:3000`, create the primary Admin account (pre-filled with `bravechitti@gmail.com`). Once created, `/api/auth/setup-admin` permanently locks (`403`).
2. **Admin Login:** Select the **Admin** tab → enter email & password → enter the **6-digit login OTP** emailed to `bravechitti@gmail.com` (when SMTP is configured).
3. **Venue Booker Login / Registration:** Select the **Booker** tab → click **Register as Booker** (or sign in with email & password). Verify via Email OTP (or manually in **Admin → Users**).
4. **Viewer Login & Notifications:** Select the **Viewer** tab → enter any campus email address (Admin/Booker emails are blocked). Viewers receive **live pop-up notification toasts**, full alert history in the **Notification Bell**, and **BCC email alerts** when bookings are created or updated.

---

## Project Structure

- `server.ts` — Express server serving `/api/*` endpoints and static assets from `public/` on port `3000`
- `serverStore.ts` / `serverAuth.ts` — File-backed JSON store (`data/univenue_store.json`), scrypt password hashing, session tokens, OTPs, and SMTP mailer
- `scripts/build.mjs` — Compiles `src/index.css` via Tailwind v4 into `public/styles.css` and validates frontend modules
- `public/` — Pure Vanilla HTML/CSS/ES-Module UI (`index.html`, `styles.css`, `images/`, `js/`)
- `src/utils/scheduling.ts` & `src/utils/scheduling.test.ts` — Shared scheduling logic & unit tests

---

## Running Tests & Typechecking

```bash
npm test
npm run lint
```

---

## Troubleshooting

- **Reset all users & bookings:** Stop the server, delete `data/univenue_store.json`, and run `npm start` again.
- **SMTP error / no OTP emails arriving:** Confirm **`SMTP_HOST=smtp.gmail.com`** (NOT an email address), **`SMTP_PORT=587`**, **`SMTP_USER=bravechitti@gmail.com`**, and **`SMTP_PASS`** is a 16-character Google **App Password**. Restart the server after saving `.env`.
