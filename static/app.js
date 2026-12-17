// ================= Guess That Song — game logic =================
// Single-page app: home screen → rounds of snippet guessing → results.
// Talks to the Python server for /api/library, /audio/<id>, /cover/<id>.

const $ = (id) => document.getElementById(id); // shorthand getElementById

/** Parse a fetch response as JSON, with a friendly fallback: an old server
 *  process (started before an endpoint existed) answers with an HTML error
 *  page, and res.json() would otherwise throw "unexpected token <". */
async function readJson(res) {
  try {
    return await res.json();
  } catch {
    throw new Error(
      `Server returned an unexpected response (HTTP ${res.status}). ` +
      "Restart it: python3 server.py"
    );
  }
}

// All mutable game state lives here so it's easy to reset between games.
const state = {
  library: [],        // all tracks from server
  pool: [],           // selected tracks for this game
  roundIdx: 0,
  totalRounds: 10,    // Infinity in ∞ endless mode
  roundPcts: [],      // per-round score as % of points available
  snippetLen: 0.1,    // cumulative seconds to play (default 0.1)
  answered: false,
  // committed filter settings — the overlay edits drafts and only writes
  // here when Apply is pressed; × / backdrop-click discards instead.
  filter: { enabled: false, genre: "", artist: "" },
};

// Snippet length cap and the point scale it controls:
// a correct field is worth 50 pts at 0.1s, scaling down linearly to
// 25 pts at MAX_SNIPPET (10s) — shorter listens are worth more.
const MIN_SNIPPET = 0.1;
const MAX_SNIPPET = 10;

/** Points awarded per correct field for the current snippet length. */
function pointsPerField() {
  const t = Math.min(Math.max(state.snippetLen, MIN_SNIPPET), MAX_SNIPPET);
  // linear interpolation: (0.1s → 50) … (10s → 25)
  const pts = 50 - ((t - MIN_SNIPPET) / (MAX_SNIPPET - MIN_SNIPPET)) * 25;
  return Math.round(pts * 100) / 100;
}

/** Running score as a percentage: avg of per-round %s, or 0 before round 1. */
function currentPct() {
  if (!state.roundPcts.length) return 0;
  const sum = state.roundPcts.reduce((a, b) => a + b, 0);
  return Math.round((sum / state.roundPcts.length) * 10) / 10;
}

// One shared <audio> element; snippets are cut off by a timer + rAF race.
const audio = new Audio();
let rafId = null;     // handle for the rAF loop that stops playback on time
let stopTimer = null; // backup setTimeout — rAF pauses when the window is hidden
let playGen = 0;      // generation counter: stale async play chains bail out
let currentSrcId = null; // track id currently loaded in <audio> (see playSnippet)

// ---------------- fuzzy matching ("blurry acceptance") ----------------
// Guesses are graded generously: typos, accents, "feat." clauses,
// parentheticals like (Remastered), and leading articles are all ignored.

/** Normalize a string for comparison: lowercase, strip accents/punctuation,
 *  drop (…)/[…] decorations, trailing features, and leading articles. */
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

/** Classic Levenshtein edit distance (two-row DP to keep memory small). */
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

/** Similarity ratio in [0,1]: 1 − (edit distance ÷ longest string). */
function similarity(a, b) {
  const maxLen = Math.max(a.length, b.length);
  if (!maxLen) return 1; // both empty → treat as identical
  return 1 - levenshtein(a, b) / maxLen;
}

/** "Blurry acceptance": returns true if the guess should count as correct.
 *  Accepts exact matches, ≥threshold similarity, substring containment in
 *  either direction (≥4 chars), or all significant input tokens present. */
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

/** Swap the visible screen: "home", "game", or "results". */
function showScreen(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.remove("active"));
  $("screen-" + name).classList.add("active");
}

// ---------------- high score ----------------
// Persisted in the browser's localStorage so it survives restarts.

const HS_KEY = "gts_highscore";

/** Read stored high score (0 if none yet). */
function getHighScore() {
  return parseInt(localStorage.getItem(HS_KEY) || "0", 10);
}
/** Store a new high score. */
function setHighScore(v) {
  localStorage.setItem(HS_KEY, String(v));
}
/** Show the 🏆 banner on the home screen (always visible, as a %). */
function refreshHighScoreBanner() {
  $("highscore-value").textContent = getHighScore() + "%";
}

