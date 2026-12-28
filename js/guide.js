// Help: a guided tour of the screen, "what each tab does", a cheat sheet for asking Claude for changes, and shortcuts.
const $ = id => document.getElementById(id);

const TOUR = [
  { sel: '#btnOpen', title: 'Open a video', text: 'Start here. Pick a lecture or screen recording (MP4, MOV, MKV or WebM) from your computer. It is only read, never changed, and nothing is uploaded. No video? Use “Start a slideshow” in the middle of the screen.' },
  { sel: '#canvasWrap', title: 'The preview', text: 'This is what the final video will look like, in the shape you pick under Format. When a drawing tool or an overlay is selected you can drag things right here.' },
  { sel: '.transport', title: 'Play and move', text: 'Play, jump back or forward 5 seconds. Space plays or pauses; the arrow keys step one frame (hold Shift for 5 seconds).' },
  { sel: '#tl', title: 'The video timeline', text: 'Each coloured block is a clip. Click a block to jump to it. Split (S) cuts at the playhead; Delete removes the highlighted clip; ◀ ▶ move it earlier or later.' },
  { sel: '#fxlane', title: 'Drawings strip', text: 'Appears once you add drawings, pictures or an inset video. One bar each. Click to select, drag to move, drag an edge to change the length. Dashed bars are groups.', optional: true },
  { sel: '.trimrow', title: 'Cutting tools', text: 'Trim start/end keeps only the part you want. “Remove from here … to here” deletes a section and closes the gap. Undo and Redo are here too.' },
  { sel: '#panelToggle', title: 'Show or hide the tools', text: 'This round button opens and closes the tools panel, so the preview can use the whole screen. Key T does the same.' },
  { sel: '.tabs', tab: 'format', title: 'The tabs', text: 'Format (shape and size) · Watermark · Captions · Audio · Cards (title cards and slideshows) · Overlays (inset video, pictures, GIFs) · Highlight (arrows, pen, zoom, groups) · Transitions (cuts, speed, looks) · Project (steps, checkpoints, packages) · Export.' },
  { sel: '#tab-exp', tab: 'exp', title: 'Export', text: 'Last step. Pick Insta story, Reels/Shorts or YouTube, then Export. Long videos take a while; keep this page open.' },
  { sel: '#btnBackup', title: 'Keep your work safe', text: 'Your edits save automatically in this browser. “Save backup” downloads them (with your pictures and voices) as one file. Under the Project tab you can also make an “edits file” to reopen on another computer.' },
];

const TABS = [
  ['Format', 'Choose Insta story, Reels/Shorts or YouTube shape; fit the whole picture with a blurred/black/colour background, or fill the frame.'],
  ['Watermark', 'Keep a library of logo/text watermarks, pick one, and set position, size and opacity.'],
  ['Captions', 'Paste your Tamil or English text and set when each line shows; style and position are adjustable.'],
  ['Audio', 'Take out the voice only, clean background noise, level the volume, add voices or music (with repeat and fade).'],
  ['Cards', 'Title cards and picture slideshows with text, backgrounds, zoom and fade. “Change many at once” sets all slides together.'],
  ['Overlays', 'An inset video (picture-in-picture) that can swap with the main video, and pictures, memes and GIFs.'],
  ['Highlight', 'Arrow, highlighter, box, oval, spotlight, zoom, click ripple and stickers. Group several so they share one time and appear in the order you choose.'],
  ['Transitions', 'Transition at each cut, fade at the end, speed of a clip (slow motion or fast), and colour looks.'],
  ['Project', 'Step list (jump to any earlier step), checkpoints, backups and zip packages.'],
  ['Export', 'Make the final MP4, or the audio only.'],
];

