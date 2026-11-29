"""Generates docs/img/architecture.svg and docs/img/failover.svg.

    python docs/img/src/diagrams.py

Hand-laid-out SVG (no draw.io export step), colour-coded by AWS service category.
"""
from pathlib import Path
from xml.sax.saxutils import escape

OUT = Path(__file__).resolve().parent.parent
SITE = OUT.parent.parent / 'site' / 'img'

C = {
    'net': '#8C4FFF',  # networking & content delivery
    'compute': '#ED7100',
    'db': '#C925D1',
    'integ': '#E7157B',  # application integration
    'sec': '#DD344C',
    'ext': '#5A6B86',  # outside AWS / test double
}
INK = '#1d2433'
MUTED = '#5b6477'
LINE = '#7b8496'


class Svg:
    def __init__(self, w, h):
        self.w, self.h, self.parts = w, h, []

    def add(self, s):
        self.parts.append(s)

    def text(self, x, y, s, size=12, weight=400, fill=INK, anchor='start', italic=False):
        style = ' font-style="italic"' if italic else ''
        self.add(
            f'<text x="{x}" y="{y}" font-size="{size}" font-weight="{weight}" fill="{fill}" '
            f'text-anchor="{anchor}"{style}>{escape(s)}</text>'
        )

    def box(self, x, y, w, h, title, sub=(), cat='compute'):
        col = C[cat]
        self.add(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="6" fill="#fff" '
            f'stroke="#cfd4de"/>'
        )
        self.add(f'<rect x="{x}" y="{y}" width="6" height="{h}" rx="3" fill="{col}"/>')
        self.text(x + 16, y + 20, title, 13, 600)
        for i, line in enumerate(sub):
            self.text(x + 16, y + 37 + i * 14, line, 11, 400, MUTED)

    def panel(self, x, y, w, h, title, sub):
        self.add(
            f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="10" fill="#f5f7fb" '
            f'stroke="#b9c1d0" stroke-dasharray="6 4"/>'
        )
        self.text(x + w - 16, y + 22, title, 14, 700, INK, 'end')
        self.text(x + w - 16, y + 38, sub, 11, 400, MUTED, 'end')

    def path(self, pts, label=None, lx=None, ly=None, dashed=False, both=False, color=LINE,
             anchor='middle'):
        d = 'M ' + ' L '.join(f'{px} {py}' for px, py in pts)
        dash = ' stroke-dasharray="5 4"' if dashed else ''
        start = ' marker-start="url(#ah)"' if both else ''
        self.add(
            f'<path d="{d}" fill="none" stroke="{color}" stroke-width="1.6"{dash}{start} '
            f'marker-end="url(#ah)"/>'
        )
        if label:
            for i, line in enumerate(label if isinstance(label, (list, tuple)) else [label]):
                self.text(lx, ly + i * 13, line, 11, 500, MUTED, anchor)

    def write(self, name, title):
        head = (
            f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {self.w} {self.h}" '
            f'font-family="system-ui,-apple-system,Segoe UI,sans-serif" role="img" '
            f'aria-label="{escape(title)}">'
            '<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" '
            f'markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" '
            f'fill="{LINE}"/></marker></defs>'
            f'<rect width="{self.w}" height="{self.h}" fill="#fff"/>'
        )
        svg = head + '\n'.join(self.parts) + '</svg>\n'
        for d in (OUT, SITE):  # docs (README) and the showcase site
            d.mkdir(parents=True, exist_ok=True)
            (d / name).write_text(svg, encoding='utf-8', newline='\n')


