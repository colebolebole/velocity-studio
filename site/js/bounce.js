// The bouncing V from Velocity Studio's empty scene, grown up for the hero: constant speed,
// wall reflections, squash & stretch springs and ghost trails, the same as the app.
// Every bounce hands the page the next Velocity accent colour, which re-tints the sunset.
// A corner hit gets a bigger flash; corners are rare by chance, so every several bounces
// the V quietly re-aims at the corner ahead of it.

const rand = (a, b) => a + Math.random() * (b - a);
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export function createBounce(area, { onMove, onBounce, onCorner, onClick }) {
  const root = area.querySelector('.vb');
  const lead = root.querySelector('.vb-lead');
  const ghosts = [...root.querySelectorAll('.vb-ghost')];
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  let speed = 170, size = 120, x = 0, y = 0, vx = 0, vy = 0;
  let q = 0, qv = 0, axis = 'y';
  let tilt = 0, tv = 0;
  let spin = 0, spinV = 0, spinTarget = 0;
  let raf = 0, last = 0, visible = true;
  let lastX = 0, lastY = 0, sinceCorner = 0, aimAfter = 6;
  const hist = [];

  function measure() {
    const w = area.clientWidth, h = area.clientHeight;
    size = Math.round(clamp(Math.min(w, h) * 0.15, 76, 150));
    speed = clamp(Math.hypot(w, h) * 0.105, 120, 210);
    root.style.setProperty('--vbsz', `${size}px`);
    const n = Math.hypot(vx, vy) || 1;
    vx = (vx / n) * speed; vy = (vy / n) * speed;
  }

  function seed() {
    const w = area.clientWidth, h = area.clientHeight;
    measure();
    x = w * rand(0.22, 0.5); y = h * rand(0.3, 0.55);
    const a = rand(0.6, 0.95) * (Math.random() < 0.5 ? 1 : -1);
    vx = Math.cos(a) * speed * (Math.random() < 0.5 ? 1 : -1);
    vy = Math.sin(a) * speed;
  }

  // Point the V straight at the corner it is heading toward, keeping its speed, as long
  // as the new angle still looks like a natural bounce (not too flat, not too steep).
  function aim() {
    const w = area.clientWidth, h = area.clientHeight, m = size / 2 + 6;
    const dx = vx > 0 ? w - m - x : x - m;
    const dy = vy > 0 ? h - m - y : y - m;
    if (dx < size || dy < size) return false;
    const a = Math.atan2(dy, dx);
    if (a < 0.42 || a > 1.15) return false;
    vx = Math.sign(vx) * Math.cos(a) * speed;
    vy = Math.sign(vy) * Math.sin(a) * speed;
    return true;
  }

  function ring(color, big) {
    const r = document.createElement('span');
    r.className = `vb-ripple${big ? ' big' : ''}`;
    r.style.left = `${x}px`;
    r.style.top = `${y}px`;
    r.style.setProperty('--rc', color);
    root.append(r);
    r.addEventListener('animationend', () => r.remove());
  }

  function flash(cls, ms) {
    root.classList.remove(cls);
    void root.offsetWidth;
    root.classList.add(cls);
    setTimeout(() => root.classList.remove(cls), ms);
  }

  function kick(v, ax, now) {
    axis = ax;
    qv += clamp(v * 0.02, 1.5, 5.5);
    tv += rand(-110, 110);
    if (ax === 'x') lastX = now; else lastY = now;
    if (lastX && lastY && Math.abs(lastX - lastY) < 60) {
      // Second wall of a corner hit: the colour already moved on the first one.
      lastX = lastY = 0;
      sinceCorner = 0;
      aimAfter = 5 + Math.floor(Math.random() * 5);
      tv += rand(-260, 260);
      qv += 2;
      flash('corner', 700);
      ring(onCorner(), true);
      return;
    }
    ring(onBounce(), false);
    sinceCorner++;
    if (sinceCorner >= aimAfter) aim();
  }

  function place(el, px, py, rot, sx, sy) {
    el.style.transform = `translate3d(${px - size / 2}px, ${py - size / 2}px, 0) rotate(${rot}deg) scale(${sx}, ${sy})`;
  }

  function frame(t) {
    raf = requestAnimationFrame(frame);
    const dt = clamp((t - last) / 1000, 0.001, 0.032);
    last = t;
    const w = area.clientWidth, h = area.clientHeight, m = size / 2 + 6;

    x += vx * dt; y += vy * dt;
    if (x < m) { x = m; vx = Math.abs(vx); kick(Math.abs(vx), 'x', t); }
    else if (x > w - m) { x = w - m; vx = -Math.abs(vx); kick(Math.abs(vx), 'x', t); }
    if (y < m) { y = m; vy = Math.abs(vy); kick(Math.abs(vy), 'y', t); }
    else if (y > h - m) { y = h - m; vy = -Math.abs(vy); kick(Math.abs(vy), 'y', t); }

    qv += (-230 * q - 10 * qv) * dt; q += qv * dt;
    const lean = clamp(vx * 0.03, -10, 10);
    tv += (-140 * (tilt - lean) - 9 * tv) * dt; tilt += tv * dt;
    spinV += (-90 * (spin - spinTarget) - 9 * spinV) * dt; spin += spinV * dt;
    const rot = tilt + spin;

    const st = 0.05;
    let sx = axis === 'x' ? 1 - q : 1 + q;
    let sy = axis === 'x' ? 1 + q : 1 - q;
    if (Math.abs(vy) > Math.abs(vx)) { sy += st; sx -= st * 0.6; } else { sx += st; sy -= st * 0.6; }

    place(lead, x, y, rot, sx, sy);
    hist.push({ x, y, rot });
    if (hist.length > 24) hist.shift();
    ghosts.forEach((g, i) => {
      const p = hist[Math.max(0, hist.length - 1 - (i + 1) * 6)];
      if (p) place(g, p.x, p.y, p.rot, 1 - i * 0.05, 1 - i * 0.05);
    });
    onMove({ x, y, size });
  }

  lead.addEventListener('click', () => {
    const color = onClick();
    flash('shine', 800);
    ring(color, false);
    if (reduced) return;
    spinTarget += 360;
    qv += 3;
  });

  function start() {
    if (raf || reduced || !visible || document.hidden) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
  }
  function stop() { cancelAnimationFrame(raf); raf = 0; }

  seed();
  if (reduced) {
    x = area.clientWidth * 0.78; y = area.clientHeight * 0.3;
    place(lead, x, y, -6, 1, 1);
    onMove({ x, y, size });
  }
  root.classList.add('on');
  start();

  new ResizeObserver(() => {
    measure();
    const m = size / 2 + 6;
    x = clamp(x, m, Math.max(m, area.clientWidth - m));
    y = clamp(y, m, Math.max(m, area.clientHeight - m));
    if (reduced) { place(lead, x, y, -6, 1, 1); onMove({ x, y, size }); }
  }).observe(area);
  new IntersectionObserver(([e]) => { visible = e.isIntersecting; visible ? start() : stop(); }).observe(area);
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
}
