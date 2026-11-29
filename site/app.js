// Seatlock showcase: live region status + replay of a recorded region-kill drill.
// Data: data/drill3.json, written by chaos/report.ts from the drill's own records.
'use strict';

// ---- live status: both regions' public /health (CORS allows this origin only) -------------
const REGIONS = { mum: 'https://api-mum.seatlock.link', hyd: 'https://api-hyd.seatlock.link' };

async function checkRegion(key) {
  const el = document.querySelector(`.region[data-region="${key}"]`);
  if (!el) return;
  const dot = el.querySelector('.dot');
  const text = el.querySelector('em');
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const res = await fetch(`${REGIONS[key]}/health`, { signal: ctl.signal, cache: 'no-store' });
    clearTimeout(timer);
    const body = await res.json().catch(() => ({}));
    const build = typeof body.version === 'string' ? body.version.slice(0, 7) : '?';
    if (res.ok) {
      dot.className = 'dot up';
      text.textContent = `serving · build ${build}`;
    } else {
      dot.className = 'dot down';
      text.textContent =
        body?.fence?.status === 'TAKEN_OVER'
          ? 'fenced: peer holds its seats'
          : `HTTP ${res.status}`;
    }
  } catch {
    dot.className = 'dot down';
    text.textContent = 'unreachable';
  }
}
function checkAll() {
  for (const k of Object.keys(REGIONS)) checkRegion(k);
}
checkAll();
setInterval(checkAll, 20000);

// ---- replay -------------------------------------------------------------------------------
const NS = 'http://www.w3.org/2000/svg';
const W = 900;
const H = 300;
const L = 46;
const R = 12;
const T = 14;
const B = 34;

function el(name, attrs, parent) {
  const n = document.createElementNS(NS, name);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (parent) parent.appendChild(n);
  return n;
}

/** Centered moving average, so the lines read as rates instead of per-second noise. */
function smooth(a, w = 5) {
  return a.map((_, i) => {
    let s = 0;
    let n = 0;
    for (let j = i - Math.floor(w / 2); j <= i + Math.floor(w / 2); j++) {
      if (j >= 0 && j < a.length) {
        s += a[j];
        n++;
      }
    }
    return s / n;
  });
}