def architecture():
    s = Svg(1240, 900)
    s.text(30, 34, 'Seatlock: two regions sell the same seats, one writer per seat', 18, 700)
    s.text(30, 54, 'Every seat block has exactly one owning region per epoch; a witness in a '
           'third region decides who owns a dead region’s blocks.', 12, 400, MUTED)

    # --- front door -----------------------------------------------------------
    s.box(30, 80, 150, 58, 'Buyers', ['browser / app'], 'ext')
    s.box(230, 80, 330, 58, 'CloudFront · tickets.seatlock.link',
          ['edge function rejects unadmitted holds (KVS key)', 'event pages cached 5 s'], 'net')
    s.box(610, 80, 300, 58, 'Route 53 · api.seatlock.link',
          ['latency routing + health checks:', 'a dead region drops out of DNS'], 'net')
    s.box(960, 80, 250, 58, 'Mock payment gateway',
          ['gw.seatlock.link · stands in for a PSP', 'intents, signed webhooks'], 'ext')
    s.path([(180, 109), (230, 109)])
    s.path([(560, 109), (610, 109)])

    # --- regions --------------------------------------------------------------
    py, ph = 190, 520
    for ox, name, sub, label in (
        (30, 'Mumbai · ap-south-1', 'selling region', 'mum'),
        (650, 'Hyderabad · ap-south-2', 'selling region', 'hyd'),
    ):
        s.panel(ox, py, 560, ph, name, sub)
        L, R = ox + 20, ox + 300
        s.box(L, 240, 240, 58, 'API Gateway (HTTP API)', [f'throttled · api-{label}.seatlock.link'], 'net')
        s.box(R, 240, 240, 58, 'SQS · webhook queue + DLQ', ['duplicates are no-ops (order state)'], 'integ')
        s.box(L, 330, 240, 58, 'Lambda · api', ['queue · holds · orders · webhooks'], 'compute')
        s.box(R, 330, 240, 58, 'Lambda · webhook-worker', ['paid → SOLD → confirm only once', 'the peer replica shows SOLD'], 'compute')
        s.box(L, 420, 150, 58, 'Secrets Manager', ['3 keys, replicated'], 'sec')
        s.box(ox + 380, 420, 160, 58, 'Step Functions', ['refund workflow'], 'integ')
        s.box(L, 520, 520, 64, f'DynamoDB global table replica · seatlock',
              ['block ownership + seats per epoch, holds, orders, queue shards',
               'on demand · PITR · deletion protection'], 'db')
        s.box(L, 620, 520, 64, 'EventBridge Scheduler → Lambda: lease loop · sweeper · reconciler',
              ['lease renews at the witness every 4 s while a sale is armed,',
               'only while this region’s own /health answers; takes over a dead peer'], 'compute')
        # in-region flows
        s.path([(L + 120, 298), (L + 120, 330)])
        s.path([(L + 240, 345), (R - 20, 345), (R - 20, 269), (R, 269)])
        s.text(R - 26, 312, 'enqueue', 10, 500, MUTED, 'end')
        s.path([(R + 120, 298), (R + 120, 330)])
        s.path([(L + 195, 388), (L + 195, 520)],
               ['TransactWriteItems:', 'owner + fence checked'], L + 187, 497, anchor='end')
        s.path([(R + 30, 388), (R + 30, 520)])
        s.path([(R + 160, 388), (R + 160, 420)])
        s.path([(L + 260, 620), (L + 260, 584)])

    # front door -> regions
    s.path([(760, 138), (760, 165), (150, 165), (150, 240)])
    s.path([(760, 165), (770, 165), (770, 240)])
    s.text(455, 160, 'nearest healthy region', 11, 500, MUTED, 'middle')
    # gateway webhooks
    s.path([(1085, 138), (1085, 190)], dashed=True)
    s.text(1093, 180, 'webhooks to both', 10, 500, MUTED)

    # cross-region
    s.path([(570, 552), (670, 552)], both=True, color=C['db'])
    s.text(620, 540, 'async', 11, 600, C['db'], 'middle')
    s.text(620, 572, 'replication', 11, 600, C['db'], 'middle')
    s.path([(570, 269), (670, 269)], dashed=True, both=True)
    s.text(620, 257, 'forward', 10, 500, MUTED, 'middle')
    s.text(620, 288, 'to owner', 10, 500, MUTED, 'middle')

    # witness
    s.panel(400, 740, 440, 120, 'Singapore · ap-southeast-1', 'witness region')
    s.box(420, 784, 400, 58, 'DynamoDB table · seatlock-witness',
          ['leases + fences: conditional writes (compare-and-set)', 'so a network split can never make two owners'], 'db')
    s.path([(300, 684), (300, 812), (420, 812)])
    s.path([(920, 684), (920, 812), (820, 812)])
    s.text(308, 730, 'renew / take over', 11, 500, MUTED)
    s.text(912, 730, 'renew / take over', 11, 500, MUTED, 'end')

    # legend + footer
    lx = 30
    for cat, name in (('net', 'Networking'), ('compute', 'Compute'), ('db', 'Database'),
                      ('integ', 'App integration'), ('sec', 'Security'), ('ext', 'Outside AWS / test double')):
        s.add(f'<rect x="{lx}" y="878" width="10" height="10" rx="2" fill="{C[cat]}"/>')
        s.text(lx + 15, 887, name, 11, 400, MUTED)
        lx += 30 + len(name) * 6.2
    s.text(1210, 887, 'Deploy: GitHub Actions → OIDC (no keys) → CDK, cdk-nag gate', 11, 400, MUTED, 'end')
    s.write('architecture.svg', 'Seatlock architecture')


