// ================= Guess That Song — game logic =================

const $ = (id) => document.getElementById(id);

const state = {
  library: [],        // all tracks from server
  pool: [],           // selected tracks for this game
  roundIdx: 0,
  totalRounds: 10,
  score: 0,
  snippetLen: 0.1,    // cumulative seconds to play (default 0.1)
  answered: false,
};

const audio = new Audio();
let rafId = null;

// ---------------- fuzzy matching ("blurry acceptance") ----------------

function norm(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
    .replace(/\(.*?\)|\[.*?\]/g, " ")          // drop (Deluxe) [Remastered] etc.
    .replace(/\b(feat|ft|with)\b\.?.*$/i, " ") // drop trailing features
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\b(the|a|an)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function levenshtein(a, b) {
  if (a === b) return 0;
  const m = a.length, n = b.length;
  if (!m || !n) return Math.max(m, n);
  let prev = Array.from({ length: n + 1 }, (_, i) => i);
  for (let i = 1; i <= m; i++) {
    const cur = [i];
    for (let j = 1; j <= n; j++) {
      cur[j] = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
      );
    }
    prev = cur;
  }
  return prev[n];
}

function similarity(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (!maxLen) return 1;
  return 1 - levenshtein(a, b) / maxLen;
}

// Generous: exact match, high similarity, or containment of a decent-length string.
function fuzzyMatch(input, target, threshold = 0.62) {
  const i = norm(input), t = norm(target);
  if (!i || !t) return false;
  if (i === t) return true;
  if (similarity(i, t) >= threshold) return true;
  if (i.length >= 4 && t.includes(i)) return true;
  if (t.length >= 4 && i.includes(t)) return true;
  // token overlap fallback: every significant input token appears in target
  const it = i.split(" ").filter((w) => w.length > 2);
  const tt = " " + t + " ";
  if (it.length && it.every((w) => tt.includes(w))) return true;
  return false;
}

// ---------------- screens ----------------

function showScreen(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $("screen-" + name).classList.add("active");
}

// ---------------- high score (persisted server-side via localStorage + file fallback) ----------------

const HS_KEY = "gts_highscore";

function getHighScore() {
  return parseInt(localStorage.getItem(HS_KEY) || "0", 10);
}
function setHighScore(v) {
  localStorage.setItem(HS_KEY, String(v));
}
function refreshHighScoreBanner() {
  const hs = getHighScore();
  if (hs > 0) {
    $("highscore-banner").classList.remove("hidden");
    $("highscore-value").textContent = hs;
  }
}

// ---------------- library loading ----------------

async function loadLibrary() {
  try {
    const res = await fetch("/api/library");
    const data = await res.json();
    state.library = data.tracks || [];
    populateGenres();
    if (state.library.length === 0) {
      $("library-status").textContent =
        "⚠️ No audio files found. Start the server with a music folder: python3 server.py /path/to/music";
      $("start-btn").disabled = true;
    } else {
      $("library-status").textContent = `${state.library.length} tracks ready`;
      $("start-btn").disabled = false;
    }
  } catch (e) {
    $("library-status").textContent = "⚠️ Could not reach server.";
    $("start-btn").disabled = true;
  }
}

function populateGenres() {
  const sel = $("genre-select");
  sel.innerHTML = '<option value="">All genres</option>';
  const genres = [...new Set(state.library.map((t) => t.genre).filter(Boolean))].sort();
  for (const g of genres) {
    const opt = document.createElement("option");
    opt.value = g;
    opt.textContent = g;
    sel.appendChild(opt);
  }
}

// ---------------- game setup ----------------

function buildPool() {
  let pool = state.library.slice();
  if (document.querySelector('input[name="source"]:checked').value === "filter") {
    const genre = $("genre-select").value;
    const artist = norm($("artist-input").value);
    if (genre) pool = pool.filter((t) => t.genre === genre);
    if (artist) pool = pool.filter((t) => fuzzyMatch($("artist-input").value, t.artist, 0.5));
  }
  // shuffle
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}

function startGame() {
  const pool = buildPool();
  if (!pool.length) {
    alert("No tracks match those filters.");
    return;
  }
  const lenChoice = document.querySelector('input[name="gamelength"]:checked').value;
  state.totalRounds = lenChoice === "all" ? pool.length : Math.min(parseInt(lenChoice, 10), pool.length);
  state.pool = pool.slice(0, state.totalRounds);
  state.roundIdx = 0;
  state.score = 0;
  showScreen("game");
  loadRound();
}

// ---------------- round flow ----------------

function currentTrack() {
  return state.pool[state.roundIdx];
}

function loadRound() {
  state.answered = false;
  state.snippetLen = 0.1;
  updateSnippetDisplay();
  $("round-label").textContent = `Round ${state.roundIdx + 1} / ${state.totalRounds}`;
  $("score-label").textContent = `Score: ${state.score}`;
  $("guess-song").value = "";
  $("guess-artist").value = "";
  $("guess-song").disabled = false;
  $("guess-artist").disabled = false;
  $("submit-btn").disabled = false;
  $("play-btn").disabled = false;
  document.querySelectorAll(".btn-inc").forEach((b) => (b.disabled = false));
  $("reveal-card").classList.add("hidden");
  $("feedback-overlay").classList.add("hidden");
  stopPlayback();
}

