const state = {
  config: null,
  user: null,
  isAdmin: false,
  closed: false,
  game: null,
  current: "",
  busy: false,
};

const KEYS = [
  ..."QWERTYUIOP".split(""),
  ..."ASDFGHJKL".split(""),
  "DELETE",
  ..."ZXCVBNM".split(""),
  "ENTER",
];

const $ = (id) => document.getElementById(id);

async function api(path, options = {}) {
  const response = await fetch(path, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || "Request failed.");
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}

function setMessage(text) {
  $("message").textContent = text;
}

function show(id, visible) {
  $(id).classList.toggle("hidden", !visible);
}

function renderSignIn() {
  show("signin-panel", true);
  show("game-layout", false);
  $("player-name").focus();
}

async function handleStart() {
  $("signin-error").textContent = "";
  const button = $("start-button");
  button.disabled = true;
  try {
    const data = await api("/api/auth/email", {
      method: "POST",
      body: JSON.stringify({ name: $("player-name").value, email: $("player-email").value }),
    });
    state.user = data.user;
    await startGame();
  } catch (error) {
    $("signin-error").textContent = error.message;
  } finally {
    button.disabled = false;
  }
}

$("start-button").addEventListener("click", handleStart);
for (const id of ["player-name", "player-email"]) {
  $(id).addEventListener("keydown", (event) => {
    if (event.key === "Enter") handleStart();
  });
}

async function startGame() {
  show("signin-panel", false);
  show("game-layout", true);
  const data = await api("/api/game");
  state.game = data.game;
  renderGame();
  if (state.closed && !state.game.completed) {
    setMessage(
      state.game.attempts > 0
        ? "This Wordle is closed. Your game was not finished before the deadline."
        : "This Wordle is closed. Thanks for checking in!",
    );
  } else if (state.game.solved) {
    setMessage(`You solved it in ${state.game.attempts} of ${state.game.maxAttempts} attempts. Your result is recorded.`);
  } else if (state.game.completed) {
    setMessage("You have used all six attempts. Your result is recorded.");
  } else if (state.game.attempts > 0) {
    setMessage("Welcome back. Your previous guesses have been restored.");
  } else {
    setMessage("Enter a five-letter holiday word to begin.");
  }
  await Promise.all([loadLeaderboard(), state.isAdmin ? loadAdmin() : Promise.resolve()]);
}

function keyboardStatuses() {
  const statuses = {};
  const rank = { absent: 1, present: 2, correct: 3 };
  for (const row of state.game?.rows || []) {
    row.guess.split("").forEach((letter, index) => {
      const status = row.statuses[index];
      if (!statuses[letter] || rank[status] > rank[statuses[letter]]) statuses[letter] = status;
    });
  }
  return statuses;
}

function renderGame() {
  const game = state.game;
  const board = $("board");
  board.replaceChildren();
  for (let rowIndex = 0; rowIndex < game.maxAttempts; rowIndex += 1) {
    const savedRow = game.rows[rowIndex];
    const guess = savedRow?.guess || (rowIndex === game.rows.length && !game.completed ? state.current : "");
    for (let column = 0; column < 5; column += 1) {
      const tile = document.createElement("div");
      const letter = guess[column] || "";
      const status = savedRow?.statuses[column];
      tile.className = `tile ${status || ""} ${letter && !status ? "filled" : ""}`;
      tile.textContent = letter;
      tile.setAttribute("aria-label", `${letter || "Empty"}${status ? `, ${status}` : ""}`);
      board.appendChild(tile);
    }
  }

  $("attempts").textContent = `Attempts: ${game.attempts} of ${game.maxAttempts}`;
  const statuses = keyboardStatuses();
  const keyboard = $("keyboard");
  keyboard.replaceChildren();
  for (const key of KEYS) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `key ${statuses[key] || ""} ${key.length > 1 ? "wide" : ""} ${key === "ENTER" ? "enter" : ""}`;
    button.textContent = key === "DELETE" ? "Delete" : key === "ENTER" ? "Enter" : key;
    button.disabled = game.completed || state.busy || state.closed;
    button.setAttribute("aria-label", key.length > 1 ? key.toLowerCase() : `Letter ${key}`);
    button.addEventListener("click", () => handleKey(key));
    keyboard.appendChild(button);
  }
}