// ---------------- library loading ----------------

/** Fetch the track list from the server and enable/disable Start accordingly. */
async function loadLibrary() {
  try {
    const res = await fetch("/api/library");
    const data = await readJson(res);
    state.library = data.tracks || [];
    // reflect the active library folder + track count on the picker button
    // (this also runs at startup, so the default ~/Music shows up there too)
    const full = (data.dirs && data.dirs[0]) || "";
    if (full) {
      const name = full.split("/").filter(Boolean).pop() || full;
      $("pick-dir-btn").textContent = `📁 ${name} — ${state.library.length} tracks`;
    }
    updateFilterNote(); // keep the remaining-songs note in sync with new library
    if (state.library.length === 0) {
      $("library-status").textContent =
        "⚠️ No audio files found. Choose a music folder above to add some.";
      $("start-btn").disabled = true;
    } else {
      // no status text here — the count already lives on the picker button
      $("library-status").textContent = "";
      $("start-btn").disabled = false;
    }
  } catch (e) {
    $("library-status").textContent = "⚠️ Could not reach server.";
    $("start-btn").disabled = true;
  }
}

// ---------------- filter dropdowns (custom-built) ----------------
// Native <select> popups render invisibly in some WebKit builds, so the
// genre/artist pickers are plain divs we fully control — same data, no bugs.

const filterDraft = { genre: "", artist: "" }; // edits live here until Apply

/** Values offered by one dropdown: genres from the library; artists narrowed
 *  to the draft genre (or everyone when "All genres" is picked). */
function dropdownValues(kind) {
  if (kind === "genre") {
    return [...new Set(state.library.map((t) => t.genre).filter(Boolean))].sort();
  }
  const tracks = filterDraft.genre
    ? state.library.filter((t) => t.genre === filterDraft.genre)
    : state.library;
  return [...new Set(tracks.map((t) => t.artist).filter(Boolean))]
    .sort((a, b) => a.localeCompare(b));
}

/** Rebuild one dropdown's option list + button label from the current draft. */
function renderDropdown(kind) {
  const allLabel = kind === "genre" ? "All genres" : "All artists";
  const list = $(kind + "-list");
  list.innerHTML = "";
  const addOpt = (value, label) => {
    const div = document.createElement("div");
    div.className = "dd-opt" + (value === filterDraft[kind] ? " selected" : "");
    div.textContent = label;
    div.addEventListener("click", () => pickDropdown(kind, value));
    list.appendChild(div);
  };
  addOpt("", allLabel); // the "All …" reset option
  dropdownValues(kind).forEach((v) => addOpt(v, v));
  $(kind + "-btn").textContent = filterDraft[kind] || allLabel;
}

/** Choose a value: update the draft, re-render both lists (changing genre can
 *  invalidate the artist pick), and close this dropdown. */
function pickDropdown(kind, value) {
  filterDraft[kind] = value;
  // if the picked artist no longer exists under the new genre, reset it
  if (kind === "genre" && filterDraft.artist &&
      !dropdownValues("artist").includes(filterDraft.artist)) {
    filterDraft.artist = "";
  }
  renderDropdown("genre");
  renderDropdown("artist");
  $(kind + "-list").classList.add("hidden");
}

/** Open/close a dropdown's option list — only one open at a time. */
function toggleDropdown(kind) {
  const list = $(kind + "-list");
  const willOpen = list.classList.contains("hidden");
  $("genre-list").classList.add("hidden");
  $("artist-list").classList.add("hidden");
  if (willOpen) list.classList.remove("hidden");
}

// ---------------- game setup ----------------

/** Build (and shuffle) the pool of tracks for this game, applying any
 *  genre/artist filters when "Filter by genre / artist" is selected. */
function buildPool() {
  // full library by default; the applied filter optionally narrows it.
  // Both dropdowns list real library values, so exact matching is safe here.
  let pool = state.library.slice();
  const f = state.filter;
  if (f.enabled) {
    if (f.genre) pool = pool.filter((t) => t.genre === f.genre);
    if (f.artist) pool = pool.filter((t) => t.artist === f.artist);
  }
  // shuffle
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}

