// Seatlock showcase site. Plain JS, no dependencies, no inline styles (CSP: script-src/style-src 'self').
// Every animated label marked "illustrative" is a teaching aid; every number comes from docs/results.md
// or from the recorded drill in data/drill3.json.
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const reduced =
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const C = {
    mum: '#ff8a1f',
    hyd: '#4d94ec',
    take: '#d84fe0',
    bad: '#ff5a70',
    ok: '#3ccf8e',
    muted: '#8a93a6',
  };
  const fmt = (n) => n.toLocaleString('en-US');
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  // Swap one "k-*" / "dotk-*" colour class for another.
  const setKind = (e, prefix, kind) => {
    [...e.classList].filter((c) => c.startsWith(prefix)).forEach((c) => e.classList.remove(c));
    e.classList.add(prefix + kind);
  };

  /* ---------------- Hero seat map (illustrative, 15 s loop) ---------------- */
  const hero = (() => {
    const cv = $('heroCanvas');
    if (!cv) return { draw() {} };
    const soldEl = $('soldCount');
    const phaseLabel = $('phaseLabel');
    const phaseDot = $('phaseDot');
    const phases = [
      ['Both regions selling their own blocks', 'ok'],
      ['Mumbai offline: its unsold seats are fenced', 'bad'],
      ['Hyderabad took the slot and sells Mumbai’s seats', 'take'],
      ['1,000 sold for 1,000 seats. 0 sold twice.', 'ok'],
    ];
    let s = 7;
    const rnd = () => {
      s = (s * 16807) % 2147483647;
      return s / 2147483647;
    };
    const mumIdx = [];
    const hydIdx = [];
    for (let i = 0; i < 1000; i++) (Math.floor(i / 50) % 2 === 0 ? mumIdx : hydIdx).push(i);
    const shuffle = (a) => {
      for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rnd() * (i + 1));
        [a[i], a[j]] = [a[j], a[i]];
      }
      return a;
    };
    const seats = new Array(1000);
    shuffle(hydIdx).forEach((i, r) => {
      seats[i] = { mum: false, take: false, t: 0.3 + (r / 500) * 11 };
    });
    shuffle(mumIdx).forEach((i, r) => {
      const base = 0.3 + (r / 500) * 11;
      seats[i] =
        base > 6
          ? { mum: true, take: true, t: 8.6 + ((base - 6) / 5.3) * 3.4 }
          : { mum: true, take: false, t: base };
    });

    let phase = -1;
    let drawnStatic = false;
    const size = () => {
      const r = cv.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.max(1, Math.round(r.width * dpr));
      cv.height = Math.max(1, Math.round(r.width * 0.4 * dpr));
      drawnStatic = false;
    };
    size();
    window.addEventListener('resize', size);

    const setPhase = (p) => {
      if (p === phase) return;
      phase = p;
      phaseLabel.textContent = phases[p][0];
      setKind(phaseDot, 'dotk-', phases[p][1]);
    };

    return {
      draw(now) {
        if (reduced && drawnStatic) return;
        const t = reduced ? 13 : (now / 1000) % 15;
        drawnStatic = true;
        const ctx = cv.getContext('2d');
        const W = cv.width;
        const H = cv.height;
        const cell = W / 50;
        const pad = cell * 0.17;
        const sz = cell * 0.66;
        ctx.clearRect(0, 0, W, H);
        let sold = 0;
        for (let i = 0; i < 1000; i++) {
          const st = seats[i];
          const x = (i % 50) * cell + pad;
          const y = Math.floor(i / 50) * cell + pad;
          if (t >= st.t) {
            sold++;
            const age = t - st.t;
            ctx.fillStyle = st.take ? C.take : st.mum ? C.mum : C.hyd;
            if (age < 0.35) {
              ctx.globalAlpha = 0.35;
              ctx.fillRect(x - pad * 0.8, y - pad * 0.8, sz + pad * 1.6, sz + pad * 1.6);
            }
            ctx.globalAlpha = st.mum && !st.take && t > 6 && t < 12.4 ? 0.5 : 0.92;
            ctx.fillRect(x, y, sz, sz);
          } else {
            ctx.globalAlpha = 1;
            if (st.mum && t >= 6 && t < 8.6) {
              ctx.strokeStyle = 'rgba(255,90,112,0.45)';
              ctx.lineWidth = Math.max(1, cell * 0.06);
              ctx.strokeRect(x + 0.5, y + 0.5, sz - 1, sz - 1);
            } else {
              ctx.fillStyle = 'rgba(255,255,255,0.075)';
              ctx.fillRect(x, y, sz, sz);
            }
          }
        }
        ctx.globalAlpha = 1;
        soldEl.textContent = fmt(sold);
        setPhase(t < 6 ? 0 : t < 8.6 ? 1 : t < 12.2 ? 2 : 3);
      },
    };
  })();

  /* ---------------- 01 Race demo (illustrative buyers) ---------------- */
  (() => {
    const btn = $('raceBtn');
    if (!btn) return;
    const mum = $('raceMum');
    const hyd = $('raceHyd');
    const mid = $('raceMid');
    const mid1 = $('raceMid1');
    const mid2 = $('raceMid2');
    const arrow = $('raceArrow');
    const note = $('raceNote');
    const notes = [
      'Press the button: two buyers (illustrative) try for the last seat, one in each region.',
      'Both regions accept the write locally. Neither knows about the other yet.',
      'The writes cross on the asynchronous replication link.',
      'Last writer wins: buyer A’s sale is silently overwritten. Two tickets, one seat. Across a storm this sold 1,099 tickets for 1,000 seats.',
    ];
    let timers = [];
    const show = (r) => {
      mum.textContent = r >= 1 ? (r === 3 ? 'SOLD → buyer B' : 'SOLD → buyer A') : 'free';
      hyd.textContent = r >= 1 ? 'SOLD → buyer B' : 'free';
      mum.classList.toggle('on', r >= 1 && r < 3);
      mum.classList.toggle('bad', r === 3);
      hyd.classList.toggle('on', r >= 1);
      mid1.textContent = ['', 'both sell', 'replicating', 'last write'][r];
      mid2.textContent = ['', 'same seat', 'async', 'wins'][r];
      arrow.textContent = ['·', '⇣ ⇣', '⇄', '←'][r];
      mid.classList.toggle('bad', r === 3);
      note.textContent = notes[r];
      note.classList.toggle('bad', r === 3);
      btn.textContent = r === 0 ? 'Run the race' : 'Run again';
    };
    btn.addEventListener('click', () => {
      timers.forEach(clearTimeout);
      show(1);
      timers = [setTimeout(() => show(2), 1400), setTimeout(() => show(3), 2900)];
    });
  })();

  /* ---------------- 02 Mechanism stepper ---------------- */
  (() => {
    const tabs = $('stepTabs');
    if (!tabs) return;
    const steps = [
      {
        short: 'Blocks',
        title: 'Every block has one owner',
        body: 'Seats are grouped in blocks of 50. Every block has exactly one owning region per epoch, and only the owner may write its seats. Any region still accepts any buyer.',
        epoch: 1,
        mum: 'selling',
        hyd: 'selling',
        lease: 100,
        wit: 'leases: MUM ✓ HYD ✓',
        own: 'normal',
      },
      {
        short: 'Forwarding',
        title: 'Wrong region? One hop.',
        body: 'A buyer who lands in Hyderabad and wants a seat in a Mumbai block gets the hold forwarded to Mumbai, the owner. One hop, never two writers.',
        epoch: 1,
        mum: 'selling',
        hyd: 'selling',
        lease: 100,
        wit: 'leases: MUM ✓ HYD ✓',
        own: 'normal',
        hl: 3,
        flow: 'buyer (illustrative) → Hyderabad → hold on B04 → forwarded to Mumbai (owner) → held',
      },
      {
        short: 'Leases',
        title: 'Leases at a witness',
        body: 'Each region holds a lease at a small witness table in Singapore, renewed every 4 s. Takeover is a compare-and-set there, so a network split can never produce two owners.',
        epoch: 1,
        mum: 'selling · renews every 4 s',
        hyd: 'selling · renews every 4 s',
        lease: 100,
        wit: 'leases: MUM ✓ HYD ✓',
        own: 'normal',
        witOn: true,
      },
      {
        short: 'Replicate first',
        title: 'Replicate before confirm',
        body: 'A buyer is told “confirmed” only once the other region’s replica already shows the seat SOLD. Anything promised is visible to a survivor.',
        epoch: 1,
        mum: 'selling',
        hyd: 'selling',
        lease: 100,
        wit: 'leases: MUM ✓ HYD ✓',
        own: 'normal',
        hl: 6,
        flow: 'Mumbai writes B07 seat SOLD → Hyderabad replica shows SOLD → buyer told “confirmed”',
      },
      {
        short: 'Self-fence',
        title: 'A sick region fences itself',
        body: 'Before every seat write a region checks its own lease on its own clock and needs ≥ 1.5 s left. It renews only while its own public API answers, so a half-alive region stops writing before the peer may take over.',
        epoch: 1,
        mum: 'API not answering · fenced',
        mumBad: true,
        hyd: 'selling',
        lease: 6,
        wit: 'MUM lease lapsing',
        own: 'fenced',
      },
      {
        short: 'Takeover',
        title: 'Survivor takes the slot',
        body: 'Hyderabad wins a compare-and-set at the witness and bumps the epoch. It now owns Mumbai’s blocks and carries every SOLD seat forward to the new epoch.',
        epoch: 2,
        mum: 'dead · fenced',
        mumBad: true,
        hyd: 'selling all 20 blocks',
        lease: 0,
        wit: 'CAS → HYD holds slot',
        own: 'take',
        witOn: true,
      },
      {
        short: 'Hand-back',
        title: 'Two-phase hand-back',
        body: 'When Mumbai recovers it comes back fenced. It gets its blocks back only after its replica has every sale the survivor made, then the slot goes home.',
        epoch: 3,
        mum: 'caught up · selling again',
        hyd: 'selling',
        lease: 100,
        wit: 'slot back home',
        own: 'normal',
        flow: 'Mumbai replica has every SOLD seat → blocks returned → slot home → Mumbai sells',
      },
    ];
    const tabBtns = steps.map((st, i) => {
      const b = el('button', 'tab');
      b.type = 'button';
      b.setAttribute('role', 'tab');
      b.append(
        el('span', 'tab-n', String(i + 1).padStart(2, '0')),
        document.createTextNode(st.short),
      );
      b.addEventListener('click', () => go(i));
      tabs.append(b);
      return b;
    });
    const blocksEl = $('blocks');
    const blocks = Array.from({ length: 20 }, (_, i) => {
      const b = el('div', 'blk');
      const tag = el('span', 'tag');
      b.append(el('span', '', 'B' + String(i + 1).padStart(2, '0')), tag);
      blocksEl.append(b);
      return { b, tag };
    });
    const regMum = $('regMum');
    const regHyd = $('regHyd');
    const regWit = $('regWit');
    const mumStatus = $('mumStatus');
    const hydStatus = $('hydStatus');
    const mumLease = $('mumLease');
    const flow = $('flow');
    let cur = 0;
    let timer = null;

    function go(i) {
      cur = (i + 7) % 7;
      const st = steps[cur];
      tabBtns.forEach((b, j) => b.setAttribute('aria-selected', String(j === cur)));
      $('stepTitle').textContent = st.title;
      $('stepBody').textContent = st.body;
      $('witEpoch').textContent = String(st.epoch);
      $('witNote').textContent = st.wit;
      mumStatus.textContent = st.mum;
      hydStatus.textContent = st.hyd;
      mumStatus.classList.toggle('bad', !!st.mumBad);
      hydStatus.classList.toggle('take', st.own === 'take');
      regMum.classList.toggle('bad', !!st.mumBad);
      regHyd.classList.toggle('take', st.own === 'take');
      regWit.classList.toggle('on', !!st.witOn);
      mumLease.style.width = st.lease + '%';
      mumLease.classList.toggle('low', st.lease < 50);
      flow.hidden = !st.flow;
      flow.textContent = st.flow || '';
      blocks.forEach(({ b, tag }, k) => {
        const mine = k < 10;
        let kind = mine ? 'mum' : 'hyd';
        if (mine && st.own === 'fenced') kind = 'fenced';
        if (mine && st.own === 'take') kind = 'take';
        b.className = 'blk blk-' + kind + (st.hl === k ? ' hl' : '');
        tag.textContent =
          kind === 'fenced' ? 'FENCED' : (kind === 'mum' ? 'MUM e' : 'HYD e') + st.epoch;
      });
    }
    $('prevStep').addEventListener('click', () => go(cur - 1));
    $('nextStep').addEventListener('click', () => go(cur + 1));
    const auto = $('autoStep');
    auto.addEventListener('click', () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
        auto.textContent = 'Auto-play';
      } else {
        timer = setInterval(() => go(cur + 1), 3600);
        auto.textContent = 'Pause';
      }
    });
    go(0);
  })();

  /* ---------------- 03 Architecture explorer ---------------- */
  (() => {
    const detailTitle = $('archTitle');
    if (!detailTitle) return;
    const defs = {
      buyers: [
        'Buyers',
        'illustrative',
        'Edge',
        'Illustrative. Seatlock is a backend: there is no real buyer app. The design load is ~6,000 people arriving in the same 30 seconds for 1,000 seats.',
      ],
      cf: [
        'CloudFront',
        'Functions + KVS',
        'Edge',
        'A CloudFront Function rejects booking calls without a valid admission token, so the crowd never reaches Lambda.',
      ],
      queue: [
        'Waiting room',
        '16 shards',
        'Edge',
        'Buyers join a 16-shard queue and get an HMAC-signed, expiring admission token. The token is checked again in Lambda. Fair admission: Spearman(join time, queue position) = 0.982 in a 6,587-buyer storm.',
      ],
      r53: [
        'Route 53',
        'latency + health',
        'Edge',
        'Latency routing sends each buyer to a selling region; health checks take a dead region out. In drill 3, all Route 53 checkers marked Mumbai unhealthy 124 s after the kill.',
      ],
      api: [
        'API Gateway',
        '',
        'Region',
        'HTTP API: the region’s public front door. The lease loop probes this region’s own /health and stops renewing after 2 failures, so a region that can’t serve can’t keep its lease.',
      ],
      lambda: [
        'Lambda (ARM64)',
        '',
        'Region',
        'Holds, forwards and confirms. Before every seat write it checks its own lease on its own clock and needs ≥ 1.5 s left. One least-privilege role per function.',
      ],
      sqs: [
        'SQS',
        '',
        'Region',
        'Carries signed, time-boxed payment webhooks. Confirms wait ≤ 2 s in Lambda, then retry via SQS backoff.',
      ],
      sfn: [
        'Step Functions',
        '',
        'Region',
        'Runs refunds. Buyers who paid while their seat’s region was going down get their money back automatically.',
      ],
      ddb: [
        'DynamoDB replica',
        'global table',
        'Region',
        'One replica of the global table. Replication is asynchronous and conflicts settle by last writer wins, which is why every seat has exactly one writer.',
      ],
      witness: [
        'Witness table',
        'never sells',
        'Singapore · ap-southeast-1',
        'Holds each region’s lease, renewed every 4 s. Takeover is a compare-and-set here, so a network split can never produce two owners.',
      ],
      psp: [
        'Mock payment gateway',
        '',
        'Payments',
        'A stand-in for a real PSP. Sends signed, time-boxed webhooks through SQS; the order state machine makes duplicates no-ops. Chaos run: max 1 capture per order.',
      ],
      recon: [
        'Nightly reconciler',
        '',
        'Payments',
        'Proves every captured payment became a ticket or a refund. 0 orphans (902 captured = 902 tickets).',
      ],
    };
    const tag = $('archTag');
    const body = $('archBody');
    const nodes = [];
    const select = (id) => {
      const [k, r] = id.split(':');
      const d = defs[k];
      nodes.forEach((n) => n.setAttribute('aria-pressed', String(n.dataset.id === id)));
      detailTitle.textContent = d[0];
      body.textContent = d[3];
      tag.textContent =
        r === 'mum' ? 'Mumbai · ap-south-1' : r === 'hyd' ? 'Hyderabad · ap-south-2' : d[2];
      tag.className =
        'arch-tag' +
        (r === 'mum' ? ' t-mum' : r === 'hyd' ? ' t-hyd' : k === 'witness' ? ' t-wit' : '');
    };
    const add = (parent, key, region, withSub) => {
      const id = region ? key + ':' + region : key;
      const b = el(
        'button',
        'node' + (region ? ' n-' + region : key === 'witness' ? ' n-wit' : ''),
      );
      b.type = 'button';
      b.dataset.id = id;
      if (withSub) {
        b.append(el('div', 'node-l', defs[key][0]), el('div', 'node-s', defs[key][1] || ' '));
      } else {
        b.textContent = defs[key][0];
      }
      b.addEventListener('click', () => select(id));
      parent.append(b);
      nodes.push(b);
    };
    ['buyers', 'cf', 'queue', 'r53'].forEach((k) => add($('archEdge'), k, '', true));
    const regionKeys = ['api', 'lambda', 'sqs', 'sfn', 'ddb'];
    regionKeys.forEach((k) => add($('archMum'), k, 'mum'));
    regionKeys.forEach((k) => add($('archHyd'), k, 'hyd'));
    add($('archWit'), 'witness', '');
    ['psp', 'recon'].forEach((k) => add($('archPay'), k, ''));
    select('witness');
  })();

  /* ---------------- 04 Failover replay (recorded drill 3) ---------------- */
  const replay = (() => {
    const chart = $('rpChart');
    if (!chart) return { tick() {} };
    const END = 247;
    const W = 900;
    const H = 240;
    const MAX = 16;
    const SVG = 'http://www.w3.org/2000/svg';
    const play = $('rpPlay');
    const scrub = $('rpScrub');
    const clock = $('rpClock');
    const since = $('rpSince');
    const now = $('rpNow');
    const nowDot = $('rpNowDot');
    const marksEl = $('rpMarks');
    const evList = $('rpEvents');
    const speedBtns = [...document.querySelectorAll('#rpSpeeds button')];
    let d = null;
    let cum = null;
    let events = [];
    let t = 0;
    let speed = 8;
    let playing = false;
    let bright = null;
    let head = null;
    let evLines = [];
    let items = [];

    const svgLayer = (paths, isBright) => {
      const s = document.createElementNS(SVG, 'svg');
      s.setAttribute('viewBox', `0 0 ${W} ${H}`);
      s.setAttribute('preserveAspectRatio', 'none');
      s.setAttribute('aria-hidden', 'true');
      if (!isBright) s.classList.add('dim');
      [
        ['hyd', C.hyd],
        ['mum', C.mum],
        ['take', C.take],
      ].forEach(([k, c]) => {
        const area = document.createElementNS(SVG, 'path');
        area.setAttribute('d', paths[k][1]);
        area.setAttribute('fill', c);
        area.setAttribute('fill-opacity', isBright ? '0.14' : '0.08');
        const line = document.createElementNS(SVG, 'path');
        line.setAttribute('d', paths[k][0]);
        line.setAttribute('fill', 'none');
        line.setAttribute('stroke', c);
        line.setAttribute('stroke-width', '1.6');
        line.setAttribute('vector-effect', 'non-scaling-stroke');
        line.setAttribute('stroke-linejoin', 'round');
        s.append(area, line);
      });
      return s;
    };
    const pct = (sec) => (sec / END) * 100 + '%';

    const render = () => {
      if (!d) return;
      const i = Math.min(END - 1, Math.floor(t));
      const kill = d.events.kill;
      clock.textContent = t.toFixed(1);
      since.textContent =
        t < kill ? 'both regions selling' : `+${(t - kill).toFixed(1)} s after kill`;
      since.className = 'mono-sm ' + (t < kill ? 'pre' : 'post');
      const passed = events.filter((e) => t >= e.at);
      const last = passed[passed.length - 1];
      now.textContent = last
        ? `+${last.rel}: ${last.label}`
        : 'Both regions selling their own blocks. Press play.';
      setKind(nowDot, 'dotk-', last ? last.kind : 'ok');
      $('cHyd').textContent = fmt(cum.hyd[i]);
      $('cMum').textContent = fmt(cum.mum[i]);
      $('cTake').textContent = fmt(cum.take[i]);
      bright.style.clipPath = `inset(0 ${Math.max(0, 100 - (t / END) * 100)}% 0 0)`;
      head.style.left = pct(t);
      events.forEach((e, k) => items[k].classList.toggle('past', t >= e.at));
      evLines.forEach(([e, line, mark]) => {
        line.classList.toggle('past', t >= e.at);
        mark.classList.toggle('past', t >= e.at);
      });
      scrub.value = String(t);
      play.textContent = playing ? 'Pause' : t >= END ? 'Replay' : 'Play';
    };

    const prep = (data) => {
      d = data;
      const n = d.seconds;
      const x = (i) => ((i / (n - 1)) * W).toFixed(1);
      const y = (v) => (H - 6 - (Math.min(v, MAX) / MAX) * (H - 30)).toFixed(1);
      const line = (a) => a.map((v, i) => (i ? 'L' : 'M') + x(i) + ' ' + y(v)).join(' ');
      const area = (a) => line(a) + ' L' + W + ' ' + (H - 6) + ' L0 ' + (H - 6) + ' Z';
      const acc = (a) => {
        let s = 0;
        return a.map((v) => (s += v));
      };
      const S = d.series;
      const paths = {
        hyd: [line(S.hydByHyd), area(S.hydByHyd)],
        mum: [line(S.mumByMum), area(S.mumByMum)],
        take: [line(S.mumByHyd), area(S.mumByHyd)],
      };
      cum = { hyd: acc(S.hydByHyd), mum: acc(S.mumByMum), take: acc(S.mumByHyd) };
      const E = d.events;
      events = [
        {
          at: E.kill,
          rel: '0 s',
          label: 'Every Mumbai function is cut off',
          tag: 'kill',
          kind: 'bad',
        },
        {
          at: E.kill + 8,
          rel: '~8 s',
          label: 'Mumbai’s lease loop sees its own API is dead and stops renewing',
          tag: '',
          kind: 'mum',
        },
        {
          at: E.mumbaiFenceLapsed,
          rel: '20 s',
          label: 'Mumbai’s fence lapses: it can’t write',
          tag: 'fence',
          kind: 'mum',
        },
        {
          at: E.hyderabadTookSlot,
          rel: '31 s',
          label: 'Hyderabad takes the slot (witness compare-and-set)',
          tag: 'takeover',
          kind: 'take',
        },
        {
          at: E.firstMumbaiSeatSoldByHyderabad,
          rel: '34 s',
          label: 'Hyderabad sells its first Mumbai seat',
          tag: '',
          kind: 'take',
        },
        {
          at: E.restore,
          rel: '80 s',
          label: 'Mumbai restored, comes back fenced',
          tag: 'restore',
          kind: 'mum',
        },
        {
          at: E.route53MarkedMumbaiUnhealthy,
          rel: '124 s',
          label: 'All Route 53 checkers mark Mumbai unhealthy',
          tag: '',
          kind: 'muted',
        },
        {
          at: E.slotBackHome,
          rel: '134 s',
          label: 'Hand-back done: blocks returned, then slot home',
          tag: 'home',
          kind: 'hyd',
        },
        {
          at: E.firstSaleByMumbaiAfterHandBack,
          rel: '135 s',
          label: 'Mumbai sells again',
          tag: '',
          kind: 'mum',
        },
      ];

      chart.textContent = '';
      const plot = el('div', 'rp-plot');
      const shade = el('div', 'rp-shade');
      shade.style.left = pct(E.kill);
      shade.style.width = pct(E.restore - E.kill);
      bright = svgLayer(paths, true);
      plot.append(shade, svgLayer(paths, false), bright);
      events
        .filter((e) => e.tag)
        .forEach((e) => {
          const ln = el('div', 'rp-ev k-' + e.kind);
          ln.style.left = pct(e.at);
          plot.append(ln);
          const mk = el('div', 'rp-mark k-' + e.kind, e.tag);
          mk.style.left = pct(e.at);
          marksEl.append(mk);
          evLines.push([e, ln, mk]);
        });
      head = el('div', 'rp-head');
      plot.append(head);
      chart.append(plot);

      items = events.map((e) => {
        const li = el('li');
        li.append(el('span', 'ev-rel k-' + e.kind, '+' + e.rel), el('span', 'ev-label', e.label));
        evList.append(li);
        return li;
      });
      render();
    };

    play.addEventListener('click', () => {
      if (!d) return;
      if (playing) {
        playing = false;
      } else {
        if (t >= END) t = 0;
        playing = true;
      }
      render();
    });
    speedBtns.forEach((b) =>
      b.addEventListener('click', () => {
        speed = Number(b.dataset.speed);
        speedBtns.forEach((o) => o.setAttribute('aria-pressed', String(o === b)));
      }),
    );
    scrub.addEventListener('input', () => {
      t = parseFloat(scrub.value) || 0;
      render();
    });

    fetch('data/drill3.json')
      .then((r) => r.json())
      .then(prep)
      .catch(() => {
        now.textContent = 'Couldn’t load the recorded drill. The raw data is in docs/results.md.';
      });

    let lastRender = 0;
    return {
      tick(dt, ts) {
        if (!playing || !d) return;
        t = Math.min(END, t + dt * speed);
        if (t >= END) {
          playing = false;
          render();
        } else if (ts - lastRender > 40) {
          lastRender = ts;
          render();
        }
      },
    };
  })();

  /* ---------------- Main loop ---------------- */
  let last = 0;
  const frame = (ts) => {
    const dt = last ? Math.min(0.1, (ts - last) / 1000) : 0;
    last = ts;
    hero.draw(ts);
    replay.tick(dt, ts);
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);

  /* ---------------- 06 Bug accordion (one open at a time) ---------------- */
  (() => {
    const bugs = [...document.querySelectorAll('#bugList .bug')];
    bugs.forEach((bug) => {
      const head = bug.querySelector('.bug-head');
      head.addEventListener('click', () => {
        const wasOpen = bug.classList.contains('open');
        bugs.forEach((o) => {
          o.classList.remove('open');
          o.querySelector('.bug-head').setAttribute('aria-expanded', 'false');
          o.querySelector('.bug-body').hidden = true;
          o.querySelector('.bug-i').textContent = '+';
        });
        if (!wasOpen) {
          bug.classList.add('open');
          head.setAttribute('aria-expanded', 'true');
          bug.querySelector('.bug-body').hidden = false;
          bug.querySelector('.bug-i').textContent = '−';
        }
      });
    });
  })();

  /* ---------------- 07 Cost unit bars ---------------- */
  document.querySelectorAll('.ub-one[data-w]').forEach((b) => {
    b.style.width = b.dataset.w + '%';
  });

  /* ---------------- Reveal on scroll + B2 bar growth ---------------- */
  (() => {
    const b2 = $('b2bar');
    const problem = $('problem');
    const grow = () => b2 && b2.classList.add('grown');
    if (reduced || !('IntersectionObserver' in window)) {
      grow();
      return;
    }
    const pending = new Set();
    const show = (e) => {
      e.classList.remove('pre');
      pending.delete(e);
    };
    const io = new IntersectionObserver(
      (entries) =>
        entries.forEach((en) => {
          if (!en.isIntersecting) return;
          if (en.target === problem) grow();
          else show(en.target);
          io.unobserve(en.target);
        }),
      { rootMargin: '0px 0px -8% 0px' },
    );
    document.querySelectorAll('[data-reveal]').forEach((e) => {
      if (e.getBoundingClientRect().top < window.innerHeight) return;
      e.classList.add('pre');
      pending.add(e);
      io.observe(e);
    });
    if (problem) io.observe(problem);
    // Safety net: never leave content hidden (e.g. print, odd scroll containers).
    setTimeout(() => {
      pending.forEach(show);
      grow();
    }, 1500);
  })();

  /* ---------------- Promo film: play muted while on screen ---------------- */
  (() => {
    const v = $('promo');
    if (!v || reduced || !('IntersectionObserver' in window)) return;
    let userPaused = false;
    v.addEventListener('pause', () => {
      if (!v.dataset.auto) userPaused = true;
      delete v.dataset.auto;
    });
    v.addEventListener('play', () => {
      userPaused = false;
    });
    new IntersectionObserver(
      (entries) =>
        entries.forEach((en) => {
          if (en.isIntersecting && en.intersectionRatio >= 0.5) {
            if (!userPaused) v.play().catch(() => {});
          } else if (!v.paused) {
            v.dataset.auto = '1';
            v.pause();
          }
        }),
      { threshold: [0, 0.5] },
    ).observe(v);
  })();
})();
