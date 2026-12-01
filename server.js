import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import pg from "pg";
import { VALID_WORDS } from "./words.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function required(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Missing required environment variable: ${name}`);
    process.exit(1);
  }
  return value;
}

const PORT = Number(process.env.PORT || 3000);
const DATABASE_URL = required("DATABASE_URL");
const ADMIN_PASSWORD = required("ADMIN_PASSWORD");
const SESSION_SECRET = required("SESSION_SECRET");
const ANSWER = (process.env.WORDLE_ANSWER || "CAROL").trim().toUpperCase();
const PUZZLE_ID = (process.env.PUZZLE_ID || "day-1").trim();
const ALLOWED_DOMAINS = new Set(
  (process.env.ALLOWED_EMAIL_DOMAINS || "agilebits.com")
    .split(",")
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean),
);
const LOCAL_DEV = process.env.LOCAL_DEV === "true";
const MAX_ATTEMPTS = 6;
const WORD_LIST_URL =
  process.env.WORD_LIST_URL || "https://raw.githubusercontent.com/tabatkins/wordle-list/main/words";
const ENV_CLOSES_AT = process.env.CLOSES_AT ? new Date(process.env.CLOSES_AT) : null;
if (ENV_CLOSES_AT && Number.isNaN(ENV_CLOSES_AT.getTime())) {
  console.error("CLOSES_AT must be a date like 2026-12-01T17:00:00-05:00");
  process.exit(1);
}

async function getClosesAt() {
  const { rows } = await pool.query("SELECT closes_at FROM wordle_settings WHERE puzzle_id = $1", [PUZZLE_ID]);
  if (rows.length) return rows[0].closes_at ? new Date(rows[0].closes_at) : null;
  return ENV_CLOSES_AT;
}

async function isClosed() {
  const closesAt = await getClosesAt();
  return Boolean(closesAt) && Date.now() >= closesAt.getTime();
}

const SOLVE_PRIZE = Number(process.env.SOLVE_PRIZE || 2);
const FIRST_TRY_PRIZE = Number(process.env.FIRST_TRY_PRIZE || 5);

function prizeFor(solved, attempts) {
  if (!solved) return 0;
  return attempts === 1 ? FIRST_TRY_PRIZE : SOLVE_PRIZE;
}
const SESSION_COOKIE = "holiday_wordle_session";
const ADMIN_COOKIE = "holiday_wordle_admin";
const SESSION_DAYS = 7;

if (!/^[A-Z]{5}$/.test(ANSWER)) {
  console.error("WORDLE_ANSWER must be exactly five letters.");
  process.exit(1);
}
VALID_WORDS.add(ANSWER);