/** Kick off a new game: pick length, reset score, show the first round. */
function startGame() {
  const pool = buildPool();
  if (!pool.length) {
    alert("No tracks match those filters.");
    return;
  }
  const lenChoice = document.querySelector('input[name="gamelength"]:checked').value;
  if (lenChoice === "inf") {
    // ∞ endless mode: cycle the shuffled pool until the player ends it
    state.totalRounds = Infinity;
    state.pool = pool;
  } else {
    const n = Math.min(parseInt(lenChoice, 10), pool.length);
    state.totalRounds = n;
    state.pool = pool.slice(0, n);
  }
  state.roundIdx = 0;
  state.roundPcts = [];
  // End Game button only makes sense in endless mode
  $("end-btn").classList.toggle("hidden", lenChoice !== "inf");
  showScreen("game");
  loadRound();
}

// ---------------- round flow ----------------

function currentTrack() {
  // in endless mode the pool loops forever
  return state.pool[state.roundIdx % state.pool.length];
}

/** Reset all per-round UI: snippet length back to the 0.1s default,
 *  clear guess boxes, re-enable buttons, hide feedback/reveal cards. */
function loadRound() {
  state.answered = false;
  state.snippetLen = 0.1;
  updateSnippetDisplay();
  const roundTxt = state.totalRounds === Infinity
    ? `Round ${state.roundIdx + 1}`
    : `Round ${state.roundIdx + 1} / ${state.totalRounds}`;
  $("round-label").textContent = roundTxt;
  updateScoreLabel();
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
  // single master readout: total points available this round (both fields),
  // always shown — 100 at 0.1s scaling down to 50 at the 10s max
  $("master-pts").textContent = `${fmtPts(2 * pointsPerField())} pts`;
}

/** Trim float noise for display: 50 → "50", 48.74 → "48.74". */
function fmtPts(v) {
  return String(Math.round(v * 100) / 100);
}

/** Header score readout, as a running average percentage. */
function updateScoreLabel() {
  $("score-label").textContent = `Score: ${currentPct()}%`;
}

// ---------------- first-note detection ----------------
// Snippets start at the first audible note, not at baked-in silence: each
// track is decoded once with Web Audio, scanned for the first loud block,
// and the offset is cached per track id (0 if decoding fails or no silence).

const SILENCE_THRESHOLD = 0.01; // ~-40 dBFS peak amplitude counts as silence
const SCAN_BLOCK_SEC = 0.05;    // scan resolution: 50 ms blocks
let audioCtx = null;            // lazy AudioContext, only for decoding
const startOffsets = {};        // trackId → Promise<number of seconds>

/** Seconds of leading silence to skip before the first note (cached). */
function detectStartOffset(track) {
  if (!(track.id in startOffsets)) {
    startOffsets[track.id] = (async () => {
      try {
        if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        const res = await fetch("/audio/" + track.id);
        const decoded = await audioCtx.decodeAudioData(await res.arrayBuffer());
        const data = decoded.getChannelData(0);
        const block = Math.max(1, Math.floor(decoded.sampleRate * SCAN_BLOCK_SEC));
        for (let i = 0; i < data.length; i += block) {
          let peak = 0;
          const end = Math.min(i + block, data.length);
          for (let j = i; j < end; j++) {
            const v = Math.abs(data[j]);
            if (v > peak) peak = v;
          }
          if (peak > SILENCE_THRESHOLD) return i / decoded.sampleRate;
        }
      } catch { /* undecodable format → just start at 0 */ }
      return 0;
    })();
  }
  return startOffsets[track.id];
}

// ---------------- playback ----------------

/** Stop any snippet currently playing; cancels both stop mechanisms and
 *  invalidates any in-flight async play chains (rapid re-presses). */
function stopPlayback() {
  playGen++; // every pending chain checks this and bails if stale
  if (rafId) cancelAnimationFrame(rafId);
  rafId = null;
  if (stopTimer) clearTimeout(stopTimer);
  stopTimer = null;
  audio.pause();
}