const CHEAT = [
  ['Ask for only what changed', 'Please send only the files that need an update, in a zip with the same folder structure as my repo.'],
  ['Report a problem', 'Something is not working.\n1) What I did (steps): …\n2) What I expected: …\n3) What happened instead (and any red message): …\n4) Which tab/tool, and was the video playing or paused: …\nI use Chrome on Windows. I already reloaded the page twice after uploading the files.'],
  ['Ask for a new feature', 'I want to add: … \nWhy / when I would use it: … \nWhere in the app I imagine it (tab or button): … \nHow it should behave, step by step: … \nPlease tell me first if it is too big and how you would split it into steps.'],
  ['Change how something looks', 'In the … tab, please change … (for example: make the buttons bigger, rename “…” to “…”, put … above …). Keep everything else as it is and send only the changed files.'],
  ['Ask “how do I…?”', 'I am a beginner. In this app, how do I … ? Please answer in short numbered steps and name the tab and button for each step.'],
  ['Ask what is possible', 'Before building anything: can this app already do …? If not, how hard would it be, and what are the options?'],
  ['Plan before building', 'Don’t write code yet. List the steps you would take to add …, what could go wrong, and what you need from me. I will say “go” when ready.'],
  ['Check my project file', 'I am attaching my edits file / backup. Please open it and tell me what is inside (clips, drawings, captions) and whether anything looks broken.'],
  ['Speed or size problems', 'The editor feels slow when … (video length, resolution, what I was doing). My laptop: … Please find out why and suggest the cheapest fix first.'],
];

const SHORTCUTS = [
  ['Space', 'Play / pause'], ['← →', 'One frame back / forward'], ['Shift + ← →', '5 seconds back / forward'],
  ['S', 'Split at the playhead'], ['Delete', 'Remove the highlighted clip'], ['I / O', 'Trim start / end here'],
  ['X then C', 'Start and finish removing a section'], ['Ctrl + Z / Ctrl + Y', 'Undo / redo'],
  ['T', 'Show or hide the tools panel'], ['Esc', 'Stop the drawing tool'],
];

function el(tag, cls, text) { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }

