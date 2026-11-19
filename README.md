<p align="center"><img src="static/brand/logo-256.png" alt="MyFootballLens logo" width="160"></p>

# MyFootballLens — lightweight football video analysis

A free tool for anyone curious about football: tag a match, cut highlights, draw on frames, read the stats.
It runs on your own computer, for one person at a time.
A small Python server (FastAPI, in `.venv`) plus a plain HTML/JS UI in your browser.
The browser decodes the video on the GPU, and ffmpeg handles cutting and encoding in a separate low-priority process.
The server idles at about 50 MB of RAM.

## Start

1. **Get the code**, either way:
   - with git: `git clone https://github.com/as13af/MyFootballLens.git`
   - or on GitHub: **Code → Download ZIP**, then unzip it.
2. Install **Python 3.11+** and **ffmpeg**. ffmpeg is needed for exports and proxies; on Windows you can install it with `winget install Gyan.FFmpeg`.
3. Open the folder and double-click **`start.bat`**. The first run creates `.venv` and installs the two dependencies.

You can also start it by hand:

```
python -m venv .venv
.venv\Scripts\pip install -r requirements.txt
.venv\Scripts\python run.py            # opens http://127.0.0.1:8000
```

Options: `--port 8010`, `--no-browser`. `ffmpeg` and `ffprobe` must be on PATH.
To update a git copy later, run `git pull` in the folder (your `data/` folder is never touched).

## Workflow