/** Play the first `snippetLen` seconds of the current track, starting at its
 *  first audible note (leading silence is skipped — see detectStartOffset).
 *  Can be pressed any number of times — each press restarts the snippet at
 *  whatever cumulative length the +buttons currently show. */
async function playSnippet() {
  const track = currentTrack();
  stopPlayback();
  const gen = playGen; // this press owns playback until a newer one supersedes it
  // Only reload the element when switching tracks. Re-assigning src on every
  // press interrupts in-flight loads and can leave WebKit's element stuck —
  // the "plays once at 0.1s then goes silent" bug. Keeping src stable also
  // lets play() run synchronously inside the click (user activation intact).
  if (currentSrcId !== track.id) {
    audio.src = "/audio/" + track.id;
    currentSrcId = track.id;
  }
  // first-note offset; decoded + cached on a track's first play (0 if none)
  const offset = await detectStartOffset(track);
  if (gen !== playGen) return; // superseded while awaiting — drop this chain
  const stopAt = offset + state.snippetLen; // cumulative target from the note

  const startWhenReady = () => {
    if (gen !== playGen) return;
    // Seek first and only start once the seek actually took effect — WebKit
    // can defer seeks right after load, which would otherwise play from the
    // top of the file (longer-than-intended snippets).
    let tries = 0;
    const go = () => {
      if (gen !== playGen) return; // superseded during seek retries
      // Arm the stop mechanisms only once playback has actually started —
      // arming them before play() resolves could cut a snippet short or,
      // worse, race with a rejected play().
      const startStoppers = () => {
        // Primary stop: a timer sized to the remaining snippet. rAF alone is
        // not enough — it pauses when the window loses focus while audio keeps
        // playing, letting snippets run long. The rAF tick below still gives
        // frame-accurate stops in the foreground; whichever fires first wins.
        stopTimer = setTimeout(() => {
          if (gen !== playGen) return; // a newer press owns playback now
          audio.pause();
          stopTimer = null;
          if (rafId) cancelAnimationFrame(rafId);
          rafId = null;
        }, Math.max(0, (stopAt - audio.currentTime)) * 1000);
        const tick = () => {
          if (audio.paused) return; // stopped by timer or user — done
          if (audio.currentTime >= stopAt || audio.ended) {
            audio.pause();
            if (stopTimer) clearTimeout(stopTimer);
            stopTimer = null;
            rafId = null;
            return;
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      };
      // play() rejects when a previous press's pause interrupted it (or the
      // element was mid-load). Retry briefly instead of silently giving up —
      // that silent give-up was the "nothing plays anymore" half of the bug.
      let tries2 = 0;
      const tryPlay = () => {
        if (gen !== playGen) return;
        audio.play().then(startStoppers).catch(() => {
          if (gen !== playGen || ++tries2 >= 5) {
            console.warn("play() kept failing — giving up on this press");
            return;
          }
          setTimeout(tryPlay, 60); // interrupted load — try again shortly
        });
      };
      tryPlay();
    };
    const trySeek = () => {
      if (gen !== playGen) return; // stale retry loop — drop it
      audio.currentTime = offset;
      if (Math.abs(audio.currentTime - offset) < 0.05 || ++tries >= 4) go();
      else setTimeout(trySeek, 30); // seek deferred — retry shortly
    };
    trySeek();
  };

  if (audio.readyState >= 1) startWhenReady();
  else audio.addEventListener("loadedmetadata", () => {
    if (gen === playGen) startWhenReady(); // ignore loads from superseded presses
  }, { once: true });
}

// ---------------- guessing & scoring ----------------

/** Grade the guess: song title worth 1 pt, artist worth 1 pt (fuzzy).
 *  Shows a blurred points-total overlay (green value / red 0), then reveals
 *  the answer card. */
function submitGuess() {
  if (state.answered) return; // ignore double-submits
  state.answered = true;
  stopPlayback();

  const track = currentTrack();
  const songOk = fuzzyMatch($("guess-song").value, track.title);
  const artistOk = fuzzyMatch($("guess-artist").value, track.artist);
  // each correct field is worth pointsPerField() — less if you listened longer
  const pts = pointsPerField();
  const earned = (songOk ? pts : 0) + (artistOk ? pts : 0);
  const roundPct = Math.round((earned / (2 * pts)) * 100); // % of points available
  state.roundPcts.push(roundPct);

  $("guess-song").disabled = true;
  $("guess-artist").disabled = true;
  $("submit-btn").disabled = true;
  $("play-btn").disabled = true;
  document.querySelectorAll(".btn-inc").forEach((b) => (b.disabled = true));

  // blurred feedback overlay: the points earned this round (green), or a
  // red 0 when nothing matched — same presentation as the old ✓/✗ flash.
  // A perfect round (both fields correct, e.g. 50+50) earns a 🍐 instead,
  // and a zero-point round swaps in the consolation dog photo instead of
  // the red 0 ("You'll fetch 'em next time").
  const sym = $("feedback-symbol");
  const perfect = songOk && artistOk;
  const zero = earned === 0; // nothing matched at all this round
  sym.textContent = perfect ? "🍐" : fmtPts(earned);
  sym.classList.toggle("correct", !zero);
  sym.classList.toggle("wrong", false); // hidden on zeros anyway
  sym.classList.toggle("hidden", zero);
  $("feedback-dog").classList.toggle("hidden", !zero);
  $("feedback-overlay").classList.remove("hidden");

  updateScoreLabel();

  // linger a bit longer on the dog so the message is actually readable
  setTimeout(() => {
    $("feedback-overlay").classList.add("hidden");
    showReveal(track, songOk, artistOk, pts, roundPct);
  }, zero ? 2000 : 1100);
}

// Handle for the auto-advance timer so an early Next click can cancel it
// (otherwise the pending timeout would skip a second round).
let revealTimer = null;

/** Show the answer card: album cover (or ♪ placeholder), title/artist,
 *  and a per-field breakdown of points earned this round. The game then
 *  auto-advances to the next round after 2s; Next skips ahead early. */
function showReveal(track, songOk, artistOk, pts, roundPct) {
  const fmt = fmtPts; // trim float noise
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
  if (songOk) ptsHtml += `<span class="got">+${fmt(pts)} song</span> `;
  else ptsHtml += '<span class="missed">✗ song</span> ';
  if (artistOk) ptsHtml += `<span class="got">+${fmt(pts)} artist</span>`;
  else ptsHtml += '<span class="missed">✗ artist</span>';
  ptsHtml += ` <span class="round-pct">— round: ${roundPct}%</span>`;
  $("reveal-points").innerHTML = ptsHtml;

  // auto-advance after a 2s look at the answer (Next still skips early)
  clearTimeout(revealTimer);
  revealTimer = setTimeout(nextRound, 2000);
}

/** Advance to the next round, or end the game if that was the last one.
 *  Called automatically 2s after the reveal (or immediately via Next). */
function nextRound() {
  clearTimeout(revealTimer); // cancel any pending auto-advance
  state.roundIdx++;
  // in endless mode this never triggers — the End Game button does
  if (state.roundIdx >= state.totalRounds) {
    endGame();
  } else {
    loadRound();
  }
}

/** Show final score; save a new high score (and celebrate) if beaten. */
function endGame() {
  const hs = getHighScore();
  const pct = currentPct(); // average % across rounds played
  $("final-score-value").textContent = pct + "%";
  if (pct > hs) {
    setHighScore(pct);
    $("new-highscore").classList.remove("hidden");
  } else {
    $("new-highscore").classList.add("hidden");
  }
  refreshHighScoreBanner();
  showScreen("results");
}

// ---------------- wiring ----------------
// Event listeners: filter opener button, snippet +buttons, play/submit/next/start/end,
// and Enter-to-submit in either guess box.

// Filter overlay — opened by the home-screen button; two closing modes:
//   • Apply button → commits the dropdown picks to state.filter and closes
//   • × or backdrop click → discards any un-applied changes and closes
function openFilter() {
  // seed the drafts from the committed settings each time we open, then
  // build both dropdown lists fresh (always reflects the current library).
  filterDraft.genre = state.filter.genre;
  filterDraft.artist = state.filter.artist;
  renderDropdown("genre");
  renderDropdown("artist");
  $("filter-overlay").classList.remove("hidden");
}
/** Count how many library tracks survive the currently applied filter. */
function filteredCount() {
  const f = state.filter;
  return state.library.filter((t) =>
    (!f.genre || t.genre === f.genre) && (!f.artist || t.artist === f.artist)
  ).length;
}

/** Refresh the home-screen filter UI: the text-box label shows the active
 *  pick + remaining count (like the folder button does for its track count),
 *  and a note underneath spells out "X of Y songs match". Called whenever
 *  the filter is applied or the library changes. */
function updateFilterNote() {
  const f = state.filter;
  const total = state.library.length;
  if (!f.enabled || !total) {
    // no filter (or nothing loaded): plain prompt, no note
    $("filter-open").textContent = "Filter by genre / artist";
    $("filter-count-note").textContent = "";
    return;
  }
  const n = filteredCount();
  // label mirrors the folder button's style: pick — count
  // ("All tracks" when Apply was hit with both dropdowns left on All)
  const pick = [f.genre, f.artist].filter(Boolean).join(" · ") || "All tracks";
  $("filter-open").textContent = `${pick} — ${n} song${n === 1 ? "" : "s"}`;
  // simple before → after count, e.g. "75 → 12 songs"
  $("filter-count-note").textContent = `${total} → ${n} songs`;
}

function applyFilter() {
  // commit the drafts; × / backdrop-click leaves state.filter untouched
  state.filter = {
    enabled: true,
    genre: filterDraft.genre,
    artist: filterDraft.artist,
  };
  updateFilterNote(); // reflect the new pick + remaining count immediately
  closeFilter();
}
function closeFilter() {
  $("filter-overlay").classList.add("hidden");
}
$("filter-open").addEventListener("click", openFilter);
// (the button is just an opener; closing happens via Apply or ×/backdrop)
$("filter-apply").addEventListener("click", applyFilter);
$("filter-close").addEventListener("click", closeFilter); // discard mode
$("filter-overlay").addEventListener("click", (e) => {
  if (e.target === $("filter-overlay")) closeFilter(); // click outside panel
});
// custom dropdown openers — toggle their lists (one at a time)
$("genre-btn").addEventListener("click", () => toggleDropdown("genre"));
$("artist-btn").addEventListener("click", () => toggleDropdown("artist"));

document.querySelectorAll(".btn-inc").forEach((b) =>
  b.addEventListener("click", () => {
    state.snippetLen += parseFloat(b.dataset.inc); // cumulative: taps stack
    // avoid float drift (0.1+0.25 etc.)
    state.snippetLen = Math.round(state.snippetLen * 100) / 100;
    // cap at MAX_SNIPPET — longer listens are worth less, so no reason to go further
    if (state.snippetLen > MAX_SNIPPET) {
      state.snippetLen = MAX_SNIPPET;
      document.querySelectorAll(".btn-inc").forEach((x) => (x.disabled = true));
    }
    updateSnippetDisplay();
  })
);

$("play-btn").addEventListener("click", playSnippet);
$("submit-btn").addEventListener("click", submitGuess);
$("next-btn").addEventListener("click", nextRound);
$("end-btn").addEventListener("click", endGame);
$("start-btn").addEventListener("click", startGame);
$("again-btn").addEventListener("click", () => showScreen("home"));

["guess-song", "guess-artist"].forEach((id) =>
  $(id).addEventListener("keydown", (e) => {
    if (e.key === "Enter") submitGuess();
  })
);

// ---------------- music folder picker ----------------

/** Free-select: clicking asks the *server* (running on this machine) to open a
 *  native macOS "choose folder" dialog via AppleScript. The chosen folder is
 *  linked directly — files are read in place, nothing is copied anywhere. */
$("pick-dir-btn").addEventListener("click", async () => {
  try {
    const res = await fetch("/api/library/pick", { method: "POST" });
    const data = await readJson(res);
    if (data.cancelled) return; // user hit Cancel — leave status untouched
    if (!res.ok) throw new Error(data.error || "could not link folder");
    await loadLibrary(); // refreshes tracks, dropdowns, and the button label
  } catch (err) {
    $("library-status").textContent = `⚠️ ${err.message}`;
  }
});

// init
refreshHighScoreBanner();
loadLibrary();