async function submitGuess() {
  if (state.current.length !== 5) {
    setMessage("Your guess must contain five letters.");
    return;
  }
  state.busy = true;
  renderGame();
  try {
    const data = await api("/api/guess", {
      method: "POST",
      body: JSON.stringify({ guess: state.current }),
    });
    state.game = data.game;
    state.current = "";
    if (state.game.solved) {
      setMessage(`Solved in ${state.game.attempts} of ${state.game.maxAttempts} attempts. Your result is recorded.`);
      celebrate();
    } else if (state.game.completed) {
      setMessage("No attempts left. Your result is recorded.");
    } else {
      setMessage("Keep going. You are getting warmer.");
    }
    await Promise.all([loadLeaderboard(), state.isAdmin ? loadAdmin() : Promise.resolve()]);
  } catch (error) {
    if (error.data?.game) state.game = error.data.game;
    if (error.data?.closed) markClosed();
    setMessage(error.message);
  } finally {
    state.busy = false;
    renderGame();
  }
}

function handleKey(key) {
  if (!state.game || state.game.completed || state.busy || state.closed) return;
  if (key === "ENTER") {
    submitGuess();
    return;
  }
  if (key === "DELETE") {
    state.current = state.current.slice(0, -1);
  } else if (/^[A-Z]$/.test(key) && state.current.length < 5) {
    state.current += key;
  }
  renderGame();
}

document.addEventListener("keydown", (event) => {
  if (event.target instanceof HTMLInputElement || $("game-layout").classList.contains("hidden")) return;
  if (event.key === "Enter") handleKey("ENTER");
  else if (event.key === "Backspace") handleKey("DELETE");
  else if (/^[a-zA-Z]$/.test(event.key)) handleKey(event.key.toUpperCase());
});

async function loadLeaderboard() {
  const data = await api("/api/leaderboard");
  $("leaderboard-stats").textContent = `${data.participants} played | ${data.solved} solved`;
  $("prize-rules").textContent = `Solve in six tries: $${data.solvePrize} Bonusly | Solve on the first try: $${data.firstTryPrize} Bonusly`;
  const list = $("leaderboard-list");
  list.replaceChildren();
  if (!data.leaders.length) {
    const empty = document.createElement("li");
    empty.className = "empty";
    empty.textContent = "No one has solved it yet.";
    list.appendChild(empty);
    return;
  }
  for (const leader of data.leaders) {
    const item = document.createElement("li");
    if (leader.isYou) item.classList.add("you");
    const rank = document.createElement("span");
    rank.className = "rank";
    rank.textContent = leader.rank;
    const name = document.createElement("span");
    name.className = "leader-name";
    name.textContent = leader.isYou ? `${leader.name} (you)` : leader.name;
    const score = document.createElement("span");
    score.className = "leader-score";
    score.textContent = `${leader.attempts} ${leader.attempts === 1 ? "try" : "tries"}`;
    item.append(rank, name, score);
    if (leader.prize) {
      item.classList.add("winner");
      const prize = document.createElement("span");
      prize.className = "prize";
      prize.textContent = `Wins $${leader.prize} Bonusly`;
      item.appendChild(prize);
    }
    list.appendChild(item);
  }
}

async function loadAdmin() {
  const data = await api("/api/admin/results");
  const body = $("admin-results");
  body.replaceChildren();
  for (const row of data.results) {
    const tr = document.createElement("tr");
    for (const value of [row.name, row.email, row.status, row.attempts, `$${row.totalBonusly}`]) {
      const td = document.createElement("td");
      td.textContent = value;
      tr.appendChild(td);
    }
    body.appendChild(tr);
  }
}

function celebrate() {
  const snow = $("snow");
  snow.replaceChildren();
  for (let i = 0; i < 36; i += 1) {
    const flake = document.createElement("span");
    const size = 4 + Math.random() * 7;
    flake.className = "flake";
    flake.style.left = `${Math.random() * 100}%`;
    flake.style.width = `${size}px`;
    flake.style.height = `${size}px`;
    flake.style.animationDuration = `${4 + Math.random() * 4}s`;
    flake.style.animationDelay = `${Math.random() * 2}s`;
    snow.appendChild(flake);
  }
  $("celebration-text").textContent = `You found the holiday word in ${state.game.attempts} ${state.game.attempts === 1 ? "attempt" : "attempts"}. Your result has been recorded.`;
  show("celebration", true);
  $("close-celebration").focus();
}

$("close-celebration").addEventListener("click", () => show("celebration", false));

async function openAdmin() {
  state.isAdmin = true;
  show("admin-login", false);
  show("admin-panel", true);
  await Promise.all([loadAdmin(), loadDeadline()]);
}

$("admin-toggle").addEventListener("click", () => {
  $("admin-login-form").classList.toggle("hidden");
  $("admin-password").focus();
});

