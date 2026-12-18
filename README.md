# Guess That Song

A local web game that plays short snippets from your music library — you guess
the song title (1 pt) and artist (1 pt), with fuzzy ("blurry") matching so
typos, accents, and "feat." clauses don't count against you. No accounts, no
dependencies, nothing leaves your machine except optional album-art lookups.

## Features

- **Full library by default**, with an optional **genre / artist filter** (or both)
- **Selectable game length**: 5, 10, 20, or **∞ endless** (play until you hit End Game)
- **Cumulative snippet playback**: each clip starts at the track's **first
  audible note** (leading silence is skipped automatically); default length
  0.1 s — tap **+0.1s /
  +0.25s / +0.5s / +1s** to stack more time (two +1 taps → first 2.1 s plays),
  capped at **10 s**
- Replay the snippet **as many times as you want** per round
- Two separate guess boxes — song title and artist, graded separately
- **Risk/reward scoring**: a correct field is worth **50 pts at 0.1 s**, scaling
  down linearly to **25 pts at 10 s** — the longer you listen, the less it's worth
- Score is the **average percentage of points available across rounds**
- **The answer is always revealed** after a guess, with its album cover. Your
  result shows under it: a blurred green points total, a 🍐 for a perfect round,
  or an animated dog photo if nothing matched
- **High score (%)** saved in your browser and always shown on the home page
- Reads MP3, M4A/AAC, FLAC, WAV, AIFF — embedded tags when present, filename
  fallback (`Artist - Title.mp3`) otherwise; embedded covers with an iTunes
  Search API fallback

## Usage

### Quick start

```bash
python3 server.py
# then open http://localhost:8765 in your browser
```

With no folder given, it uses the last one you picked in the game, or `~/Music`
if you haven't picked one yet.

That's it — Python 3 (any recent version) is the only requirement. No pip
installs, no npm, no build step.

### Pointing it at your music

The server plays audio files **on disk**. There are two ways to choose which,
both optional.

**Pick a folder from the game itself:** click **📁 Choose music folder…**
on the home screen — macOS opens its native folder dialog and the chosen
folder is linked directly. Files are read **in place** (nothing is copied),
the library rescans immediately, no restart needed, and the choice is
remembered via `library.json`. (The server asks macOS for the path via
AppleScript, which works because the game runs on your own machine.)

**Or pass one or more folders on the command line.** They're used for that run
only, instead of the saved choice:

```bash
python3 server.py ~/Music ~/"External Drive/FLACs"
```

If you don't pass a folder, the server looks for `library.json` next to
`server.py`:

```json
{ "music_dirs": ["/Users/you/Music", "/Volumes/Backup/Songs"] }
```

and falls back to `~/Music` if that's missing too.

> **Note on Apple Music / iTunes:** subscription streams are DRM-protected and
> can't be played by third-party apps, so this game reads plain audio files
> (MP3/M4A/FLAC/etc.) from folders instead of the Music app's playlists. If
> your library isn't downloaded as local files, point the server at any folder
> of music you own — or download tracks in the Music app and use that library
> folder.

### Command-line options

| Option | Default | Meaning |
| --- | --- | --- |
| *(folder paths, optional)* | `library.json` → `~/Music` | Folders to scan for audio files |
| `--port N` | `8765` | Port to serve on (binds to 127.0.0.1 only) |

### How to play

1. **Home screen** — your high-score percentage sits under the title, with
   **📁 Choose music folder…** below it. Optionally click the *Filter Library*
   box to narrow by genre and/or artist (× discards changes, **Apply** commits),
   pick a game length (including **∞ endless**), and hit **Start Game**.
2. **Each round** — press **▶ Play** to hear the snippet from the very first
   note. The default clip is just **0.1 s**; tap the **+** buttons to stack on
   more time (they accumulate: +1 twice = 2.1 s, max 10 s). Press Play again as
   often as you like — each press restarts from the beginning at the current length.
3. Type the **song title** and/or **artist** into the two boxes (Enter submits)
   and hit **Submit Guess**. Matching is deliberately forgiving. Each correct
   field earns points based on how much of the song you heard: guessing off a
   0.1 s clip pays **50 pts per field**; by the time you're at 10 s it's worth
   **25 pts** — so short, confident guesses are rewarded.
4. The reveal card shows the correct song with its album cover and a points
   breakdown (including that round's percentage). Under it you get a blurred
   green points total, a 🍐 for a perfect round, or a dog who'll "fetch 'em next
   time" if nothing matched. The game moves on to the next round
   **automatically after 4 seconds**; hit **Next** if you want to skip ahead
   sooner.
5. In **∞ endless mode**, songs keep coming until you press **End Game** in the
   header. Your final score is the average percentage across all rounds — beat
   your high score to earn the 🏆 badge.

## Project structure

```
server.py        # stdlib HTTP server: library scan, tag parsing, audio streaming
static/
  index.html     # three screens: home / game / results
  app.js         # game logic: fuzzy matching, snippet playback, scoring
  style.css      # dark theme + blurred feedback effects
library.json     # optional config (gitignored) — list of music folders
.cover_cache/    # cached album art (created automatically, gitignored)
```

## Troubleshooting

- **"No audio files found"** — the server didn't find MP3/M4A/AAC/FLAC/WAV/AIFF
  in the configured folders. Pass a folder explicitly: `python3 server.py ~/Music`.
- **Song shows "Unknown Artist" or a weird title** — the file has no embedded
  tags; rename it to `Artist - Title.mp3` and the filename fallback will pick it up.
- **No album cover on the reveal card** — files without embedded art are looked
  up via the iTunes Search API, which needs internet access. Offline, a ♪
  placeholder is shown instead.
- **"Unexpected token <" or "Server returned an unexpected response"** — the
  server process is older than the code on disk. Stop it (Ctrl-C) and start a
  fresh one: `python3 server.py`. Then hard-refresh the page (⌘⇧R).
- **Port already in use** — run with `--port 9000` (or whatever you like).
- **High score disappeared** — it's stored per-browser in localStorage; clearing
  site data or switching browsers resets it.

## Notes & limitations

- The server binds to `127.0.0.1` only — nothing is exposed to your network.
- Tag parsing is built from scratch (no mutagen/eyeD3 needed); exotic tag
  encodings may occasionally read oddly, and the filename fallback covers gaps.
- Scans are cached per file (mtime + size), so large libraries reload fast.

## Contributing

Pull requests welcome. Keep it dependency-free if you can — the zero-install
quick start is a feature. Please open an issue first for larger changes.

## License

Personal project — see the repo for status; add a license file before sharing publicly.