# Lecture Video Editor (phase 1)

A video editor that runs in your browser. **Nothing is uploaded** - your videos stay on your computer, and after the first load it works offline.

## Phase 1 features
- Open a video, preview it, trim the start/end, and cut out sections (mistakes, pauses)
- Watermarks: text or image/logo, saved in a library, pick one per video, drag it on the preview
- Captions: paste your text -> timed automatically; Tap-to-sync for exact timing; edit any caption; import/export .srt
- Formats: YouTube 16:9, Insta Story/Reels/Shorts 9:16, 4:5, 1:1 (blurred background, or crop to fill)
- Sound: save only the sound (M4A or WAV); remove background noise (free offline model); even out the volume; mute or lower the video's own sound
- Other voices and music: add audio files or record a voice-over right in the editor, place them at any moment, set their volume, and lower or silence the video's own sound while they play
- Export to MP4 using your graphics chip; "Test speed" button; autosave; backup file

## Phase 1 limits (coming later)
- Export reads **MP4 / MOV** files (H.264 video, AAC sound): Windows Game Bar, most phones in "Most compatible" mode, OBS in MP4
- Not yet: picture-in-picture, arrows/highlighter/zoom effects, GIFs/memes, auto-captions, separating a voice from background MUSIC, interactive guide
- If your browser cannot make AAC sound, processed sound is saved as Opus in the MP4 (and M4A becomes WAV). Untouched sound is always copied as-is.

## Put it online (GitHub Pages, free)
1. In your repository click **Add file -> Upload files**.
2. Drag in everything that is inside this folder (index.html, style.css, sw.js, manifest.webmanifest, the two icon files, and the `js` and `lib` folders; `lib` is about 2 MB because it holds the noise-removal model). Click **Commit changes**.
3. Go to **Settings -> Pages**, choose **Deploy from a branch**, branch **main**, folder **/ (root)**, Save.
4. After 1-2 minutes open `https://YOUR-USERNAME.github.io/YOUR-REPO/` in Chrome. Click the install icon in the address bar to install it as an app.

When you upload a new version later, close and reopen the app twice so it picks up the update.