function updateSnippetDisplay() {
  $("snippet-len-display").textContent = state.snippetLen.toFixed(2) + "s";
}

// ---------------- playback ----------------

function stopPlayback() {
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
  audio.pause();
}

function playSnippet() {
  const track = currentTrack();
  stopPlayback();
  audio.src = "/audio/" + track.id;
  const stopAt = state.snippetLen;

  const startWhenReady = () => {
    audio.currentTime = 0;
    audio.play().catch(() => {});
    const tick = () => {
      if (audio.paused) return;
      if (audio.currentTime >= stopAt || audio.ended) {
        audio.pause();
        rafId = null;
        return;
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
  };

  if (audio.readyState >= 1) startWhenReady();
  else audio.addEventListener("loadedmetadata", startWhenReady, { once: true });
}

// ---------------- guessing & scoring ----------------

function submitGuess() {
  if (state.answered) return;
  state.answered = true;
  stopPlayback();

  const track = currentTrack();
  const songOk = fuzzyMatch($("guess-song").value, track.title);
  const artistOk = fuzzyMatch($("guess-artist").value, track.artist);
  const roundPts = (songOk ? 1 : 0) + (artistOk ? 1 : 0);
  state.score += roundPts;

  $("guess-song").disabled = true;
  $("guess-artist").disabled = true;
  $("submit-btn").disabled = true;
  $("play-btn").disabled = true;
  document.querySelectorAll(".btn-inc").forEach((b) => (b.disabled = true));

  // blurred feedback overlay
  const sym = $("feedback-symbol");
  sym.textContent = roundPts > 0 ? "✓" : "✗";
  sym.className = roundPts > 0 ? "correct" : "wrong";
  $("feedback-overlay").classList.remove("hidden");

  setTimeout(() => {
    $("feedback-overlay").classList.add("hidden");
    showReveal(track, songOk, artistOk, roundPts);
  }, 1100);
}

function showReveal(track, songOk, artistOk, pts) {
  const cover = $("reveal-cover");
  const ph = $("reveal-placeholder");
  // hide until we know if there's art (avoid broken-image flash)
  cover.classList.add("hidden");
  ph.classList.remove("hidden");

  const img = new Image();
  img.onload = () => {
    cover.src = img.src;
    cover.classList.remove("hidden");
    ph.classList.add("hidden");
  };
  img.onerror = () => {};
  img.src = "/cover/" + track.id + "?t=" + Date.now();

  $("reveal-title").textContent = track.title;
  $("reveal-artist").textContent = track.artist;
  const metaBits = [track.album, track.genre].filter(Boolean);
  $("reveal-meta").textContent = metaBits.join(" • ");

  let ptsHtml = "";
  if (songOk) ptsHtml += '<span class="got">+1 song</span> ';
  else ptsHtml += '<span class="missed">✗ song</span> ';
  if (artistOk) ptsHtml += '<span class="got">+1 artist</span>';
  else ptsHtml += '<span class="missed">✗ artist</span>';
  $("reveal-points").innerHTML = ptsHtml;

  $("score-label").textContent = `Score: ${state.score}`;
  $("reveal-card").classList.remove("hidden");
}

function nextRound() {
  state.roundIdx++;
  if (state.roundIdx >= state.totalRounds) {
    endGame();
  } else {
    loadRound();
  }
}

function endGame() {
  const hs = getHighScore();
  $("final-score-value").textContent = state.score;
  if (state.score > hs) {
    setHighScore(state.score);
    $("new-highscore").classList.remove("hidden");
  } else {
    $("new-highscore").classList.add("hidden");
  }
  refreshHighScoreBanner();
  showScreen("results");
}

// ---------------- wiring ----------------

document.querySelectorAll('input[name="source"]').forEach((r) =>
  r.addEventListener("change", () => {
    const isFilter = document.querySelector('input[name="source"]:checked').value === "filter";
    $("filter-box").classList.toggle("hidden", !isFilter);
  })
);

document.querySelectorAll(".btn-inc").forEach((b) =>
  b.addEventListener("click", () => {
    state.snippetLen += parseFloat(b.dataset.inc);
    // avoid float drift (0.1+0.25 etc.)
    state.snippetLen = Math.round(state.snippetLen * 100) / 100;
    updateSnippetDisplay();
  })
);

$("play-btn").addEventListener("click", playSnippet);
$("submit-btn").addEventListener("click", submitGuess);
$("next-btn").addEventListener("click", nextRound);
$("start-btn").addEventListener("click", startGame);
$("again-btn").addEventListener("click", () => showScreen("home"));

["guess-song", "guess-artist"].forEach((id) =>
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitGuess();
  })
);

// init
refreshHighScoreBanner();
loadLibrary();