def failover():
    s = Svg(1240, 520)
    s.text(30, 34, 'When Mumbai dies mid-sale (measured, drill 3)', 18, 700)
    s.text(30, 54, 'No seat has two writers at any moment: Mumbai fences itself before '
           'Hyderabad may take its blocks.', 12, 400, MUTED)
    lanes = [('Mumbai', 120, C['compute']), ('Witness (Singapore)', 230, C['db']),
             ('Hyderabad', 340, C['compute']), ('Route 53', 440, C['net'])]
    x0, x1 = 200, 1200
    for name, y, col in lanes:
        s.add(f'<line x1="{x0}" x2="{x1}" y1="{y}" y2="{y}" stroke="#d8dde6" stroke-width="2"/>')
        s.text(30, y + 5, name, 13, 700)

    def X(t):  # 0-40 s linear, then a break to ~120 s
        return x0 + t * 22 if t <= 40 else x0 + 40 * 22 + (t - 40) * 1.4

    # break marker
    for dx in (0, 6):  # axis break between 40 s and ~2 min
        s.add(f'<line x1="{X(47) + dx}" x2="{X(47) + dx + 6}" y1="446" y2="434" stroke="{MUTED}" stroke-width="1.5"/>')
    for t in (0, 10, 20, 30, 40):
        s.add(f'<line x1="{X(t)}" x2="{X(t)}" y1="80" y2="470" stroke="#eef1f5"/>')
        s.text(X(t), 488, f'{t} s', 11, 400, MUTED, 'middle')
    s.text(X(120), 488, '~2 min', 11, 400, MUTED, 'middle')

    # Mumbai selling, then dead
    s.add(f'<rect x="{x0}" y="{110}" width="{X(0) - x0 + 1}" height="20" fill="{C["compute"]}"/>')
    s.add(f'<rect x="{X(0)}" y="112" width="{X(20) - X(0)}" height="16" fill="#f3c9a5"/>')
    s.add(f'<rect x="{X(20)}" y="112" width="{x1 - X(20)}" height="16" fill="#e6e9ef"/>')
    s.text(X(10), 124, 'API dead; lease loop still alive', 11, 600, INK, 'middle')
    s.text(X(30), 124, 'fenced: cannot write any seat', 11, 600, MUTED, 'middle')

    # Hyderabad selling own blocks, then all
    s.add(f'<rect x="{x0}" y="332" width="{X(34) - x0}" height="16" fill="#f3c9a5"/>')
    s.add(f'<rect x="{X(34)}" y="330" width="{x1 - X(34)}" height="20" fill="{C["compute"]}"/>')
    s.text(X(17), 344, 'sells its own blocks', 11, 600, INK, 'middle')
    s.text(X(34) + 12, 344, 'sells every block', 11, 600, '#fff')

    def ev(t, y, label, sub=None, up=True, anchor='middle'):
        s.add(f'<circle cx="{X(t)}" cy="{y}" r="6" fill="#fff" stroke="{INK}" stroke-width="2"/>')
        ty = y - 18 if up else y + 26
        tx = X(t) + (8 if anchor == 'end' else 0)
        s.text(tx, ty, label, 12, 700, INK, anchor)
        if sub:
            s.text(tx, ty + (14 if not up else -14), sub, 11, 400, MUTED, anchor)

    ev(0, 120, '0 s', 'Mumbai API stops answering', up=True)
    ev(8, 230, '~8 s', 'two failed self-probes: renewals stop (ADR-0014)', up=False)
    ev(20, 230, '20 s', 'Mumbai’s fence lapses', up=True)
    ev(31, 230, '31 s', 'Hyderabad CAS on the unchanged lease: slot is its', up=False)
    ev(34, 340, '34 s', 'first sale of a Mumbai block', up=False)
    ev(120, 440, '~2 min', 'health check fails: api.seatlock.link → Hyderabad only', up=True, anchor='end')
    s.path([(X(31), 278), (X(31), 328)], color=C['db'])
    s.text(1200, 512, 'Game day (all faults at once): RTO 26.1 s · kill drills: 34 s · 0 double sales in every run',
           11, 500, MUTED, 'end')
    s.write('failover.svg', 'Seatlock region failover timeline')