1. **+ New match**: title, teams and colours, link the video (**Browse…**), and paste rosters one per line (`9 Jordan Smith ST`).
   Or press **Import lineup** and pick the `…_lineup.json` from **Lens Data** (see [Getting match data](#getting-match-data)): it fills in the teams (home = Team A), date, competition, score and both rosters, starters first, then substitutes.
   Optionally add the **round / stage** (e.g. "Matchday 12") and the **final score**: they appear on the playlist's title cards, and the score in the report.
2. Set the **2nd-half kick-off** (video time) so the match clock and the 1st/2nd-half stats are correct.
3. **Tag**: press a code button's letter for Team A, or Shift+letter for Team B.
   - Each press creates a clip using that button's lead/lag, e.g. Shot = −8 s/+4 s.
   - **Toggle** buttons (⟲, e.g. Possession) run until you press them again. Starting the other team's toggle ends the current one.
4. The new tag is selected in the inspector. From there you can:
   - click the pitch for its location (Shift+click, or a second click on Cross/Corner/Free kick, sets the end point);
   - pick a player;
   - press **0–9** for descriptors (Success/Fail, On target, Left/Right/Head…);
   - add a note.
5. **Timeline**:
   - drag clip edges to trim, or drag a clip to move it;
   - double-click a clip to play it;
   - Ctrl+wheel zooms, Shift+wheel pans;
   - click a row label to filter to that row.
6. **Draw** (<kbd>`</kbd>): arrows, runs, lines, rings, player spotlight, zones, freehand and text.
   Saved drawings freeze playback for *Hold* seconds and are burned into exports as freeze-frames.
   - **Live shapes**: tick **Live** on a shape and it stays on after the freeze, moving between keyframes while the match plays,
     e.g. a ring that follows a player's run. See [Live shapes and keyframes](#live-shapes-and-keyframes).
   - **Motion**: drawings animate on their own. See [Animated drawings](#animated-drawings) below.
   - **Curved arrow / curved run / curved line**: click the start, click a point the curve passes through, click the end.
     Esc or right-click cancels.
   - **The shape you just drew stays selected** and plays its effect straight away. Change its Intro / Loop, colour, width or ↔
     and you see it at once; the next shapes you draw use the same settings. Press on the video to start the next shape, or Esc to let go.
   - **Change a shape's style**: with a shape selected, click Arrow, Run, Line or a curved one to turn it into that
     (straight → curved gets a gentle bend: drag the middle handle). Ring ↔ Zone works too. To draw a new one instead, press Esc first.
   - **↔**: gives arrows and runs (straight or curved) a head at both ends, e.g. to show the gap between two lines.
     With nothing selected it applies to the next ones you draw; with an arrow or run selected it switches just that one.
   - **Text**: click where it goes. A text box opens with:
     - text that wraps onto new lines by itself, so you can type a whole sentence in one go (Enter still starts a new line; Ctrl+Enter = done);
     - size;
     - width: how wide the text can get before it wraps, from 15% to 100% of the frame (default 40%). Lines never run past the right edge of the frame;
     - left/centre/right alignment;
     - bold/italic;
     - background (Dark / Light / Colour / None).

     Colour comes from the swatches. Double-click existing text to edit it.
   - **Colours**: pick a swatch, open the rainbow swatch for any colour, or type a HEX code (`#00aaff`, or the short `#0af`) in the box beside it.
     Team colours (Match settings) and code-button colours (Templates) have the same HEX box.
   - **Select tool** (pointer icon):
     - click a shape to select it, then drag to move it;
     - drag its square handles to reshape it, or a curve's round yellow point to change the bend;
     - change its colour or width;
     - **Del** removes it, and **Ctrl+Z** undoes any change.
   - The **Drawings** tab lists every drawing with a preview, its time, and the clip(s) it will be exported with.
     From there you can **View**, **Edit**, change **Hold**, or **Delete** a drawing. Drawings with live shapes are tagged **Live**.
     Drawings that aren't inside any clip are flagged, and **+ Clip here** creates one around them.
   - Yellow triangles on the timeline ruler mark drawings: click one to jump exactly to it, double-click to edit it.
7. **Moments from your notes**: paste notes that end in video timestamps, and every line becomes a clip you can step through and draw on.
   See [Moments from your notes](#moments-from-your-notes) below.
8. **Playlists**: collect clips (the selected tag, ticked tags, or everything matching the filters), reorder them by drag, then **Play all** or **Export MP4**.
   **Right-click a playlist** in the list to **Edit…** its name and notes (what it's for; shown in the app only), **Duplicate** it
   (clips, notes, marks, story cards and review) or **Delete…** it. Drag playlists in the list to put them in your own order.
   A playlist works well as a review of one player:
   - **✓ / ✗**: click to mark a clip as good or needs work. **Auto-mark ✓✗** guesses this from each unmarked clip's note ("good…" / "should've…"); check its guesses.
   - **Theme**: the moment of the game. IP = in possession, OOP = out of possession, AT = attacking transition (defence → attack), DT = defensive transition (attack → defence), SP = set piece.
   - **What happened · Better option**: the clip's note (empty = the tag's own note), plus an optional better option.
   - **Ticked clips**: tick clips in the first column (or the box in the header for all), then
     - **Move to…** / **Copy to…** another playlist of this match, or a new one (they go at the end);
     - **✕ Remove** them from this playlist (the tags themselves are kept);
     - **Copy** (Ctrl+C), open another playlist and **Paste** (Ctrl+V): they go after the selected clip, or at the end.

     Copied and moved clips keep their note, better option, ✓✗ mark and theme. Clips the playlist already has are skipped.
   - **Sort…** reorders the clips once by match time, good first, needs work first, theme, or event → player. You can still drag them afterwards.
   - The strip above the clips shows when in the match they happen, per 5 minutes: green good, sand needs work, grey not marked.
   - **Review…**: write your conclusion as a subtitle, the player's position and minutes played, a rating out of 10, a summary, strengths and things to improve,
     with a live preview of the title cards.
   - **+ Story card**: a text slide that plays in the export, e.g. "In this match Kadek Arel showcases how reliable he is on defense…".
     Give it an optional small label, a headline, a paragraph and its seconds on screen (2–30). Put \*stars\* around words to highlight them.
     It's added in front of the selected clip (or at the top); drag its row anywhere. Click the row to edit it. Story cards fade in and out, and **Play all** skips them.

   Exports are frame-accurate. First pick **where the video is going**: tick one or more destination cards and each becomes its own file.
   They render one after another (see *Export destinations* below).
   In the export dialog you can also switch on or off:
   - **Captions**: ✓ GOOD / ✗ WORK ON · time · event · team · player · labels;
   - **Notes**: each clip's note and its "→ Better:" option under the caption, each wrapped to at most 2 lines (cut with "…") so it stays inside the frame;
   - **Intro card** (player, position, minutes played, score, competition, round and date) and **Closing review card** (your review, in your words), each shown for the seconds you choose. Playlists only;
   - **Story cards**: all of the playlist's story cards, each in its place between the clips;
   - **Drawings** and the **logo**.

   - **What's highlighted**: the selected clip has a solid bar on the left of its row and a glowing outline on the timeline.
     Clips under the playhead show a ▶ in the lists and a sand line on the timeline.
     The code-window button that made the selected clip stays outlined.
9. **Stats**:
   - goals, shots, on target, xG-lite and possession;
   - momentum per 5 minutes;
   - shot map;
   - heatmap / 18 zones / thirds;
   - event matrix with success %;
   - phase time and per-player counts.

   Click a number in the matrix to see those clips.
10. **Report** gives a printable HTML match report (use Print → Save as PDF).
11. **Live** tab: tag against a match clock during the game. Afterwards, enter both kick-off times in the video and **Sync**.
12. **Templates**: edit buttons (name, instant/toggle, lead/lag, hotkey, colour, A+B/neutral, location, end point) and descriptors (group, label, key, success/fail).
13. **Data ▾**: Sportscode-compatible XML import/export (`ALL_INSTANCES`), CSV export, exports folder, and **Exports…** (see below).

### Export destinations

Each card sets the codec, size and frame rate for where the video is going:

| Destination | Format | Starts on | About per minute |
|---|---|---|---|
| **WhatsApp (chat)** | H.264 | 720p · 30 fps | 9-10 MB |
| **WhatsApp (document, HD)** | HEVC | 1080p · 30 fps | 20 MB (send it with Attach → Document so WhatsApp doesn't compress it) |
| **YouTube** | H.264 | 1080p · the video's own frame rate | 60 MB at 30 fps, 85 MB at 60 fps (YouTube's recommended bitrates) |
| **Archive (best quality)** | H.264 | the video's size and frame rate | about 115 MB at 1080p60 |
| **Custom** | H.264 or HEVC | your choice | Small · Balanced · High · Best |

- **Changing a card's settings:** click a card to change its resolution or its **30 / 60 fps** (60 only shows when your video has it).
  The change is remembered for that destination. **Reset to preset** undoes it.
- **Size and time:** every card shows its file size and render time. The times come from a few-second test render on this PC when the dialog opens.
  While another export is rendering, the last measured speeds are shown instead, marked "?".
- **Size limits:** a bar shows how close a WhatsApp document is to its 2 GB limit.
  Over the limit you get one-click fixes: **Switch to 30 fps**, **Lower to 720p** or **Fit to N MB** (lowers the bitrate just enough).
- **Background / ⚡ Fast:**
  - **Background** renders at low priority, so you can keep tagging.
  - **Fast** renders at normal priority, for when you're just waiting.
  - Switch any time, even mid-render, with the ⚡ on the job pill.
- **While it renders:**
  - The pill shows *% · elapsed · time left · done ≈ clock time*, and later exports show *queued · starts ≈*. The browser tab title shows the progress too.
  - The laptop won't go to sleep while an export runs.
  - When it's done, you get a desktop notification and a toast with **Show file**, **Copy file** (paste straight into WhatsApp Desktop or any chat) and a tip for that destination.
- **File names** end with the destination, for example `Ilija Spasojevic Video Analysis · WhatsApp 20261019-120300.mp4`.

**Data → Exports…** lists every file in `data/exports`: what it was made for, size, length, how long it took and when. Each file has these buttons:
- **Show** and **Copy**;
- **Convert…**: a copy for another destination, with the same cards; the original is kept;
- **YouTube description**: a ready-to-paste description with a chapter per clip. YouTube turns the times into chapters; very short clips are merged so each chapter is at least 10 s;
- **Delete**: moves the file to the Recycle Bin.

Encoding uses NVENC if available, then Intel QuickSync. HEVC files are tagged `hvc1` so iPhones and WhatsApp play them.
Without HEVC hardware, HEVC destinations fall back to H.264. Proxies stay H.264, so the app can always play them.

## Moments from your notes

Use this when you watch a match and write notes like these:

```
Luke Vickery Moments
1st Half
0 – 5
LV pressed very well (17:38)
LV made a good run into space (19:22)
LV helping defense (1:00:21)
```

1. Go to **Data ▾ → Paste timestamps…**, or the **Moments** tab → **+ Paste timestamps…**, and paste your notes.
2. Check the preview:
   - every line with a time becomes a moment;
   - lines without a time (titles, "1st Half", "0 – 5") are skipped;
   - the first of those lines becomes the playlist name;
   - a time earlier than the line before it is highlighted, as it's often a typo.
3. Choose the **Player** whose moments these are (required; **+ New player…** adds one who isn't in the roster yet), the **Event** (default *Key moment*), and how many seconds each clip starts before and ends after the timestamp (default 5 and 5).
4. If that player already has a playlist, choose **Add to “…”** (the clips are merged in in video order) or **New playlist**.
5. Press **Add clips**. Each line becomes a clip with your text as its note.

Then open the **Moments** tab to work through them:

- Pick the player at the top. The list, the drawn count, <kbd>N</kbd> / <kbd>Shift+N</kbd> and **Export MP4** cover only that player.
- Click a moment to jump there. The video stops exactly on your timestamp, not at the clip start.
- Press <kbd>N</kbd> / <kbd>Shift+N</kbd> for the next / previous moment.
  If your template gives N to a code button, use the list instead.
- Press <kbd>`</kbd>, **✎ Draw**, or double-click a row to draw on that frame. Rows with a drawing show ✎, and the header counts how many are done.
- **Export MP4** exports every moment as one video, with your drawings as freeze-frames.
  Your notes appear under the caption; untick **Notes** in the export dialog to leave them out.
  Pick **Background music** in the export dialog to play a soft track under the freeze-frames and title cards (see below).
- To mark, sort and review the moments, open their playlist in the **Playlists** tab.
  A playlist named like "Luke Vickery, Right winger, #7" puts the part before the first comma on the title cards as the name and the rest as the subtitle.

Timestamps are read as **video time** (how far into the file), written as `m:ss`, `mm:ss` or `h:mm:ss`, anywhere on the line.
If you paste the same notes again for the same player, moments that already exist are skipped. The same time pasted for another player gives that player their own clip.

### Several players in one match

Every drawing belongs to a player, or is **Shared**:

- A drawing made from a moment (✎ Draw, double-click, or <kbd>`</kbd> after <kbd>N</kbd>) belongs to that moment's player.
- Anywhere else, pick who it's for in the dropdown at the left of the drawing bar; **Save drawing** asks until you do.
- A player's drawing only shows on that player's clips, in playback and in exports. A shared drawing shows on every clip over its time.
- Two players can each have their own drawing on the same frame. While you draw for one, the other's are hidden.
- In the **Drawings** tab, the **For** dropdown on each drawing changes its owner. Drawings made before this existed are shared.

A playlist can belong to a player too (right-click it → **Edit…** → **For**; pasted moments do this for you).
A player's playlists share one **Review** and one **Player card** with photo, so you set them up once.
A playlist that already had its own review or card before it belonged to the player keeps it.
Exports of a player's clips are named after them, e.g. "Luke Vickery - Persijap Jepara Vs Persib Bandung", and the caption shows the player's name.

## Team review

A team review works like a player's moments, but the clips belong to the whole team and are grouped by **phase of play**:
in possession, out of possession, attacking transition, defensive transition and set pieces.

1. Write your notes under phase headings:

   ```
   Persebaya team review
   In possession
   Build-up through the 6 (12:40)
   Switch of play to the far side (30:10)
   Out of possession
   Back line too high (33:10)
   Set pieces
   Near-post corner routine (1:02:30)
   ```

   A heading line is recognised when it starts with a phase name: *In possession*, *Out of possession*,
   *Attacking transition* (or *Transition to attack*, *Counter-attack*), *Defensive transition* (or *Counter-press*),
   *Set pieces*, or the short forms IP, OOP, AT, DT, SP.
   Bullets, numbers, `#` and a trailing colon are fine. Every line under a heading gets that phase, until the next heading.
2. **Paste timestamps…** and pick the team in **For** ("Persebaya · team moments"), not a player.
   The preview shows each line's phase. Lines under no heading get the **Phase** chosen in the dialog (or none).
   Each phase can go back to early in the match; only times out of order *within* a phase are highlighted.
3. **Add clips** makes team moments and a team playlist ("Persebaya, Team review" unless your notes have a title line),
   ordered by phase, then by time. Each clip's phase is the playlist's **Theme** column, where you can still change it.
   Adding more notes to that playlist later slots them into their phase.

In the **Moments** tab, the team appears at the top of its group ("Persebaya · team"), with a **Phase** column.

**Drawings**: a drawing made on a team moment belongs to the team. You can also pick a team ("Persebaya · team")
in the dropdown at the left of the drawing bar or in the Drawings tab. A team's drawing only shows on that team's team moments,
not on its players' clips; a player's drawing doesn't show on team moments. Shared drawings show everywhere, as before.

**Playlists**: right-click → **Edit…** → **For** can make any playlist a team's. A team's playlists share one **Review**.

**Export**: a team playlist exports as "Persebaya - Team review - <match>". The intro card says *Team review*, and
**Phase title cards** (on by default for a team playlist; 3 s each) put a card such as *In possession · 2 clips* in front of
the first clip of each phase. Player playlists can use them too, once their clips have a theme.

## Animated drawings

![Shapes drawing on one after another, then pulsing, flowing and rippling](docs/drawing-motion.gif)

When a drawing appears, its shapes appear one after another: they draw themselves in, fade, pop or type in.
Each shape then loops an effect (pulse, flow, ripple, colour shift, blink or flash) for the whole freeze-frame, or a set number of times.
You choose the effect, speed, strength and timing per shape. You can also present a drawing step by step.
This happens both in the app and in exported MP4s.

**Draw an animated frame**

1. Pause on the moment you want, then press <kbd>`</kbd> (or **✎ Draw**).
2. Draw your shapes in the order you want them to appear, e.g. the run first, then the pass, then the ring around the receiver.
3. Press **▶ Preview** to watch it play from the start.
4. Set **Hold** (how many seconds the frame freezes), then **Save drawing**.
   The button shows *Rendering animation…* for a few seconds while it prepares the frames for exports.

**Choose how shapes move**

The drawing bar has two pickers next to the colours. They work like the colour swatches:
with a shape selected they change that shape; with nothing selected they set up the next shapes you draw.

- **Intro**: how the shape appears.
  - **Draw-on**: it draws itself in (lines grow, rings sweep round, zones open out).
  - **Fade**: it fades in, whole.
  - **Pop**: it grows from its centre with a small bounce.
  - **Typewriter** (text only): letter by letter.
  - **None**: it's there from the first frame, which suits context like a defensive line.

  *Auto* gives draw-on to lines, arrows and zones, pop to rings and spotlights, and typewriter to text.
- **Loop**: what it does afterwards.
  - **Pulse**: a soft breathing glow.
  - **Flow**: dashes march toward the tip, or round a zone. It works on every line, including solid arrows, curves and freehand.
  - **Ripple** (rings and spotlights): rings spreading outward.
  - **Colour shift**: it shifts to a second colour and back.
  - **Soft blink**: it fades out and back in.
  - **Hard flash**: it snaps off and on.
  - **None**.

  *(auto)* marks the default for that shape: pulse for arrows, lines and freehand; flow for runs and zones; ripple for rings and spotlights; none for text.

**The Animation panel**

While you draw, the right-hand side shows the **Animation** panel. Click a shape in its list, or select it on the video, to change just that shape.
With nothing selected, the settings apply to the next shapes you draw.

- **Order**: shapes appear from top to bottom. Drag a row to change the order. The order is also the stacking: later shapes are drawn on top.
- **Speed** (0.5×–3×): how fast the intro and the loop run.
- **Strength** (25%–200%): how strong the loop is, e.g. how bright the pulse or how deep the blink.
- **Loop plays**: *Forever* (for the whole hold), *1×* or *3×*, then the shape stays still.
- **2nd colour**: the colour that *Colour shift* moves to.
- **Wait**: extra seconds after the previous shape before this one appears.
- **Appear together with the previous shape**: both appear at the same time, e.g. a ring with the arrow that points at it.
- **Step-by-step reveal** (for the whole drawing): when playback reaches the drawing, the freeze waits for you instead of using *Hold*.
  <kbd>→</kbd> or a click on the video shows the next part, <kbd>←</kbd> goes back, and <kbd>Space</kbd> continues the video.
  A part is one shape plus the shapes set to appear together with it.
  In the panel's list, the numbers show which part each shape belongs to.
  Exports don't wait; they use the timing (order, waits, speeds) instead.

The panel also shows how long the whole animation takes, and warns you when that's longer than *Hold*.
Press **▶ Preview** to replay everything from the start, and save the drawing to keep your changes.

**Tips**

- Keep **Hold** longer than the animation. The panel tells you when it isn't.
- Give context shapes (a defensive line, a zone) the intro **None** so they're there straight away, and let the key action appear after them.
- Use **Loop plays 1×** or **3×** for an attention-grabbing effect that shouldn't keep going.
- Drawings made before these options keep looking and animating exactly as before.
  Drawings saved before animation existed animate in the app, but export as a still image until you open them and **Save drawing** again.
- Each animated drawing keeps its export frames in `data/drawings/<id>_anim/` (a few MB). They're deleted with the drawing.

## Live shapes and keyframes

Every drawing freezes the video for its **Hold** time. Any shape in it can also be **Live**:
when the video resumes, the freeze-only shapes go and the Live shapes stay on the playing video,
moving, reshaping, changing colour or fading between **keyframes**, like keyframes in a video editor.

1. Pause on the moment, press <kbd>`</kbd>, and draw as usual, e.g. an arrow for the pass and a ring around the runner.
2. Select the ring (Select tool, or click it in the panel's list) and tick **Live** in the Animation panel.
   **Stays for** sets how long it stays after the video resumes (up to 60 s; it grows to cover your last keyframe).
3. Step forward (<kbd>.</kbd> one frame, <kbd>,</kbd> back, or click the keyframe strip) to where the runner has got to.
   Shapes that won't be on screen there are drawn faintly.
4. Drag the ring there (or drag one of its points, recolour it, or change its **Opacity**). That makes a keyframe.
   The first keyframe, at the frozen frame, keeps how the ring looked before.
5. Repeat for as many keyframes as you like, then **▶ Preview** (or <kbd>Space</kbd>): the freeze plays, then the video
   runs on under the Live shapes. **Save drawing**.

The keyframe strip (shown for a selected Live shape) runs from the freeze to when the shape goes:

- diamonds are its keyframes and the red line is the playhead; click a diamond to go to it, or drag it to change its time;
- **◀ / ▶** (or <kbd>←</kbd> / <kbd>→</kbd>) jump between keyframes, and **◆ Add key** / **◇ Remove key** (or <kbd>K</kbd>) adds or removes one at the playhead;
- **Eased** / **Linear** sets how the move that leaves a keyframe runs: eased speeds up and slows down, linear moves at a steady pace.

Freeze-only shapes don't move with keyframes; they keep their intro and loop animations during the freeze.
Line width and text stay the same throughout. Exports show the freeze, then burn the Live shapes into the moving video.
Pressing <kbd>`</kbd> while a drawing's Live shapes are still on screen opens that drawing at that moment;
use **＋ New** to start a separate drawing there instead.

## Background music on freeze-frames

Exported freeze-frames can have soft background music instead of silence.

1. Put your tracks (MP3, M4A, AAC, WAV, OGG or FLAC) in the `bgmusic` folder, next to `app` and `static`.
   It isn't part of the repository, so create it yourself and only use music you're allowed to use (e.g. from Pixabay).
2. In the export dialog, choose **Background music on freeze-frames**: *None*, *Random*, or a track by name.
   Your choice is remembered for the next export.

How it sounds:

- The music plays only during freeze-frames. Clips keep their own match audio.
- It plays at a gentle volume, with soft fades in and out at every freeze.
- It skips the song's quiet intro by itself and comes in where the song is already going.
- It carries on from one freeze to the next like one soundtrack. If the song runs out, it loops back to that point, skipping the fade-out ending.
- New tracks show up the next time you open the export dialog. No restart needed.

## Branding

- **Colours** come from the MyFootballLens palette: #334162, #394D75, #809AD0, #C4AF9A, #660306 and white.
  There are two themes, switched with the sun/moon button in the top bar:
  - **Dark**: flat #334162 everywhere, separated by thin borders, with #809AD0 for active tabs and buttons.
  - **Light**: #809AD0 page, white panels, deep navy #1F2840 text, #334162 buttons with white text.

  Both use #C4AF9A for highlights and #660306 maroon for delete.
  The app follows your Windows light/dark setting until you press the button, then remembers your choice.
  Pitches stay navy in both themes; in dark they are one shade deeper (#2A3654) so they stand out from the flat background.
  The video area stays black in both themes.
- **Fonts** (all bundled, all SIL Open Font License; licence texts are in `static/fonts/OFL-*.txt`):
  - **Inter**: interface text, the match report, and the captions on exported videos (`app/assets/fonts/Inter-600.ttf`).
  - **Hubot Sans**: the app name, the intro and big headings.
  - **JetBrains Mono**: timecodes, the match clock and the timeline ruler, so digits stay put while the video plays.
- **Logo**: the MyFootballLens logo appears in the top bar and on the splash screen (`static/brand/`).
  The browser-tab icon is the transparent wordmark (`static/brand/favicon-64.png`).
- **Exports**: exported videos get the transparent logo bottom-right, at about 12% of the height and 85% opacity.
  Untick **Add MyFootballLens logo** in the export dialog to leave it out.
- The repository holds only the small logo copies the app needs.
  The full-size originals are kept privately in a local `logo/` folder, which is not uploaded.
  If you change the logo, regenerate the copies from those originals (with the app stopped):
  ```
  ffmpeg -y -i logo\2131.png -vf "format=rgba,colorkey=0xFFFFFF:0.06:0.12,scale=600:600:flags=lanczos" app\assets\watermark.png
  ffmpeg -y -i logo\2131.png -vf "scale=256:256:flags=lanczos" static\brand\logo-256.png
  ffmpeg -y -i "logo\2nd Logo_transparentadsa.png" -vf "format=rgba,scale=64:64:flags=lanczos" static\brand\favicon-64.png
  ```

### Custom look

Exports can use a look of your own instead, for your club, channel or team: black and white, in your fonts, with your logo.

1. Put your fonts (`.otf` or `.ttf`) in a `fonts` folder next to `app` and `static`.
2. Put your logos (PNG, white on a transparent background) in a `my_logo` folder.

Neither folder is part of the repository, so your fonts and logos are never uploaded.
In the export dialog, choose **Look → Custom**; your choice is remembered.
It is the default as soon as the `fonts` folder has a font.

What the fonts do:

- **Headings font**: names, headlines, labels, ratings, and the caption line on clips (UPPERCASE).
  This is your heaviest family.
- **Text font**: subtitles, stats, bullets and the notes under the caption.
  This is another sans family; with none, Inter is used.
- **Quote font**: the story card paragraph and the review summary.
  This is a serif family; with none, the text font is used.

What the logos do:

- The most compact logo goes bottom-right on every clip, white with a soft shadow.
- The widest one goes on the black title, story, review and player cards.

Colours:

- Cards are black, with white and grey type.
- Captions are a white chip with black type, with the notes underneath in a black box.
- Team colours and the heatmap keep their colours, because they carry information.
- Gold, silver and bronze ranks become white, light grey and grey.

With the Custom look on, white is the first drawing colour.
New text boxes start in the original font, whichever look is on.
The text box has a **Font** list with Original and every font in the `fonts` folder, each name shown in its own font.
**B** and **I** are greyed out when the chosen font has no real bold or italic, so the browser never fakes them.

To choose the roles yourself, add `fonts/brand.json` (font family names, and file names from `my_logo`):

```
{"heading": "Oswald", "body": "Open Sans", "quote": "Lora",
 "watermark": "badge.png", "card": "wordmark.png"}
```

Characters a font doesn't have are swapped in the captions: ✓ and ✗ are left out, and → becomes a dash.
That way no empty boxes appear.
The logos are prepared once into `my_logo/.cache`, and again whenever you replace a file.

## Getting match data

The lineup import, the heatmap animations and the player card read match files (JSON) made by **Lens Data**,
a separate companion tool that is not part of this repository. Everything else in MyFootballLens works without it.

If you'd like Lens Data, get in touch with me on GitHub: [@as13af](https://github.com/as13af).

The files it makes, and where they go:
- `…_lineup.json` → **+ New match → Import lineup** (teams, date, score and both rosters);
- a player's `…_<event id>.json` (not the `_summary` one) → **Heatmap ↗**, and **Player card…** in a playlist.

## Heatmap animations

Click **Heatmap ↗** in the top bar. It opens the heatmap page in a new tab. There you load a player's match JSON from
Lens Data (the `…_<event id>.json` file, not the `_summary` one) and get an animated heatmap clip for highlight videos.

- **What it shows**:
  1. The title and stat strip rise in.
  2. The heat blooms from the player's own goal toward the attacking end.
  3. The player's passes, carries, dribbles, defensive actions and shots are drawn one group at a time, in the colours of Lens Data's action maps.
  4. Key moments slow down, pulse and get a caption: the assist, key passes, and shots with their minute and xG.
  5. The share of touches per third and per channel (left, centre, right) counts up.
  6. The heat glows gently on the end hold.

  The file holds no times for passes or touches, so the order is staged. Only shots have a real minute.
  Files without pass data still give a clip with the heat and the shots.
- **Live controls**:
  - Heat: spread, intensity, faint cut-off, opacity and colours.
  - Motion: length, frame rate, end hold, glow, key-moment slow-down, easing and replay order.
  - Layers: switch each one on or off.
  - Pitch & colours: background, line colour and opacity, attack to the left, mirror top ↔ bottom.

  Space plays and pauses, and the slider scrubs. The look matches heatmap.py: the same colours and the same σ=4 blur.
- **Sizes**: 16:9 1920×1080, 1:1 1080×1080 (horizontal pitch), 9:16 1080×1920 and 4:5 1080×1350 (vertical pitch, attacking upward).
- **Outputs**, saved to `data/exports/heatmaps/` (**Open folder**):

  | Output | What it is | Use it in |
  |---|---|---|
  | MP4 (pitch + heat) | H.264, constant frame rate, BT.709, a keyframe every second | Any editor or player |
  | Green-screen MP4 | Over chroma green | CapCut *Chroma key*, Premiere *Ultra Key* |
  | Alpha MOV | ProRes 4444 with real transparency | Premiere Pro, DaVinci Resolve, Final Cut |
  | PNG sequence (ZIP) | Transparent frames | Anything that imports an image sequence |

  Every overlay output (green, alpha, PNG) is written twice, **with** and **without** pitch lines.
  An 8 s alpha MOV at 1080p60 is about 250 MB, and each PNG ZIP is about 350 MB.
- **Presets**: save your settings under a name (they are stored in `data/heatmap_presets.json`).
  The page also remembers the last settings and the last file you loaded.
- The browser draws every frame and ffmpeg encodes it, so no new Python packages are needed.
  An 8 s 1080p60 clip takes about a minute to draw. Encoding takes from a few seconds (MP4) to about a minute (all outputs).

## Keyboard

| Key | Action |
|---|---|
| Space | Play / pause (Live tab: start / pause clock) |
| ← / → | −5 s / +5 s (Shift: 1 s) |
| , / . | Frame back / forward |
| [ / ] | Slower / faster (0.25×–4×) |
| letter / Shift+letter | Tag for Team A / Team B |
| 0–9 | Descriptor on the selected tag |
| Enter | Play selected clip |
| PgUp / PgDn | Previous / next tag (respects filters) |
| Del | Delete selected tag (with Undo) |
| ` | Draw on frame (Esc closes, Ctrl+Z undoes) |
| → / ← | On a step-by-step drawing: show the next / previous part (Space continues) |
| Esc | Stop playlist / deselect |

## Keeping it light

- **Long, 4K or odd-codec files**: Match settings → **Create 720p proxy**. Playback then uses the proxy, which has a keyframe every second for instant seeking, while exports still use the original file.
- **Stutters on seek, clip jumps or frame steps at full quality**: many broadcast and YouTube downloads have a keyframe only every 5–6 s. Double-click `prepare.bat` to open the *Prepare match videos* window, click **Add videos…**, then **Start**. The window shows progress, time left and a full log, and **Stop** removes the unfinished file. You can also drag videos onto `prepare.bat` to put them in the list, or skip the window with `python prepare.py "a.mp4" "b.mp4"`. It writes `a - fixed.mp4` next to each file, at the same resolution, with a keyframe every second and the index at the start. Then open the `- fixed` file in the app. Options: `--height 720`, `--quality 23` (lower = better and bigger; default 25), `--force`.
- To use a separate data folder (for testing, or a second workspace), set `VAT_DATA_DIR` before starting, e.g. `set VAT_DATA_DIR=D:\analysis-2027` then run `start.bat`.
- Videos are linked by path, never copied. If you move a file, re-link it in Match settings.
- Everything lives in `data/`:
  - `analysis.db` (SQLite);
  - `backups/` (the last 10 copies, taken automatically at every start);
  - `exports/`, `drawings/` and `proxies/`.

## Layout

```
run.py / start.bat      launcher (picks a free port, opens the browser)
prepare.bat / .py       re-encodes match videos for smooth seeking (see Keeping it light)
app/main.py             JSON API, video streaming (HTTP Range), report route
app/db.py               SQLite schema, backups, helpers
app/export.py           ffmpeg jobs: highlight export, proxies, encoder detection
app/heatmap.py          heatmap animation clips: frame upload, encodes, presets
app/stats.py            matrix, possession, xG-lite, momentum, positions()
app/report.py           printable report (inline SVG)
app/sportscode_xml.py   XML import/export
app/plugins/            reserved for a future OpenCV/YOLO tracker (see docstring)
app/addons/             loader for your own local add-ons; the add-ons themselves and static/addons/ aren't uploaded
static/                 index.html, heatmap.html, css, js modules (no build step)
tests/                  python -m unittest tests.test_heatmap, then tests.test_team (one at a time; each uses a temporary VAT_DATA_DIR)
```

## Future: computer vision

v1 is deliberately manual (no OpenCV/YOLO), because PyTorch+YOLO would add 2–3 GB of install and 1.5–4 GB of RAM.
The hooks for adding it later are already in place:

- the `tracks` and `calibration` tables;
- the plugin contract in `app/plugins/__init__.py`;
- `stats.positions(source="tracks")`.

A tracker would install from its own `requirements-ai.txt`, run offline as a separate process, and feed the existing heatmaps.

## License

MyFootballLens is **open source** under the [MIT License](LICENSE). Copyright © 2026 Ali Shidqie.
You're welcome to use it, study it, modify it and build your own analysis tools from it.
Please keep the copyright notice in copies of the code.

The **MyFootballLens name and logo** are not covered by the MIT License.
If you publish a modified version, give it its own name and logo.
See [TRADEMARKS.md](TRADEMARKS.md).

Bundled third-party components (the Inter, Hubot Sans and JetBrains Mono fonts) keep their own open licences.
See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

Other product names, such as Sportscode, belong to their respective owners.
They are mentioned only to describe file-format compatibility.
MyFootballLens is not affiliated with or endorsed by them.