async function loadFullWordList() {
  try {
    const response = await fetch(WORD_LIST_URL, { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const text = await response.text();
    let added = 0;
    for (const word of text.split(/\s+/)) {
      const upper = word.trim().toUpperCase();
      if (/^[A-Z]{5}$/.test(upper) && !VALID_WORDS.has(upper)) {
        VALID_WORDS.add(upper);
        added += 1;
      }
    }
    console.log(`Loaded full word list: ${VALID_WORDS.size} words (${added} added).`);
  } catch (error) {
    console.warn(`Could not load full word list, using bundled list of ${VALID_WORDS.size} words.`, error.message);
  }
}

const pool = new pg.Pool({
  connectionString: DATABASE_URL,
  ssl: process.env.DATABASE_SSL === "true" ? { rejectUnauthorized: false } : false,
});

const SCHEMA = `
CREATE TABLE IF NOT EXISTS wordle_games (
  id SERIAL PRIMARY KEY,
  puzzle_id TEXT NOT NULL,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  guesses TEXT[] NOT NULL DEFAULT '{}',
  solved BOOLEAN NOT NULL DEFAULT FALSE,
  completed BOOLEAN NOT NULL DEFAULT FALSE,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  UNIQUE (puzzle_id, email)
);

CREATE TABLE IF NOT EXISTS wordle_settings (
  puzzle_id TEXT PRIMARY KEY,
  closes_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

function statusForGuess(guess, target) {
  const statuses = Array(5).fill("absent");
  const remaining = {};
  for (let i = 0; i < 5; i += 1) {
    if (guess[i] === target[i]) {
      statuses[i] = "correct";
    } else {
      remaining[target[i]] = (remaining[target[i]] || 0) + 1;
    }
  }
  for (let i = 0; i < 5; i += 1) {
    if (statuses[i] === "correct") continue;
    if ((remaining[guess[i]] || 0) > 0) {
      statuses[i] = "present";
      remaining[guess[i]] -= 1;
    }
  }
  return statuses;
}

function serializeGame(row) {
  const guesses = row?.guesses || [];
  return {
    rows: guesses.map((guess) => ({ guess, statuses: statusForGuess(guess, ANSWER) })),
    attempts: guesses.length,
    maxAttempts: MAX_ATTEMPTS,
    solved: Boolean(row?.solved),
    completed: Boolean(row?.completed),
  };
}

function sign(value) {
  return crypto.createHmac("sha256", SESSION_SECRET).update(value).digest("base64url");
}

function createSignedToken(data) {
  const payload = Buffer.from(
    JSON.stringify({ ...data, exp: Date.now() + SESSION_DAYS * 86400000 }),
  ).toString("base64url");
  return `${payload}.${sign(payload)}`;
}

function parseCookies(header = "") {
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

function readSignedToken(req, cookieName) {
  const token = parseCookies(req.headers.cookie)[cookieName];
  if (!token) return null;
  const [payload, signature] = token.split(".");
  if (!payload || !signature) return null;
  const actual = Buffer.from(signature);
  const expected = Buffer.from(sign(payload));
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function readSession(req) {
  const data = readSignedToken(req, SESSION_COOKIE);
  if (!data?.email) return null;
  return { email: data.email, name: data.name || data.email };
}

function readAdmin(req) {
  return readSignedToken(req, ADMIN_COOKIE)?.admin === true;
}

function cookieOptions() {
  return {
    httpOnly: true,
    secure: !LOCAL_DEV,
    sameSite: "lax",
    maxAge: SESSION_DAYS * 86400000,
    path: "/",
  };
}

function passwordMatches(input) {
  const a = crypto.createHash("sha256").update(String(input)).digest();
  const b = crypto.createHash("sha256").update(ADMIN_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

function requireUser(req, res, next) {
  const user = readSession(req);
  if (!user) {
    res.status(401).json({ error: "Please sign in to play." });
    return;
  }
  req.user = user;
  next();
}

function requireAdmin(req, res, next) {
  if (!readAdmin(req)) {
    res.status(403).json({ error: "Admin access required." });
    return;
  }
  next();
}

function validatePlayer(body) {
  const name = String(body?.name || "").trim().replace(/\s+/g, " ");
  const email = String(body?.email || "").trim().toLowerCase();
  const domain = email.split("@")[1] || "";
  if (name.length < 2 || name.length > 60) {
    throw new Error("Please enter your full name.");
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("Please enter a valid email address.");
  }
  if (!ALLOWED_DOMAINS.has(domain)) {
    throw new Error(`Please use your work email (${[...ALLOWED_DOMAINS].map((d) => `@${d}`).join(" or ")}).`);
  }
  return { email, name };
}

async function ensureGame(client, user) {
  await client.query(
    `INSERT INTO wordle_games (puzzle_id, email, name)
     VALUES ($1, $2, $3)
     ON CONFLICT (puzzle_id, email) DO NOTHING`,
    [PUZZLE_ID, user.email, user.name],
  );
}

function csvCell(value) {
  const text = value === null || value === undefined ? "" : String(value);
  return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

async function getAdminResults() {
  const { rows } = await pool.query(
    `SELECT name, email, cardinality(guesses) AS attempts, solved, completed, started_at, completed_at
     FROM wordle_games
     WHERE puzzle_id = $1
     ORDER BY solved DESC, cardinality(guesses) ASC, completed_at ASC NULLS LAST, name ASC`,
    [PUZZLE_ID],
  );
  let solvedRank = 0;
  return rows.map((row) => {
    const attempts = Number(row.attempts || 0);
    const rank = row.solved ? (solvedRank += 1) : null;
    const prize = prizeFor(row.solved, attempts);
    let status = "Opened only";
    if (row.solved) status = "Solved";
    else if (row.completed) status = "Not solved";
    else if (attempts > 0) status = "In progress";
    return {
      name: row.name,
      email: row.email,
      attempts,
      solved: row.solved,
      status,
      startedAt: row.started_at,
      completedAt: row.completed_at,
      rank,
      totalBonusly: prize,
    };
  });
}

const app = express();
app.set("trust proxy", 1);
app.use(express.json({ limit: "10kb" }));
app.use(express.static(path.join(__dirname, "public")));

app.get("/healthz", async (_req, res) => {
  await pool.query("SELECT 1");
  res.json({ ok: true });
});

app.get("/api/config", async (_req, res, next) => {
  try {
  const closesAt = await getClosesAt();
  res.json({
    allowedDomains: [...ALLOWED_DOMAINS],
    maxAttempts: MAX_ATTEMPTS,
    closesAt: closesAt ? closesAt.toISOString() : null,
    closed: Boolean(closesAt) && Date.now() >= closesAt.getTime(),
  });
  } catch (error) {
    next(error);
  }
});

app.post("/api/auth/email", async (req, res, next) => {
  try {
    const player = validatePlayer(req.body);
    const existing = await pool.query(
      "SELECT name FROM wordle_games WHERE puzzle_id = $1 AND email = $2",
      [PUZZLE_ID, player.email],
    );
    const user = { email: player.email, name: existing.rows[0]?.name || player.name };
    res.cookie(SESSION_COOKIE, createSignedToken(user), cookieOptions());
    res.json({ user });
  } catch (error) {
    if (error instanceof Error && !("code" in error)) {
      res.status(400).json({ error: error.message });
      return;
    }
    next(error);
  }
});

app.post("/api/admin/login", (req, res) => {
  if (!passwordMatches(req.body?.password || "")) {
    res.status(401).json({ error: "Incorrect organizer password." });
    return;
  }
  res.cookie(ADMIN_COOKIE, createSignedToken({ admin: true }), cookieOptions());
  res.json({ ok: true });
});

app.post("/api/logout", (_req, res) => {
  res.clearCookie(SESSION_COOKIE, { path: "/" });
  res.clearCookie(ADMIN_COOKIE, { path: "/" });
  res.json({ ok: true });
});

app.get("/api/me", (req, res) => {
  res.json({ user: readSession(req), isAdmin: readAdmin(req) });
});

app.get("/api/game", requireUser, async (req, res, next) => {
  try {
    const closed = await isClosed();
    if (!closed) await ensureGame(pool, req.user);
    const { rows } = await pool.query(
      "SELECT * FROM wordle_games WHERE puzzle_id = $1 AND email = $2",
      [PUZZLE_ID, req.user.email],
    );
    res.json({ game: serializeGame(rows[0]), closed });
  } catch (error) {
    next(error);
  }
});

app.post("/api/guess", requireUser, async (req, res, next) => {
  const guess = String(req.body?.guess || "").trim().toUpperCase();
  let closed;
  try {
    closed = await isClosed();
  } catch (error) {
    next(error);
    return;
  }
  if (closed) {
    res.status(403).json({ error: "This Wordle is closed. Submissions are no longer accepted.", closed: true });
    return;
  }
  if (!/^[A-Z]{5}$/.test(guess)) {
    res.status(400).json({ error: "Your guess must contain five letters." });
    return;
  }
  if (!VALID_WORDS.has(guess)) {
    res.status(400).json({ error: "That is not in the word list. Try another five-letter word." });
    return;
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await ensureGame(client, req.user);
    const { rows } = await client.query(
      "SELECT * FROM wordle_games WHERE puzzle_id = $1 AND email = $2 FOR UPDATE",
      [PUZZLE_ID, req.user.email],
    );
    const game = rows[0];
    if (game.completed) {
      await client.query("ROLLBACK");
      res.status(409).json({ error: "You have already completed this Wordle.", game: serializeGame(game) });
      return;
    }

    const guesses = [...game.guesses, guess];
    const solved = guess === ANSWER;
    const completed = solved || guesses.length >= MAX_ATTEMPTS;
    const updated = await client.query(
      `UPDATE wordle_games
       SET guesses = $1,
           solved = $2::boolean,
           completed = $3::boolean,
           completed_at = CASE WHEN $3::boolean THEN NOW() ELSE NULL END
       WHERE id = $4
       RETURNING *`,
      [guesses, solved, completed, game.id],
    );
    await client.query("COMMIT");
    res.json({ game: serializeGame(updated.rows[0]) });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

app.get("/api/leaderboard", async (req, res, next) => {
  try {
    const viewer = readSession(req);
    const leaders = await pool.query(
      `SELECT name, email, cardinality(guesses) AS attempts, completed_at
       FROM wordle_games
       WHERE puzzle_id = $1 AND solved
       ORDER BY cardinality(guesses) ASC, completed_at ASC
       LIMIT 200`,
      [PUZZLE_ID],
    );
    const stats = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE cardinality(guesses) > 0) AS participants,
         COUNT(*) FILTER (WHERE solved) AS solved
       FROM wordle_games
       WHERE puzzle_id = $1`,
      [PUZZLE_ID],
    );
    res.json({
      leaders: leaders.rows.map((row, index) => ({
        rank: index + 1,
        name: row.name,
        attempts: Number(row.attempts),
        completedAt: row.completed_at,
        isYou: Boolean(viewer) && row.email === viewer.email,
        prize: prizeFor(true, Number(row.attempts)),
      })),
      participants: Number(stats.rows[0].participants),
      solved: Number(stats.rows[0].solved),
      solvePrize: SOLVE_PRIZE,
      firstTryPrize: FIRST_TRY_PRIZE,
    });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/results", requireAdmin, async (_req, res, next) => {
  try {
    res.json({ results: await getAdminResults() });
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/results.csv", requireAdmin, async (_req, res, next) => {
  try {
    const results = await getAdminResults();
    const header = [
      "Name",
      "Email",
      "Status",
      "Attempts",
      "Started at",
      "Completed at",
      "Leaderboard rank",
      "Bonusly prize",
    ];
    const lines = [header.join(",")].concat(
      results.map((row) =>
        [
          row.name,
          row.email,
          row.status,
          row.attempts,
          row.startedAt?.toISOString?.() || row.startedAt,
          row.completedAt?.toISOString?.() || row.completedAt || "",
          row.rank ?? "",
          row.totalBonusly,
        ]
          .map(csvCell)
          .join(","),
      ),
    );
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="holiday-wordle-${PUZZLE_ID}.csv"`);
    res.send(lines.join("\n"));
  } catch (error) {
    next(error);
  }
});

app.get("/api/admin/settings", requireAdmin, async (_req, res, next) => {
  try {
    const closesAt = await getClosesAt();
    res.json({ closesAt: closesAt ? closesAt.toISOString() : null });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/settings", requireAdmin, async (req, res, next) => {
  try {
    const raw = req.body?.closesAt;
    let closesAt = null;
    if (raw !== null && raw !== undefined && raw !== "") {
      closesAt = new Date(String(raw));
      if (Number.isNaN(closesAt.getTime())) {
        res.status(400).json({ error: "Please choose a valid date and time." });
        return;
      }
    }
    await pool.query(
      `INSERT INTO wordle_settings (puzzle_id, closes_at, updated_at)
       VALUES ($1, $2, NOW())
       ON CONFLICT (puzzle_id) DO UPDATE SET closes_at = EXCLUDED.closes_at, updated_at = NOW()`,
      [PUZZLE_ID, closesAt],
    );
    res.json({ closesAt: closesAt ? closesAt.toISOString() : null });
  } catch (error) {
    next(error);
  }
});

app.post("/api/admin/reset", requireAdmin, async (req, res, next) => {
  try {
    const email = String(req.body?.email || "").trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: "Enter an email address to reset." });
      return;
    }
    const result = await pool.query("DELETE FROM wordle_games WHERE puzzle_id = $1 AND email = $2", [
      PUZZLE_ID,
      email,
    ]);
    res.json({ ok: true, deleted: result.rowCount });
  } catch (error) {
    next(error);
  }
});

app.use((error, _req, res, _next) => {
  console.error(error);
  res.status(500).json({ error: "Something went wrong. Please try again." });
});

await pool.query(SCHEMA);
await loadFullWordList();
app.listen(PORT, () => {
  console.log(`Holiday Wordle listening on port ${PORT} for puzzle ${PUZZLE_ID}`);
});
