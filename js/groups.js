// Groups: several drawings / pictures that share one time window on the video.
//   project.groups = [{ id, name, start, len, mode, order:[overlayId, ...] }]   and  overlay.grp = group id
// The group decides the start/length of its members (applyGroup), so rendering and export need nothing new.
const uid = () => Math.random().toString(36).slice(2, 9);
export const MODES = {
  build: 'One after another, each stays until the end',
  slots: 'One after another, each only in its own turn',
  together: 'All at the same time',
};
export const newGroup = (name, order, start, len, mode = 'build') => ({ id: uid(), name, order: [...order], start, len, mode });
const r2 = v => Math.round(v * 100) / 100;

export function applyGroup(project, g) {
  const mem = g.order.map(id => project.overlays.find(o => o.id === id)).filter(Boolean);
  const n = mem.length;
  if (!n) return;
  g.len = r2(Math.max(g.len, g.mode === 'together' ? 0.3 : 0.4 * n));
  g.start = r2(Math.max(0, g.start));
  const step = g.len / n;
  mem.forEach((o, i) => {
    o.grp = g.id;
    if (g.mode === 'together') { o.start = g.start; o.len = g.len; }
    else if (g.mode === 'slots') { o.start = r2(g.start + i * step); o.len = r2(step); }
    else { o.start = r2(g.start + i * step); o.len = r2(g.len - i * step); }
  });
}

// After any edit: forget members that no longer exist, and read the group's time back from its members.
export function syncGroups(project) {
  const byId = new Map(project.overlays.map(o => [o.id, o]));
  project.groups = (project.groups || []).filter(g => {
    g.order = g.order.filter(id => byId.has(id) && (byId.get(id).grp === g.id || !byId.get(id).grp));
    return g.order.length > 0;
  });
  const ids = new Set(project.groups.map(g => g.id));
  for (const o of project.overlays) if (o.grp && !ids.has(o.grp)) delete o.grp;
  for (const g of project.groups) {
    let a = Infinity, b = 0;
    for (const id of g.order) { const o = byId.get(id); o.grp = g.id; a = Math.min(a, o.start); b = Math.max(b, o.start + o.len); }
    g.start = r2(a); g.len = r2(Math.max(0.2, b - a));
  }
}
