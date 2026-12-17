# 🎵 Guess That Song

A local web game that plays short snippets from your music library — you guess
the song title (1 pt) and artist (1 pt), with fuzzy ("blurry") matching so
typos, accents, and "feat." clauses don't count against you. No accounts, no
dependencies, nothing leaves your machine except optional album-art lookups.

## Features

- **Full library scan** or filter by **genre / artist** (or both together)
- **Selectable game length**: 5, 10, 20, or all available songs
- **Cumulative snippet playback**: starts at the first 0.1 s; tap **+0.1s /
  +0.25s / +0.5s / +1s** to stack more time (two +1 taps → first 2.1 s plays)
- Replay the snippet **as many times as you want** per round
- Two separate guess boxes — song title and artist, **1 point each**
- Blurred green ✓ / red ✗ feedback after guessing, then the answer is revealed
  with its album cover
- **High score** saved in your browser and shown on the home page
- Reads MP3, M4A/AAC, FLAC, WAV, AIFF — embedded tags when present, filename
  fallback (`Artist - Title.mp3`) otherwise; embedded covers with an iTunes
  Search API fallback

## Usage

### Quick start

```bash
python3 server.py /path/to/your/music     # one or more folders allowed
# then open http://localhost:8765 in your browser
```

That's it — Python 3 (any recent version) is the only requirement. No pip
installs, no npm, no build step.

### Pointing it at your music

The server plays audio files **on disk**. Give it one or more folders:

```bash
python3 server.py ~/Music "~/External Drive/FLACs"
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
| *(folder paths)* | `library.json` → `~/Music` | Folders to scan for audio files |
| `--port N` | `8765` | Port to serve on (binds to 127.0.0.1 only) |

### How to play

1. **Home screen** — choose your music source (*Full library scan* or *Filter
   by genre / artist*), pick a game length, and hit **Start Game**. Your high
   score is displayed here once you've played at least one round.
2. **Each round** — press **▶ Play** to hear the snippet from the very first
   note. The default clip is just **0.1 s**; tap the **+** buttons to stack on
   more time (they accumulate: +1 twice = 2.1 s). Press Play again as often as
   you like — each press restarts from the beginning at the current length.
3. Type the **song title** and/or **artist** into the two boxes (Enter submits)
   and hit **Submit Guess**. Each correct field earns 1 point; matching is
   deliberately forgiving.
4. A blurred ✓ or ✗ flashes, then the reveal card shows the correct song with
   its album cover and a points breakdown. Hit **Next** to continue.
5. After the last round you'll see your final score — beat your high score to
   earn the 🏆 badge.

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