async function handleAdminLogin() {
  $("admin-login-error").textContent = "";
  try {
    await api("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password: $("admin-password").value }),
    });
    $("admin-password").value = "";
    await openAdmin();
  } catch (error) {
    $("admin-login-error").textContent = error.message;
  }
}

$("admin-login-button").addEventListener("click", handleAdminLogin);
$("admin-password").addEventListener("keydown", (event) => {
  if (event.key === "Enter") handleAdminLogin();
});

$("reset-button").addEventListener("click", async () => {
  const email = $("reset-email").value.trim();
  if (!email || !window.confirm(`Reset the game for ${email}?`)) return;
  try {
    const data = await api("/api/admin/reset", { method: "POST", body: JSON.stringify({ email }) });
    $("reset-message").textContent = data.deleted ? `Reset ${email}.` : `No game found for ${email}.`;
    if (state.user && email.toLowerCase() === state.user.email) await startGame();
    else await Promise.all([state.user ? loadLeaderboard() : Promise.resolve(), loadAdmin()]);
  } catch (error) {
    $("reset-message").textContent = error.message;
  }
});

function formatCloseTime(iso) {
  return new Date(iso).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

function markClosed() {
  if (state.closed) return;
  state.closed = true;
  const notice = $("close-notice");
  notice.textContent = "This Wordle is closed. Thanks for playing!";
  notice.classList.add("closed");
  show("close-notice", true);
  if (!state.user) {
    show("signin-panel", false);
    show("game-layout", true);
    show("game-card", false);
    loadLeaderboard();
  } else if (state.game) {
    if (!state.game.completed) setMessage("This Wordle is closed. Submissions are no longer accepted.");
    renderGame();
  }
}

function applyClosing(config) {
  const closesAt = config.closesAt;
  const closedNow = config.closed || (closesAt && Date.now() >= new Date(closesAt).getTime());
  if (closedNow) {
    markClosed();
    return;
  }
  if (state.closed) {
    window.location.reload();
    return;
  }
  const notice = $("close-notice");
  if (closesAt) {
    notice.textContent = `Submissions close ${formatCloseTime(closesAt)}`;
    notice.classList.remove("closed");
    show("close-notice", true);
  } else {
    show("close-notice", false);
  }
}

async function refreshClosing() {
  try {
    state.config = await api("/api/config");
    applyClosing(state.config);
  } catch {
    // Keep the current state if the check fails.
  }
}

function setupClosing() {
  applyClosing(state.config);
  setInterval(refreshClosing, 15000);
}

function toLocalInputValue(iso) {
  const date = new Date(iso);
  const pad = (value) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function renderDeadline(closesAt) {
  $("deadline-current").textContent = closesAt
    ? `Current deadline: ${formatCloseTime(closesAt)}${Date.now() >= new Date(closesAt).getTime() ? " (closed)" : ""}`
    : "No deadline set. Submissions are open.";
  $("deadline-input").value = closesAt ? toLocalInputValue(closesAt) : "";
}

async function loadDeadline() {
  $("deadline-tz").textContent = `(${Intl.DateTimeFormat().resolvedOptions().timeZone.replace(/_/g, " ")})`;
  const data = await api("/api/admin/settings");
  renderDeadline(data.closesAt);
}

async function saveDeadline(closesAt, successText) {
  $("deadline-message").textContent = "";
  try {
    const data = await api("/api/admin/settings", {
      method: "POST",
      body: JSON.stringify({ closesAt }),
    });
    renderDeadline(data.closesAt);
    $("deadline-message").textContent = successText;
    await refreshClosing();
  } catch (error) {
    $("deadline-message").textContent = error.message;
  }
}

$("deadline-save").addEventListener("click", () => {
  const value = $("deadline-input").value;
  if (!value) {
    $("deadline-message").textContent = "Choose a date and time first.";
    return;
  }
  saveDeadline(new Date(value).toISOString(), "Deadline saved.");
});

$("deadline-close-now").addEventListener("click", () => {
  if (!window.confirm("Close submissions now? No one will be able to submit guesses.")) return;
  saveDeadline(new Date().toISOString(), "Submissions are now closed.");
});

$("deadline-clear").addEventListener("click", () => {
  if (!window.confirm("Remove the deadline and reopen submissions?")) return;
  saveDeadline(null, "Deadline removed. Submissions are open.");
});

async function init() {
  try {
    state.config = await api("/api/config");
    const me = await api("/api/me");
    state.user = me.user;
    if (me.isAdmin) await openAdmin();
    setupClosing();
    if (state.user) await startGame();
    else if (!state.closed) renderSignIn();
  } catch (error) {
    show("signin-panel", true);
    $("signin-error").textContent = error.message;
  }
}

init();