async function replay() {
  const svg = document.getElementById('chart');
  if (!svg) return;
  const data = await (await fetch('data/drill3.json')).json();
  const n = data.seconds;
  const ev = data.events;
  const kill = ev.kill;
  const keys = [
    ['hydByHyd', 'var(--hyd)', 'cHyd'],
    ['mumByMum', 'var(--mum)', 'cMum'],
    ['mumByHyd', 'var(--take)', 'cTake'],
  ];
  const sm = Object.fromEntries(keys.map(([k]) => [k, smooth(data.series[k])]));
  const cum = Object.fromEntries(
    keys.map(([k]) => {
      let s = 0;
      return [k, data.series[k].map((v) => (s += v))];
    }),
  );
  const ymax = Math.ceil(Math.max(...keys.flatMap(([k]) => sm[k])) * 1.15);
  const x = (t) => L + (t / n) * (W - L - R);
  const y = (v) => H - B - (v / ymax) * (H - T - B);

  // static layers: Mumbai-down window, axes, ticks
  el(
    'rect',
    { class: 'down', x: x(kill), y: T, width: x(ev.restore) - x(kill), height: H - T - B },
    svg,
  );
  el('line', { class: 'axis', x1: L, x2: W - R, y1: H - B, y2: H - B }, svg);
  for (let v = 0; v <= ymax; v += Math.max(1, Math.round(ymax / 4))) {
    el('line', { class: 'axis', x1: L, x2: W - R, y1: y(v), y2: y(v), opacity: 0.5 }, svg);
    el('text', { x: L - 8, y: y(v) + 4, 'text-anchor': 'end' }, svg).textContent = v;
  }
  for (let t = 0; t <= n; t += 30) {
    el('text', { x: x(t), y: H - 12, 'text-anchor': 'middle' }, svg).textContent = `${t}s`;
  }
  el('text', { x: L, y: T - 2 }, svg).textContent = 'seats held per second';
  el('text', { x: x(kill) + 4, y: T + 14 }, svg).textContent = 'Mumbai down';

  const lines = keys.map(([, color]) =>
    el('polyline', { fill: 'none', stroke: color, 'stroke-width': 2.4, points: '' }, svg),
  );
  const head = el('line', { class: 'head', x1: L, x2: L, y1: T, y2: H - B }, svg);

  // event list
  const rel = (t) => `+${(t - kill).toFixed(0)} s`;
  const list = [
    [ev.kill, 'Mumbai killed: every Mumbai function cut off mid-sale'],
    [
      ev.mumbaiFenceLapsed,
      `Mumbai’s fence lapses: it can’t write a seat any more (${rel(ev.mumbaiFenceLapsed)})`,
    ],
    [
      ev.hyderabadTookSlot,
      `Hyderabad takes Mumbai’s slot at the witness (${rel(ev.hyderabadTookSlot)})`,
    ],
    [
      ev.firstMumbaiSeatSoldByHyderabad,
      `Hyderabad sells its first Mumbai seat (${rel(ev.firstMumbaiSeatSoldByHyderabad)})`,
    ],
    [ev.restore, `Mumbai restored: it comes back fenced and sells nothing (${rel(ev.restore)})`],
    [
      ev.route53MarkedMumbaiUnhealthy,
      `Route 53 drops Mumbai from api.seatlock.link (${rel(ev.route53MarkedMumbaiUnhealthy)})`,
    ],
    [
      ev.slotBackHome,
      `Hand-back done, once Mumbai’s replica has every sale Hyderabad made (${rel(ev.slotBackHome)})`,
    ],
    [
      ev.firstSaleByMumbaiAfterHandBack,
      `Mumbai sells its own seats again (${rel(ev.firstSaleByMumbaiAfterHandBack)})`,
    ],
  ]
    .filter(([t]) => typeof t === 'number')
    .sort((a, b) => a[0] - b[0]);
  const ol = document.getElementById('events');
  const items = list.map(([t, text]) => {
    const li = document.createElement('li');
    const b = document.createElement('b');
    b.textContent = `${t.toFixed(1)} s`;
    li.append(b, ` ${text}`);
    ol.appendChild(li);
    el('line', { class: 'ev', x1: x(t), x2: x(t), y1: T, y2: H - B, opacity: 0 }, svg);
    return li;
  });
  const evLines = [...svg.querySelectorAll('line.ev')];

  const clock = document.getElementById('clock');
  const scrub = document.getElementById('scrub');
  const play = document.getElementById('play');
  const speed = document.getElementById('speed');
  scrub.max = String(n);
  let t = 0;
  let playing = false;
  let last = 0;

  function draw() {
    const s = Math.min(Math.floor(t), n - 1);
    keys.forEach(([k, , cid], i) => {
      const pts = [];
      for (let j = 0; j <= s; j++) pts.push(`${x(j + 0.5).toFixed(1)},${y(sm[k][j]).toFixed(1)}`);
      lines[i].setAttribute('points', pts.join(' '));
      document.getElementById(cid).textContent = t > 0 ? cum[k][s].toLocaleString('en-IN') : '0';
    });
    head.setAttribute('x1', x(t));
    head.setAttribute('x2', x(t));
    list.forEach(([te], i) => {
      const on = t >= te;
      items[i].classList.toggle('on', on);
      evLines[i].setAttribute('opacity', on ? 1 : 0);
    });
    clock.textContent = t.toFixed(1);
    scrub.value = String(t);
  }
  function frame(now) {
    if (!playing) return;
    const dt = last ? (now - last) / 1000 : 0;
    last = now;
    t = Math.min(n, t + dt * Number(speed.value));
    draw();
    if (t >= n) {
      playing = false;
      play.textContent = 'Replay';
      return;
    }
    requestAnimationFrame(frame);
  }
  play.addEventListener('click', () => {
    if (playing) {
      playing = false;
      play.textContent = 'Play';
      return;
    }
    if (t >= n) t = 0;
    playing = true;
    last = 0;
    play.textContent = 'Pause';
    requestAnimationFrame(frame);
  });
  scrub.addEventListener('input', () => {
    t = Number(scrub.value);
    draw();
  });
  draw();

  // start once the replay scrolls into view (unless the visitor prefers less motion)
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!reduce && 'IntersectionObserver' in window) {
    const io = new IntersectionObserver(
      (es) => {
        if (es.some((e) => e.isIntersecting) && !playing && t === 0) {
          play.click();
          io.disconnect();
        }
      },
      { threshold: 0.5 },
    );
    io.observe(document.getElementById('replayBox'));
  }
}
replay();
