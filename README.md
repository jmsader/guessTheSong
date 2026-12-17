# 🎵 Guess That Song

A local web game that plays short snippets from your music library — you guess
the song title (1 pt) and artist (1 pt) with fuzzy ("blurry") matching.

## Run it

```bash
python3 server.py /path/to/your/music     # one or more folders
# then open http://localhost:8765
```

Options:
- `--port 8765` — change the port (default 8765)
- No folder given? It reads `library.json` (`{"music_dirs": ["..."]}`), else falls back to `~/Music`.

Supported formats: MP3, M4A/AAC, FLAC, WAV, AIFF. Tags (title/artist/album/genre)
are read from embedded metadata when present; otherwise guessed from the filename
(`Artist - Title.mp3` works great). Album art comes from embedded covers, with an
iTunes Search API fallback when internet is available.

## How to play

1. **Home** — pick *Full library scan* or filter by *genre / artist*, choose game
   length (5 / 10 / 20 / all), and hit Start. Your high score shows on the home page.
2. **Each round** — press ▶ Play to hear the snippet. The default clip is just the
   first **0.1 s**; tap **+0.1s / +0.25s / +0.5s / +1s** to stack more time onto it
   (e.g. two +1 taps → first 2.1 s plays). Replay as often as you like.
3. Type the song and artist, then Submit. A blurred green ✓ or red ✗ flashes, then
   the correct song is revealed with its album cover.

## Notes

- Server binds to `127.0.0.1` only — nothing is exposed to your network.
- High score is stored in your browser (localStorage).
- Cover-art cache lives in `.cover_cache/`.