import type { IndexDocEvent, IndexVectorEvent, RecallMapPoint } from "@/lib/recall";
import { DOC_TYPES, cssVar, docTypeMeta } from "./docTypes";

// Canvas 2D drawing for the indexing view. One canvas shows the pipeline the
// way it really runs, left to right:
//   read   a document card slides in (real title, type and agent)
//   chunk  it breaks into chunks that flow into the embedding model
//   embed  the model emits the vector (bars are the run's real preview values)
//   place  the vector flies to its real projected position on the map and
//          lands next to similar content, linked to its nearest neighbours.
// After a run (or with no run) only the map is drawn. No React in here: the
// component feeds it stream events and reads hover hits back.

export interface MapPoint {
  x: number; y: number; docId: string; type: string; title: string; agent: string;
}

export interface CardInput {
  docId: string; type: string; title: string; agentLabel: string; agentColor: string; chunks: number;
}

interface Rect { x: number; y: number; w: number; h: number }
interface Layout { pipe: Rect | null; map: Rect; core: { x: number; y: number; r: number }; cardW: number }
interface Card extends CardInput { t0: number; slot: number }
interface Chip { sx: number; sy: number; cx: number; cy: number; t0: number; dur: number; color: string }
interface Packet { p: MapPoint; vals: number[]; t0: number; dur: number; color: string; flashed?: boolean }
interface Pulse { p: MapPoint; t0: number }
interface Link { a: MapPoint; b: MapPoint; t0: number }

const MAX_POINTS = 20000;
const MAX_CHIPS = 160;
const MAX_PACKETS = 24;
const SLOTS = 3;
const CARD_IN = 260;          // slide in
const CARD_BREAK = 620;       // chunks start leaving
const CARD_LIFE = 1150;       // card gone
const CHIP_MS = 620;
const PACKET_MS = 900;
const PULSE_MS = 900;
const LINK_MS = 1800;
const FRESH_MS = 2200;
const BARS = 16;

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2);
const easeOut = (t: number) => 1 - Math.pow(1 - t, 3);
const clamp01 = (t: number) => Math.max(0, Math.min(1, t));

function bezier(a: number, c: number, b: number, t: number) {
  const u = 1 - t;
  return u * u * a + 2 * u * t * c + t * t * b;
}

export class TheaterEngine {
  points: MapPoint[] = [];
  private byId = new Map<string, MapPoint>();
  private born = new Map<string, number>();
  private cards: Card[] = [];
  private chips: Chip[] = [];
  private packets: Packet[] = [];
  private pulses: Pulse[] = [];
  private links: Link[] = [];
  /** Docs whose card is on stage: their vector waits for the card's chunks to reach the model. */
  private staged = new Map<string, number>();
  private canvas: HTMLCanvasElement | null = null;
  private raf = 0;
  private dead = false;
  private reduced = false;
  private live = false;
  private hover: MapPoint | null = null;
  private colors: Record<string, string> = {};
  private colorsAt = -Infinity;
  private font = "system-ui, sans-serif";
  private model = "";
  private flashAt = -Infinity;
  private nextSlot = 0;
  /** Extent of the plotted points; the map is scaled to fill its area. Only grows during a run. */
  private bounds = { minX: -1, maxX: 1, minY: -1, maxY: 1, empty: true };
  /** What is drawn: eases toward `bounds` so a growing map rescales smoothly. */
  private view: { minX: number; maxX: number; minY: number; maxY: number } | null = null;

  attach(canvas: HTMLCanvasElement, reduced: boolean) {
    this.canvas = canvas;
    this.reduced = reduced;
    this.font = getComputedStyle(canvas).fontFamily || this.font;
    this.resize();
  }

  setReduced(reduced: boolean) { this.reduced = reduced; this.kick(true); }
  setModel(name: string) { this.model = name; this.kick(); }
  /** Live mode draws the pipeline beside the map and keeps the model spinning. */
  setLive(live: boolean) { this.live = live; this.kick(); }

  destroy() {
    this.dead = true;
    if (this.raf) cancelAnimationFrame(this.raf);
    this.raf = 0;
  }

  reset() {
    this.view = null;
    this.bounds = { minX: -1, maxX: 1, minY: -1, maxY: 1, empty: true };
    this.points = [];
    this.byId.clear();
    this.born.clear();
    this.cards = [];
    this.chips = [];
    this.packets = [];
    this.pulses = [];
    this.links = [];
    this.staged.clear();
    this.hover = null;
    this.kick(true);
  }