export function bindGuide({ openTab }) {
  const modal = $('guide'), body = $('guideBody');
  const show = name => {
    document.querySelectorAll('#guide .gtab').forEach(b => b.classList.toggle('on', b.dataset.g === name));
    body.textContent = '';
    if (name === 'tour') {
      body.append(el('p', 'muted', 'A short walk through the screen. It points at each part in turn.'));
      const b = el('button', 'primary', '▶ Start the tour'); b.onclick = () => { close(); startTour(); }; body.append(b);
      body.append(el('h4', null, 'First video in five steps'));
      const ol = el('ol');
      ['Open a video (or start a slideshow).', 'Split (S) where you want to cut, and Delete the parts you don’t need.', 'Add a title card, captions, a watermark or a drawing if you like.', 'Pick the shape under Format (Insta, Reels, YouTube).', 'Export, and Save backup if you will come back to it.'].forEach(t => ol.append(el('li', null, t)));
      body.append(ol);
    } else if (name === 'tabs') {
      TABS.forEach(([n, t]) => { const r = el('div', 'grow'); r.append(el('b', null, n), el('span', null, ' — ' + t)); body.append(r); });
    } else if (name === 'ask') {
      body.append(el('p', 'muted', 'Copy a message, fill in the “…” parts, and send it to Claude. Clear messages get better results.'));
      CHEAT.forEach(([t, m]) => {
        const box = el('div', 'cheat'); box.append(el('b', null, t));
        const pre = el('pre', null, m); box.append(pre);
        const c = el('button', null, 'Copy'); c.onclick = async () => { try { await navigator.clipboard.writeText(m); c.textContent = 'Copied ✓'; } catch (e) { c.textContent = 'Select and copy'; } setTimeout(() => { c.textContent = 'Copy'; }, 1500); };
        box.append(c); body.append(box);
      });
    } else {
      const t = el('table', 'gtable');
      SHORTCUTS.forEach(([k, d]) => { const r = el('tr'); r.append(el('td', null, k), el('td', null, d)); t.append(r); });
      body.append(t);
    }
  };
  const open = (name = 'tour') => { modal.hidden = false; show(name); };
  const close = () => { modal.hidden = true; };
  $('btnGuide').onclick = () => open('tour');
  $('guideClose').onclick = close;
  modal.addEventListener('click', e => { if (e.target === modal) close(); });
  document.querySelectorAll('#guide .gtab').forEach(b => b.onclick = () => show(b.dataset.g));
  window.addEventListener('keydown', e => { if (e.key === 'Escape' && !modal.hidden) close(); });

  // ---- the tour: dim the page, outline one part, explain it ----
  let i = 0, active = false;
  const hl = $('tourHl'), card = $('tourCard');
  function place() {
    const s = TOUR[i];
    if ((s.tab || s.sel === '.tabs') && document.body.classList.contains('panel-hidden')) $('panelToggle').click();
    if (s.tab) openTab(s.tab);
    let t = document.querySelector(s.sel);
    if (!t || t.hidden || !t.getClientRects().length) t = document.querySelector(s.sel + ',#stage');
    const r = t.getBoundingClientRect();
    t.scrollIntoView({ block: 'nearest' });
    const r2 = t.getBoundingClientRect();
    Object.assign(hl.style, { left: r2.left - 6 + 'px', top: r2.top - 6 + 'px', width: r2.width + 12 + 'px', height: r2.height + 12 + 'px' });
    $('tourTitle').textContent = `${i + 1}/${TOUR.length}  ${s.title}`;
    $('tourText').textContent = s.text;
    $('tourBack').disabled = i === 0;
    $('tourNext').textContent = i === TOUR.length - 1 ? 'Done' : 'Next ▶';
    const cw = 320, below = r2.bottom + 14 + 170 < innerHeight;
    card.style.left = Math.max(10, Math.min(innerWidth - cw - 10, r2.left)) + 'px';
    card.style.top = (below ? r2.bottom + 14 : Math.max(10, r2.top - 14 - card.offsetHeight)) + 'px';
  }
  function startTour() { i = 0; active = true; $('tour').hidden = false; place(); }
  function stopTour() { active = false; $('tour').hidden = true; }
  $('tourNext').onclick = () => { if (i >= TOUR.length - 1) stopTour(); else { i++; place(); } };
  $('tourBack').onclick = () => { if (i > 0) { i--; place(); } };
  $('tourClose').onclick = stopTour;
  window.addEventListener('resize', () => { if (active) place(); });
  window.addEventListener('keydown', e => { if (active && e.key === 'Escape') stopTour(); });
  // first visit: offer the tour once
  try { if (!localStorage.getItem('ve.guideSeen')) { localStorage.setItem('ve.guideSeen', '1'); setTimeout(() => open('tour'), 600); } } catch (e) { /* ignore */ }
}

// the side toggle for the tools panel
export function bindPanelToggle() {
  const b = $('panelToggle');
  const set = hide => {
    document.body.classList.toggle('panel-hidden', hide);
    b.textContent = hide ? '⚙' : '⮞';
    b.title = hide ? 'Show the tools (T)' : 'Hide the tools (T)';
    b.setAttribute('aria-label', b.title);
    try { localStorage.setItem('ve.panelHidden', hide ? '1' : ''); } catch (e) { /* ignore */ }
    window.dispatchEvent(new Event('resize'));
  };
  let hidden = false;
  try { hidden = !!localStorage.getItem('ve.panelHidden'); } catch (e) { /* ignore */ }
  set(hidden);
  b.onclick = () => { hidden = !hidden; set(hidden); };
  window.addEventListener('keydown', e => {
    if (e.key.toLowerCase() !== 't' || e.ctrlKey || e.metaKey || e.altKey) return;
    const tg = e.target && e.target.tagName;
    if (tg === 'INPUT' || tg === 'TEXTAREA' || tg === 'SELECT' || (e.target && e.target.isContentEditable)) return;
    hidden = !hidden; set(hidden);
  });
}