def oversell():
    """Tickets sold for 1,000 seats, same storm, medians of 3 runs (docs/results.md, Sprint 5)."""
    s = Svg(900, 400)
    s.text(30, 34, 'Same storm, 1,000 seats, ~6,200 buyers: tickets sold', 18, 700)
    s.text(30, 54, 'Median of 3 runs each. Two regions without coordination sell about 100 seats twice.',
           12, 400, MUTED)
    rows = [
        ('B1', 'single region', 1000, C['ext'], '1,000'),
        ('B2', 'two regions, naive', 1099, C['sec'], '1,099 ✗ oversold'),
        ('B3', 'DynamoDB MRSC ¹', 1000, C['ext'], '1,000'),
        ('B4', 'Seatlock escrow, two regions', 1000, C['compute'], '1,000 ✓'),
    ]
    x0, y0, bh, gap, scale = 230, 90, 44, 22, 0.45
    for i, (k, name, n, col, lab) in enumerate(rows):
        y = y0 + i * (bh + gap)
        s.text(30, y + 20, k, 14, 700)
        s.text(30, y + 37, name, 12, 400, MUTED)
        s.add(f'<rect x="{x0}" y="{y}" width="{n * scale}" height="{bh}" rx="4" fill="{col}"/>')
        s.text(x0 + n * scale + 10, y + 28, lab, 13, 700, C['sec'] if n > 1000 else INK)
    cx = x0 + 1000 * scale
    s.add(f'<line x1="{cx}" x2="{cx}" y1="{y0 - 12}" y2="{y0 + 4 * (bh + gap) - 8}" '
          f'stroke="{INK}" stroke-width="2" stroke-dasharray="6 4"/>')
    s.text(cx, y0 - 18, 'capacity 1,000', 11, 600, INK, 'middle')
    s.text(30, 388, '¹ B3 is the seat claim only (no queue, payment or confirm). '
           'Mumbai + Singapore: MRSC can’t use Hyderabad.', 11, 400, MUTED)
    s.write('oversell.svg', 'Tickets sold per design for 1,000 seats')


if __name__ == '__main__':
    architecture()
    failover()
    oversell()
    print('wrote', OUT / 'architecture.svg', OUT / 'failover.svg')