  /** The saved map of a finished index; no landing animation. */
  setMap(points: RecallMapPoint[]) {
    this.view = null;
    this.bounds = { minX: -1, maxX: 1, minY: -1, maxY: 1, empty: true };
    this.points = [];
    this.byId.clear();
    this.born.clear();
    this.pulses = [];
    this.links = [];
    this.hover = null;
    for (const p of points) this.place(p.doc_id, p.doc_type, p.title, p.agent, p.xy, false);
    this.fitRobust();
    this.kick();
  }

  /** Points already in the index, drawn quietly so a run's new items land among them. */
  addExisting(points: RecallMapPoint[]) {
    for (const p of points) this.place(p.doc_id, p.doc_type, p.title, p.agent, p.xy, false);
    this.fitRobust();
    this.kick();
  }

  /** A sampled document: show its card and send its chunks to the model. */
  showCard(c: CardInput) {
    if (this.reduced || !this.canvas) return;
    const now = performance.now();
    const slot = this.nextSlot++ % SLOTS;
    this.cards = this.cards.filter((k) => k.slot !== slot);
    this.cards.push({ ...c, t0: now, slot });
    this.staged.set(c.docId, now);
    const L = this.layout();
    if (L.pipe) {
      const { y: cy } = this.slotY(L, slot);
      const sx = L.pipe.x + 8 + L.cardW;
      const color = this.typeColor(c.type);
      const n = Math.max(3, Math.min(c.chunks || 1, 9));
      for (let i = 0; i < n; i++) {
        this.chips.push({
          sx: sx - 6, sy: cy + (Math.random() - 0.5) * 16,
          cx: (sx + L.core.x) / 2, cy: cy + (L.core.y - cy) * 0.15 + (Math.random() - 0.5) * 30,
          t0: now + CARD_BREAK + i * 45, dur: CHIP_MS + Math.random() * 120, color,
        });
      }
      if (this.chips.length > MAX_CHIPS) this.chips.splice(0, this.chips.length - MAX_CHIPS);
    }
    this.kick();
  }

  /** A doc event without a card (sampled out, or reused chunks): place it now. */
  noteDoc(ev: IndexDocEvent, animate = true) {
    if (!ev.xy || this.staged.has(ev.doc_id)) return;
    this.place(ev.doc_id, ev.doc_type, ev.title, ev.agent, ev.xy, animate && !this.reduced);
  }

  /** The model returned a vector: fly it from the model to its place on the map. */
  addVector(ev: IndexVectorEvent, title = "", agent = "", animate = true) {
    const now = performance.now();
    const stagedAt = this.staged.get(ev.doc_id);
    this.staged.delete(ev.doc_id);
    const existing = this.byId.get(ev.doc_id);
    const p: MapPoint = existing ?? {
      x: ev.xy[0], y: ev.xy[1], docId: ev.doc_id, type: ev.doc_type, title, agent,
    };
    if (!animate || this.reduced || stagedAt === undefined || this.packets.length >= MAX_PACKETS || !this.layout().pipe) {
      if (!existing) this.place(p.docId, p.type, p.title, p.agent, [p.x, p.y], animate && !this.reduced);
      return;
    }
    const start = Math.max(now, stagedAt + CARD_BREAK + CHIP_MS);
    const vals = Array.isArray(ev.preview) ? ev.preview.slice(0, BARS).map(Number) : [];
    this.packets.push({ p, vals, t0: start, dur: PACKET_MS, color: this.typeColor(p.type) });
    this.kick();
  }

  setHover(p: MapPoint | null) {
    if (this.hover === p) return;
    this.hover = p;
    this.kick();
  }

  /** Nearest dot within 10 css px of (cx, cy), or null. */
  hitTest(cx: number, cy: number): MapPoint | null {
    if (!this.canvas) return null;
    const L = this.layout();
    let best: MapPoint | null = null;
    let bestD = 100;
    for (const p of this.points) {
      const [px, py] = this.toMap(p, L.map);
      const d = (px - cx) ** 2 + (py - cy) ** 2;
      if (d < bestD) { bestD = d; best = p; }
    }
    return best;
  }

  resize() {
    const c = this.canvas;
    if (!c) return;
    const rect = c.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
    this.kick(true);
  }

  kick(refreshColors = false) {
    if (refreshColors) this.colorsAt = -Infinity;
    if (this.raf || this.dead) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.frame(); });
  }

  // ---- internals ----

  private place(docId: string, type: string, title: string, agent: string, xy: [number, number] | null, animate: boolean) {
    if (!xy || this.points.length >= MAX_POINTS) return;
    const existing = this.byId.get(docId);
    if (existing) return;
    const p: MapPoint = { x: xy[0], y: xy[1], docId, type, title, agent };
    const now = performance.now();
    if (animate) {
      this.pulses.push({ p, t0: now });
      for (const n of this.nearest(p, 2)) this.links.push({ a: p, b: n, t0: now });
      this.born.set(docId, now);
    }
    this.byId.set(docId, p);
    this.points.push(p);
    this.grow(p.x, p.y);
    this.kick();
  }

  /** Ease the drawn extent toward the real one. True while still moving. */
  private settleView(): boolean {
    const b = this.bounds;
    if (b.empty) return false;
    const v = this.view;
    if (!v || this.reduced) { this.view = { minX: b.minX, maxX: b.maxX, minY: b.minY, maxY: b.maxY }; return false; }
    let moving = false;
    for (const k of ["minX", "maxX", "minY", "maxY"] as const) {
      const d = b[k] - v[k];
      if (Math.abs(d) > 1e-4) { v[k] += d * 0.12; moving = true; } else v[k] = b[k];
    }
    return moving;
  }

  /** Fit to the 1st..99th percentile so a few outliers do not squeeze the rest. */
  private fitRobust() {
    const n = this.points.length;
    if (n < 20) return;
    const xs = this.points.map((p) => p.x).sort((a, b) => a - b);
    const ys = this.points.map((p) => p.y).sort((a, b) => a - b);
    const lo = Math.floor(n * 0.01), hi = Math.ceil(n * 0.99) - 1;
    this.bounds = { minX: xs[lo], maxX: xs[hi], minY: ys[lo], maxY: ys[hi], empty: false };
  }

  private grow(x: number, y: number) {
    // Past a few hundred points the extent is settled; new outliers sit at the edge.
    if (this.points.length > 300 && !this.bounds.empty) return;
    const b = this.bounds;
    if (b.empty) { this.bounds = { minX: x, maxX: x, minY: y, maxY: y, empty: false }; return; }
    b.minX = Math.min(b.minX, x); b.maxX = Math.max(b.maxX, x);
    b.minY = Math.min(b.minY, y); b.maxY = Math.max(b.maxY, y);
  }

  private nearest(p: MapPoint, k: number): MapPoint[] {
    const best: { d: number; q: MapPoint }[] = [];
    for (const q of this.points) {
      const d = (q.x - p.x) ** 2 + (q.y - p.y) ** 2;
      if (best.length < k) { best.push({ d, q }); best.sort((a, b) => a.d - b.d); }
      else if (d < best[k - 1].d) { best[k - 1] = { d, q }; best.sort((a, b) => a.d - b.d); }
    }
    return best.map((b) => b.q);
  }

  private size() {
    const c = this.canvas!;
    const dpr = c.width / Math.max(1, c.getBoundingClientRect().width);
    return { w: c.width / dpr, h: c.height / dpr, dpr };
  }

  private layout(): Layout {
    const { w, h } = this.size();
    const showPipe = this.live && !this.reduced;
    if (!showPipe) {
      return { pipe: null, map: { x: 0, y: 0, w, h }, core: { x: -100, y: -100, r: 0 }, cardW: 0 };
    }
    if (w < 620) {
      // Narrow: pipeline above, map below.
      const ph = Math.min(150, h * 0.42);
      const pipe = { x: 0, y: 0, w, h: ph };
      const cardW = Math.min(190, w * 0.48);
      return { pipe, map: { x: 0, y: ph + 6, w, h: h - ph - 6 }, core: { x: w * 0.78, y: ph / 2, r: 24 }, cardW };
    }
    const pw = Math.min(460, w * 0.44);
    const pipe = { x: 0, y: 0, w: pw, h };
    const cardW = Math.min(210, pw * 0.5);
    return { pipe, map: { x: pw + 10, y: 0, w: w - pw - 10, h }, core: { x: pw * 0.8, y: h / 2, r: 30 }, cardW };
  }

  private slotY(L: Layout, slot: number) {
    const p = L.pipe!;
    return { y: p.y + ((slot * 2 + 1) / (SLOTS * 2)) * p.h };
  }

  private typeColor(type: string) {
    return this.color(DOC_TYPES[type as keyof typeof DOC_TYPES]?.color ?? "--tt-fg-muted");
  }

  private color(token: string): string {
    return this.colors[token] ?? "#888";
  }

  private refreshColors(el: Element, now: number) {
    if (now - this.colorsAt < 1000) return;
    this.colorsAt = now;
    const tokens = new Set<string>([
      "--tt-brand", "--tt-warn-fg", "--tt-fg-dim", "--tt-fg-faint", "--tt-fg-muted", "--tt-border",
      "--tt-border-strong", "--tt-fg", "--tt-panel", "--tt-sunken",
    ]);
    for (const m of Object.values(DOC_TYPES)) tokens.add(m.color);
    for (const t of tokens) this.colors[t] = cssVar(el, t);
  }

  private toMap(p: { x: number; y: number }, r: Rect): [number, number] {
    const pad = 22;
    const b = this.view ?? this.bounds;
    // A packet can head for a point outside the current extent; it lands at the edge and the map grows.
    const spanX = Math.max(0.05, b.maxX - b.minX), spanY = Math.max(0.05, b.maxY - b.minY);
    const empty = this.bounds.empty;
    const nx = empty ? (p.x + 1) / 2 : (p.x - b.minX) / spanX;
    const ny = empty ? (p.y + 1) / 2 : (p.y - b.minY) / spanY;
    const top = r.y + pad + 10; // room for the stage label
    return [r.x + pad + clamp01(nx) * (r.w - 2 * pad), top + (1 - clamp01(ny)) * (r.h - pad - (top - r.y))];
  }

  private frame() {
    if (this.dead || !this.canvas) return;
    const now = performance.now();
    this.refreshColors(this.canvas, now);

    this.cards = this.cards.filter((c) => now - c.t0 < CARD_LIFE);
    this.chips = this.chips.filter((c) => now - c.t0 < c.dur);
    this.pulses = this.pulses.filter((p) => now - p.t0 < PULSE_MS);
    this.links = this.links.filter((l) => now - l.t0 < LINK_MS);
    const landed: Packet[] = [];
    this.packets = this.packets.filter((k) => {
      if (now - k.t0 < k.dur) return true;
      landed.push(k);
      return false;
    });
    for (const k of landed) this.place(k.p.docId, k.p.type, k.p.title, k.p.agent, [k.p.x, k.p.y], true);
    // The model flashes as each chunk group arrives.
    for (const k of this.packets) if (!k.flashed && now >= k.t0) { k.flashed = true; this.flashAt = now; }

    const c = this.canvas;
    const ctx = c.getContext("2d");
    if (!ctx) return;
    const { w, h, dpr } = this.size();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const L = this.layout();
    const settling = this.settleView();

    this.drawMap(ctx, L, now);
    if (L.pipe) this.drawPipe(ctx, L, now);

    const busy = this.cards.length || this.chips.length || this.packets.length || this.pulses.length
      || this.links.length || [...this.born.values()].some((t) => now - t < FRESH_MS);
    if (busy || settling || (this.live && !this.reduced)) this.kick();
  }

  private drawMap(ctx: CanvasRenderingContext2D, L: Layout, now: number) {
    const r = L.map;
    // Dot grid: a quiet sense of space without competing with the points.
    ctx.fillStyle = this.color("--tt-border");
    ctx.globalAlpha = 0.6;
    for (let gx = r.x + 18; gx < r.x + r.w - 8; gx += 22) {
      for (let gy = r.y + 18; gy < r.y + r.h - 8; gy += 22) ctx.fillRect(gx, gy, 1, 1);
    }
    ctx.globalAlpha = 1;

    for (const l of this.links) {
      const t = (now - l.t0) / LINK_MS;
      const [ax, ay] = this.toMap(l.a, r);
      const [bx, by] = this.toMap(l.b, r);
      const grow = easeOut(clamp01(t * 3));
      ctx.strokeStyle = this.typeColor(l.a.type);
      ctx.globalAlpha = 0.55 * (1 - clamp01((t - 0.5) * 2));
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax + (bx - ax) * grow, ay + (by - ay) * grow);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    for (const p of this.points) {
      const [px, py] = this.toMap(p, r);
      const color = this.typeColor(p.type);
      const born = this.born.get(p.docId);
      const age = born === undefined ? Infinity : now - born;
      if (age < FRESH_MS) {
        const f = 1 - age / FRESH_MS;
        const g = ctx.createRadialGradient(px, py, 0, px, py, 10);
        g.addColorStop(0, color);
        g.addColorStop(1, "transparent");
        ctx.globalAlpha = 0.35 * f;
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(px, py, 10, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalAlpha = age < FRESH_MS ? 1 : 0.8;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(px, py, age < FRESH_MS ? 3.4 : 2.6, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    for (const pu of this.pulses) {
      const t = (now - pu.t0) / PULSE_MS;
      const [px, py] = this.toMap(pu.p, r);
      ctx.strokeStyle = this.typeColor(pu.p.type);
      ctx.globalAlpha = Math.max(0, 1 - t);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(px, py, 3 + 16 * easeOut(clamp01(t)), 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    if (this.hover) {
      const [px, py] = this.toMap(this.hover, r);
      ctx.strokeStyle = this.color("--tt-fg");
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.arc(px, py, 6.5, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  private drawPipe(ctx: CanvasRenderingContext2D, L: Layout, now: number) {
    const pipe = L.pipe!;
    const { x: cx, y: cy, r } = L.core;

    // Stage labels, so the three steps read without a legend.
    ctx.font = `600 9.5px ${this.font}`;
    ctx.fillStyle = this.color("--tt-fg-dim");
    ctx.textBaseline = "top";
    ctx.textAlign = "left";
    ctx.fillText("READ", pipe.x + 10, pipe.y + 8);
    ctx.textAlign = "center";
    ctx.fillText("EMBED", cx, pipe.y + 8);
    ctx.textAlign = "left";
    ctx.fillText("PLACE BY MEANING", L.map.x + 10, L.map.y + 8);

    // Packets: vector bars that collapse into a dot on their way to the map.
    for (const k of this.packets) {
      const t = (now - k.t0) / k.dur;
      if (t <= 0) continue;
      const e = easeInOut(clamp01(t));
      const [tx, ty] = this.toMap(k.p, L.map);
      const mx = (cx + tx) / 2, my = Math.min(cy, ty) - 40;
      // trail
      ctx.strokeStyle = k.color;
      ctx.lineWidth = 1.2;
      ctx.globalAlpha = 0.35;
      ctx.beginPath();
      const t0 = Math.max(0, e - 0.25);
      for (let i = 0; i <= 8; i++) {
        const s = t0 + ((e - t0) * i) / 8;
        const px = bezier(cx, mx, tx, s), py = bezier(cy, my, ty, s);
        if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
      }
      ctx.stroke();
      const px = bezier(cx, mx, tx, e), py = bezier(cy, my, ty, e);
      const scale = 1 - e;
      if (k.vals.length && scale > 0.15) {
        let m = 0;
        for (const v of k.vals) m = Math.max(m, Math.abs(v));
        m = m || 1;
        const bw = 2.2 * scale + 0.6, gap = 1 * scale;
        const total = k.vals.length * (bw + gap);
        for (let i = 0; i < k.vals.length; i++) {
          const v = k.vals[i] / m;
          const bh = Math.max(1, Math.abs(v) * 16 * scale);
          ctx.globalAlpha = 0.45 + 0.55 * Math.abs(v);
          ctx.fillStyle = v >= 0 ? this.color("--tt-brand") : this.color("--tt-warn-fg");
          const bx = px - total / 2 + i * (bw + gap);
          ctx.fillRect(bx, v >= 0 ? py - bh : py, bw, bh);
        }
      }
      ctx.globalAlpha = 1;
      ctx.fillStyle = k.color;
      ctx.beginPath();
      ctx.arc(px, py, 2 + 1.5 * e, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // Chunks flowing from the card into the model.
    for (const ch of this.chips) {
      const t = (now - ch.t0) / ch.dur;
      if (t <= 0) continue;
      const e = easeInOut(clamp01(t));
      const x = bezier(ch.sx, ch.cx, cx, e), y = bezier(ch.sy, ch.cy, cy, e);
      ctx.globalAlpha = t > 0.85 ? (1 - t) / 0.15 : 1;
      ctx.fillStyle = ch.color;
      const cw = 9 - 5 * e, chh = 5 - 2 * e;
      ctx.beginPath();
      ctx.roundRect(x - cw / 2, y - chh / 2, cw, chh, 1.5);
      ctx.fill();
    }
    ctx.globalAlpha = 1;

    // The model: a slow ring that brightens as chunks arrive.
    const flash = clamp01(1 - (now - this.flashAt) / 380);
    const brand = this.color("--tt-brand");
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * 1.9);
    glow.addColorStop(0, brand);
    glow.addColorStop(1, "transparent");
    ctx.globalAlpha = 0.1 + 0.22 * flash;
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 1.9, 0, Math.PI * 2);
    ctx.fill();
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.color("--tt-panel");
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
    const spin = now / 1400;
    ctx.strokeStyle = brand;
    ctx.lineWidth = 2;
    for (let i = 0; i < 3; i++) {
      const a = spin + (i * Math.PI * 2) / 3;
      ctx.globalAlpha = 0.85;
      ctx.beginPath();
      ctx.arc(cx, cy, r, a, a + 1.25);
      ctx.stroke();
    }
    ctx.strokeStyle = this.color("--tt-border-strong");
    ctx.lineWidth = 1;
    ctx.globalAlpha = 0.8;
    ctx.beginPath();
    ctx.arc(cx, cy, r - 6, -spin * 0.7, -spin * 0.7 + Math.PI * 1.4);
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = flash > 0 ? brand : this.color("--tt-fg-muted");
    ctx.font = `600 10px ${this.font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("model", cx, cy);
    if (this.model) {
      ctx.font = `10px ${this.font}`;
      ctx.fillStyle = this.color("--tt-fg-dim");
      ctx.textBaseline = "top";
      ctx.fillText(this.ellipsize(ctx, this.model, Math.max(80, r * 4)), cx, cy + r + 8);
    }

    // Document cards, drawn last so they sit above the chunks leaving them.
    for (const card of this.cards) this.drawCard(ctx, L, card, now);
  }

  private drawCard(ctx: CanvasRenderingContext2D, L: Layout, card: Card, now: number) {
    const age = now - card.t0;
    const inT = easeOut(clamp01(age / CARD_IN));
    const outT = clamp01((age - CARD_BREAK) / (CARD_LIFE - CARD_BREAK));
    const { y: cy } = this.slotY(L, card.slot);
    const w = L.cardW, h = 34;
    const x = L.pipe!.x + 8 - 24 * (1 - inT) + 10 * outT;
    const y = cy - h / 2;
    ctx.globalAlpha = inT * (1 - easeInOut(outT));
    ctx.fillStyle = this.color("--tt-panel");
    ctx.strokeStyle = this.color("--tt-border-strong");
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(x, y, w, h, 6);
    ctx.fill();
    ctx.stroke();
    // Type swatch and the part of the card that is being consumed.
    const color = this.typeColor(card.type);
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.roundRect(x + 7, y + 9, 16, 16, 4);
    ctx.fill();
    ctx.fillStyle = this.color("--tt-panel");
    ctx.font = `700 9px ${this.font}`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(docTypeMeta(card.type).label.charAt(0), x + 15, y + 17.5);
    ctx.textAlign = "left";
    ctx.textBaseline = "alphabetic";
    ctx.fillStyle = this.color("--tt-fg");
    ctx.font = `500 11px ${this.font}`;
    ctx.fillText(this.ellipsize(ctx, card.title || "(untitled)", w - 38), x + 30, y + 15);
    ctx.fillStyle = card.agentColor;
    ctx.font = `600 9px ${this.font}`;
    const meta = `${card.agentLabel.toUpperCase()} · ${docTypeMeta(card.type).label.toLowerCase()}`;
    ctx.fillText(this.ellipsize(ctx, meta, w - 38), x + 30, y + 27);
    if (outT > 0) {
      ctx.fillStyle = color;
      ctx.globalAlpha *= 0.5;
      ctx.fillRect(x + w - 3, y + 6, 2, h - 12);
    }
    ctx.globalAlpha = 1;
  }

  private ellipsize(ctx: CanvasRenderingContext2D, text: string, max: number): string {
    if (ctx.measureText(text).width <= max) return text;
    let lo = 0, hi = text.length;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (ctx.measureText(text.slice(0, mid) + "…").width <= max) lo = mid; else hi = mid - 1;
    }
    return text.slice(0, lo) + "…";
  }
}
