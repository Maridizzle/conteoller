// Panel shell: fetches toys/config, renders one concentric-arc dial per
// toy (270 deg sweep, bead-on-track), wires Panic Stop, link flow, and
// error banners. Gamepad + harvest/calibration wiring live in their own
// files and hook into the same CommandManager / render functions via
// window.Panel*.

let actionRanges = {};
const toyMotorsById = new Map(); // toyId -> { name, displayName, motors, verified }

// ---------------------------------------------------------------
// Concentric arc dial — 270 deg sweep with hard stops.
//
// Each ring's dot lives at a FIXED radius (its own ring track). Level
// is the dot's ANGULAR position along a 270 deg arc: 0 at the lower-
// left stop, max at the lower-right stop. The dot's angle is set
// DIRECTLY from the pointer's angle relative to center — like a real
// hand on a pivot. Close to center = coarse (tiny sideways nudge
// sweeps a huge angle), far out = fine — natural pivot geometry.
//
// Ring order: motor 1 ("track one") is the INNERMOST ring, the last
// motor is the outermost. A single-motor toy uses the outer radius.
//
// Mouse: left button drives track one, right button drives track two,
// for the whole press, wherever on the dial you pressed. Middle click
// zeroes every ring; a second middle click within DOUBLE_MIDDLE_MS
// sends every ring to max. Touch / pen: the ring whose zone you
// touched is the one you drive (fingers have no buttons).
// ---------------------------------------------------------------

const DIAL_VIEWBOX = 200;
const DIAL_CENTER = 100;
const OUTER_MAX_R = 84;
const MAX_RING_GAP = 30;
const MIN_INNER_R = 24;
const HANDLE_R = 10;
const ANGLE_START = (3 * Math.PI) / 4;     // 135 deg — lower-left, level 0
const ANGLE_SWEEP = (3 * Math.PI) / 2;     // 270 deg clockwise over the top
const DOUBLE_MIDDLE_MS = 350;

function ringGapFor(count) {
  if (count <= 1) return 0;
  return Math.min(MAX_RING_GAP, (OUTER_MAX_R - MIN_INNER_R) / (count - 1));
}
// Track one is innermost: ring i of n sits (n-1-i) gaps in from the edge.
function ringRadius(i, count) { return OUTER_MAX_R - (count - 1 - i) * ringGapFor(count); }
function hitRadius(i, count) { return Math.min(ringRadius(i, count) + ringGapFor(count) / 2 + HANDLE_R / 2, 99); }
function angleForLevel(level, maxSteps) { return ANGLE_START + (level / maxSteps) * ANGLE_SWEEP; }

// Pointer angle -> level fraction 0..1. Angles in the bottom gap
// (past either stop) clamp to whichever stop is nearer.
function levelFractionFromPointer(dx, dy) {
  const twoPi = Math.PI * 2;
  let a = Math.atan2(dy, dx);
  while (a < ANGLE_START) a += twoPi;
  while (a >= ANGLE_START + twoPi) a -= twoPi;
  const angleEnd = ANGLE_START + ANGLE_SWEEP;
  if (a <= angleEnd) return (a - ANGLE_START) / ANGLE_SWEEP;
  const gapMid = angleEnd + (twoPi - ANGLE_SWEEP) / 2;
  return a < gapMid ? 1 : 0;
}

// SVG arc path along a ring from angle a0 to a1 (clockwise).
function describeArcRange(r, a0, a1) {
  const sx = DIAL_CENTER + r * Math.cos(a0), sy = DIAL_CENTER + r * Math.sin(a0);
  const ex = DIAL_CENTER + r * Math.cos(a1), ey = DIAL_CENTER + r * Math.sin(a1);
  const largeArc = a1 - a0 > Math.PI ? 1 : 0;
  return `M ${sx} ${sy} A ${r} ${r} 0 ${largeArc} 1 ${ex} ${ey}`;
}

// Full 270 deg track, leaving the bottom gap visible (the hard stops).
function describeArc(r) {
  return describeArcRange(r, ANGLE_START, ANGLE_START + ANGLE_SWEEP);
}

function pointerToDialCoords(svgEl, clientX, clientY) {
  const rect = svgEl.getBoundingClientRect();
  const scaleX = DIAL_VIEWBOX / rect.width;
  const scaleY = DIAL_VIEWBOX / rect.height;
  return {
    dx: (clientX - rect.left) * scaleX - DIAL_CENTER,
    dy: (clientY - rect.top) * scaleY - DIAL_CENTER,
  };
}


// ---------------------------------------------------------------
// Temperature gauge colour — blue only for levels 0..2 (a thin slice),
// then green, yellow, orange, red at max.
// ---------------------------------------------------------------

const BLUE_LEVELS = 2;
const GAUGE_BLUE = [[0, [47, 95, 227]], [1, [43, 183, 201]]];        // blue -> teal
const GAUGE_WARM = [                                                 // after the blue slice
  [0.00, [46, 194, 126]],   // green
  [0.38, [245, 214, 54]],   // yellow
  [0.68, [255, 140, 26]],   // orange
  [1.00, [227, 32, 44]],    // red
];

function lerpStops(stops, t) {
  const x = Math.max(0, Math.min(1, t));
  for (let i = 1; i < stops.length; i += 1) {
    const [t0, c0] = stops[i - 1];
    const [t1, c1] = stops[i];
    if (x <= t1) {
      const u = t1 === t0 ? 0 : (x - t0) / (t1 - t0);
      return c0.map((v, k) => Math.round(v + (c1[k] - v) * u));
    }
  }
  return stops[stops.length - 1][1];
}

function gaugeColor(level, maxSteps) {
  const blueEnd = Math.min(BLUE_LEVELS / Math.max(1, maxSteps), 0.5);
  const f = Math.max(0, Math.min(1, level / Math.max(1, maxSteps)));
  const rgb = f <= blueEnd
    ? lerpStops(GAUGE_BLUE, blueEnd === 0 ? 1 : f / blueEnd)
    : lerpStops(GAUGE_WARM, (f - blueEnd) / (1 - blueEnd));
  return `rgb(${rgb[0]}, ${rgb[1]}, ${rgb[2]})`;
}


// ---------------------------------------------------------------
// Panel events — command result handling, reconnect logic
// ---------------------------------------------------------------

window.PanelEvents = {
  onCommandResult(toyId, data) {
    const code = data.code ?? data.httpStatus;
    if (code === 507) {
      showBanner('offlineBanner', true);
      CommandManager.setContactLost(toyId, true);
    } else if ([501, 502, 503].includes(code)) {
      showBanner('offlineBanner', true, 'Connection not authorized. Check the proxy configuration.');
    } else if (code === 200 || data.httpStatus === 200) {
      showBanner('offlineBanner', false);
      showBanner('reconnectingBanner', false);
      CommandManager.setContactLost(toyId, false);
    }
  },
  onContactLost(toyId) {
    showBanner('reconnectingBanner', true);
    CommandManager.setContactLost(toyId, true);
    scheduleReconnectCheck();
  },
};

let reconnectTimer = null;
function scheduleReconnectCheck() {
  if (reconnectTimer) return;
  reconnectTimer = setInterval(async () => {
    try {
      const res = await fetch('/toys');
      if (res.ok) {
        clearInterval(reconnectTimer);
        reconnectTimer = null;
        showBanner('reconnectingBanner', false);
        CommandManager.listToyIds().forEach((id) => CommandManager.setContactLost(id, false));
      }
    } catch (err) {
      // still down, keep waiting
    }
  }, 5000);
}

function showBanner(id, show, text) {
  const el = document.getElementById(id);
  if (!el) return;
  if (text) el.textContent = text;
  el.classList.toggle('show', show);
}


// ---------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------

async function loadConfig() {
  const res = await fetch('/config');
  const data = await res.json();
  actionRanges = data.actionRanges;
  CommandManager.configure(data);
  return data;
}

function motorMaxSteps(motor) {
  return actionRanges[motor.type]?.max ?? 20;
}

async function loadToys() {
  const res = await fetch('/toys');
  const data = await res.json();
  window.PanelState = window.PanelState || {};
  window.PanelState.lan = data.lan;
  renderToys(data.toys);
  document.getElementById('emptyState').style.display = data.toys.length ? 'none' : 'block';
  document.getElementById('linkSection').style.display = data.toys.length ? 'none' : 'block';
  return data.toys;
}


// ---------------------------------------------------------------
// Per-toy UI preferences (browser-local): collapsed state
// ---------------------------------------------------------------

function prefKey(toyId, what) { return `panel:${what}:${toyId}`; }

function readPref(toyId, what) {
  try { return localStorage.getItem(prefKey(toyId, what)); } catch (err) { return null; }
}

function writePref(toyId, what, value) {
  try { localStorage.setItem(prefKey(toyId, what), value); } catch (err) { /* private mode etc. */ }
}

function isOnline(toy) {
  return toy.status === '1' || toy.status === 1;
}

// Display precedence: your own name > Lovense nickname > model name > id.
function displayName(toy) {
  return toy.userName || toy.nickName || toy.name || toy.id;
}


// ---------------------------------------------------------------
// Toy rendering — one collapsible card + arc dial per toy
// ---------------------------------------------------------------

function renderToys(toys) {
  const container = document.getElementById('toysContainer');
  container.innerHTML = '';
  toyMotorsById.clear();

  toys.forEach((toy) => {
    const motors = toy.profile.motors.map((m) => ({ ...m, maxSteps: motorMaxSteps(m) }));
    toyMotorsById.set(toy.id, {
      name: toy.name,
      displayName: displayName(toy),
      motors,
      verified: toy.profile.verifiedByCalibration,
    });
    CommandManager.registerToy(toy.id, motors);

    const online = isOnline(toy);
    const collapsed = readPref(toy.id, 'collapsed') === '1';

    const card = document.createElement('section');
    card.className = `card toy-card${collapsed ? ' collapsed' : ''}`;
    card.dataset.toyId = toy.id;
    card.innerHTML = `
      <div class="toy-head">
        <button class="toy-toggle" type="button" aria-expanded="${collapsed ? 'false' : 'true'}" title="${collapsed ? 'Expand' : 'Collapse'}">
          <span class="chevron"></span>
        </button>
        <h2 class="toy-name">${escapeHtml(displayName(toy))}</h2>
        <button class="rename-btn" type="button" title="Rename this toy" aria-label="Rename this toy">✎</button>
        <span class="badge ${online ? 'ok' : 'warn'}">${online ? 'online' : 'offline'}</span>
      </div>
      <div class="toy-body">
        <div class="meta">${escapeHtml(toy.name || '')} · source: ${escapeHtml(toy.profile.source)}${toy.profile.transportFallback ? ' (combined — per-motor unsupported)' : ''}</div>
        <div class="dial-container"></div>
        <div class="toy-actions">
          <button class="btn secondary mini harvest-btn" type="button">Harvest on LAN</button>
          <button class="btn secondary mini calibrate-btn" type="button">${toy.profile.verifiedByCalibration ? 'Re-calibrate' : 'Calibrate'}</button>
        </div>
      </div>
    `;

    card.querySelector('.dial-container').appendChild(buildCompoundDial(toy.id, motors));

    card.querySelector('.harvest-btn').addEventListener('click', () => window.PanelHarvest?.run(toy.id));
    card.querySelector('.calibrate-btn').addEventListener('click', () => window.PanelCalibrate?.start(toy.id));

    const head = card.querySelector('.toy-head');
    const toggleBtn = card.querySelector('.toy-toggle');
    head.addEventListener('click', (e) => {
      if (e.target.closest('.rename-btn') || e.target.closest('.rename-input')) return;
      const nowCollapsed = !card.classList.contains('collapsed');
      card.classList.toggle('collapsed', nowCollapsed);
      toggleBtn.setAttribute('aria-expanded', nowCollapsed ? 'false' : 'true');
      toggleBtn.title = nowCollapsed ? 'Expand' : 'Collapse';
      writePref(toy.id, 'collapsed', nowCollapsed ? '1' : '0');
    });

    card.querySelector('.rename-btn').addEventListener('click', (e) => {
      e.stopPropagation();
      startRename(card, toy);
    });

    container.appendChild(card);
  });

  window.PanelGamepad?.refreshChannels();
}

// Inline rename: swaps the name for an input. Enter saves, Escape
// cancels, blur saves. An empty name clears your custom name and the
// toy goes back to its Lovense nickname / model name.
function startRename(card, toy) {
  const nameEl = card.querySelector('.toy-name');
  if (!nameEl || card.querySelector('.rename-input')) return;

  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'rename-input';
  input.maxLength = 40;
  input.value = toy.userName || '';
  input.placeholder = toy.nickName || toy.name || toy.id;
  input.setAttribute('aria-label', 'Toy name');

  nameEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  async function finish(save) {
    if (done) return;
    done = true;
    const value = input.value.trim();
    if (save && value !== (toy.userName || '')) {
      try {
        await fetch(`/toys/${encodeURIComponent(toy.id)}/name`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: value }),
        });
      } catch (err) {
        // fall through — reload shows whatever the server actually has
      }
      await loadToys();
      return;
    }
    input.replaceWith(nameEl);
  }

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    e.stopPropagation();
  });
  input.addEventListener('click', (e) => e.stopPropagation());
  input.addEventListener('blur', () => finish(true));
}


// ---------------------------------------------------------------
// Arc dial — render, drag, scroll, step buttons
// ---------------------------------------------------------------

// Places a handle bead at the angle for its motor's current level,
// fills the track from the zero stop up to the bead, and colours both
// (plus the row swatch) by gauge temperature.
function renderRing(toyId, ref) {
  const state = CommandManager.getState(toyId);
  const level = state.levels[ref.motor.action] ?? 0;
  const angle = angleForLevel(level, ref.motor.maxSteps);
  const color = gaugeColor(level, ref.motor.maxSteps);
  const x = DIAL_CENTER + ref.radius * Math.cos(angle);
  const y = DIAL_CENTER + ref.radius * Math.sin(angle);
  ref.handle.setAttribute('cx', x);
  ref.handle.setAttribute('cy', y);
  ref.handle.style.fill = color;
  ref.fill.setAttribute('d', level > 0 ? describeArcRange(ref.radius, ANGLE_START, angle) : '');
  ref.fill.style.stroke = color;
  ref.swatch.style.background = color;
  ref.swatch.title = `${ref.motor.label || ref.motor.action}: ${level}`;
}

function wireScrollNudge(hitEl, toyId, motor) {
  hitEl.addEventListener('wheel', (e) => {
    e.preventDefault();
    CommandManager.nudgeLevel(toyId, motor.action, e.deltaY < 0 ? 1 : -1);
  }, { passive: false });
}

function wireStepButtons(row, toyId, motor) {
  row.querySelector('.plus').addEventListener('click', () => CommandManager.nudgeLevel(toyId, motor.action, 1));
  row.querySelector('.minus').addEventListener('click', () => CommandManager.nudgeLevel(toyId, motor.action, -1));
}

// One pointer session for the whole dial. Picks the ring from the
// mouse button (left = track one, right = track two) or, for touch /
// pen, from the zone that was touched. "Connected" keeps the gap
// between rings as it was at press time, whichever ring you drive.
function wireDialPointer(svgEl, toyId, refsList, hitToRef, isConnected) {
  let active = null;        // ref being driven
  let startFractions = null; // action -> fraction at press time
  let lastMiddleAt = -Infinity;

  function fractionOf(ref) {
    const state = CommandManager.getState(toyId);
    return (state.levels[ref.motor.action] ?? 0) / ref.motor.maxSteps;
  }

  function pickRef(e) {
    if (e.pointerType === 'mouse') {
      if (e.button === 2) return refsList[1] || refsList[0];
      return refsList[0];
    }
    return hitToRef.get(e.target) || refsList[refsList.length - 1];
  }

  function applyFromPointer(e) {
    const c = pointerToDialCoords(svgEl, e.clientX, e.clientY);
    const fraction = levelFractionFromPointer(c.dx, c.dy);
    if (isConnected() && startFractions) {
      const delta = fraction - startFractions[active.motor.action];
      refsList.forEach((ref) => {
        const target = ref === active ? fraction : startFractions[ref.motor.action] + delta;
        CommandManager.setLevel(toyId, ref.motor.action, Math.max(0, Math.min(1, target)) * ref.motor.maxSteps);
      });
    } else {
      CommandManager.setLevel(toyId, active.motor.action, fraction * active.motor.maxSteps);
    }
  }

  function setAll(fraction) {
    refsList.forEach((ref) => CommandManager.setLevel(toyId, ref.motor.action, fraction * ref.motor.maxSteps));
  }

  svgEl.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button === 1) {
      e.preventDefault();
      const now = performance.now();
      if (now - lastMiddleAt < DOUBLE_MIDDLE_MS) setAll(1);
      else setAll(0);
      lastMiddleAt = now;
      return;
    }
    if (e.pointerType === 'mouse' && e.button !== 0 && e.button !== 2) return;
    if (active) return; // one pointer at a time

    e.preventDefault();
    active = pickRef(e);
    startFractions = Object.fromEntries(refsList.map((ref) => [ref.motor.action, fractionOf(ref)]));
    svgEl.classList.add('dragging');
    active.handle.classList.add('dragging');
    try { svgEl.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
    applyFromPointer(e);
  });

  svgEl.addEventListener('pointermove', (e) => {
    if (active) applyFromPointer(e);
  });

  function end() {
    if (active) active.handle.classList.remove('dragging');
    svgEl.classList.remove('dragging');
    active = null;
    startFractions = null;
  }
  svgEl.addEventListener('pointerup', end);
  svgEl.addEventListener('pointercancel', end);
  svgEl.addEventListener('lostpointercapture', end);

  // Right / middle buttons are controls here, not browser menus.
  svgEl.addEventListener('contextmenu', (e) => e.preventDefault());
  svgEl.addEventListener('auxclick', (e) => e.preventDefault());
}

// One compound arc dial per toy: concentric 270 deg ring-tracks
// (inner = motor 1) with a draggable bead per motor and a temperature
// fill, plus a compact label + stepper row per motor below. SVG order:
// tracks -> fills -> center dot -> handles -> hit surfaces (outer-to-
// inner so inner rings win pointer events in their zone for touch).
function buildCompoundDial(toyId, motors) {
  const wrap = document.createElement('div');
  wrap.className = 'dial-widget';
  const n = motors.length;

  const ringTracks = motors
    .map((_, i) => `<path class="ring-track" d="${describeArc(ringRadius(i, n))}"></path>`)
    .join('');

  const ringFills = motors
    .map(() => '<path class="ring-fill" d=""></path>')
    .join('');

  const handles = motors
    .map(() => `<circle class="stick-handle" cx="${DIAL_CENTER}" cy="${DIAL_CENTER}" r="${HANDLE_R}"></circle>`)
    .join('');

  // Hit discs drawn outer-to-inner so smaller (inner) surfaces sit on
  // top and win the pointer for their own zone.
  const hitCircles = motors
    .map((_, i) => `<circle class="ring-hit" data-ring="${i}" cx="${DIAL_CENTER}" cy="${DIAL_CENTER}" r="${hitRadius(i, n)}"></circle>`)
    .reverse()
    .join('');

  const readoutRows = motors
    .map((motor, i) => `
      <div class="dial-readout-row">
        <span class="ring-swatch"></span>
        <span class="readout-label">${i + 1}. ${escapeHtml(motor.label || motor.action)}</span>
        <div class="buttons">
          <button class="minus" type="button" aria-label="Step down">−</button>
          <button class="plus" type="button" aria-label="Step up">+</button>
        </div>
      </div>
    `)
    .join('');

  wrap.innerHTML = `
    ${n >= 2 ? '<button class="connect-pill" type="button" aria-pressed="false">Connected: off</button>' : ''}
    <svg class="compound-dial" viewBox="0 0 ${DIAL_VIEWBOX} ${DIAL_VIEWBOX}">
      ${ringTracks}
      ${ringFills}
      <circle class="dial-center" cx="${DIAL_CENTER}" cy="${DIAL_CENTER}" r="3"></circle>
      ${handles}
      ${hitCircles}
    </svg>
    <div class="dial-readouts">${readoutRows}</div>
  `;

  const svgEl = wrap.querySelector('.compound-dial');
  const handleEls = Array.from(wrap.querySelectorAll('.stick-handle'));
  const fillEls = Array.from(wrap.querySelectorAll('.ring-fill'));
  const rows = Array.from(wrap.querySelectorAll('.dial-readout-row'));
  const hitByIndex = new Map(
    Array.from(wrap.querySelectorAll('.ring-hit')).map((el) => [Number(el.dataset.ring), el])
  );

  const refsList = motors.map((motor, i) => ({
    motor,
    ringIndex: i,
    radius: ringRadius(i, n),
    handle: handleEls[i],
    fill: fillEls[i],
    hit: hitByIndex.get(i),
    row: rows[i],
    swatch: rows[i].querySelector('.ring-swatch'),
  }));
  const hitToRef = new Map(refsList.map((ref) => [ref.hit, ref]));

  // Connected pill — only for 2+ motors, sits right above the dial.
  const connectPill = wrap.querySelector('.connect-pill');
  let connected = false;
  if (connectPill) {
    connectPill.addEventListener('click', () => {
      connected = !connected;
      connectPill.classList.toggle('on', connected);
      connectPill.setAttribute('aria-pressed', connected ? 'true' : 'false');
      connectPill.textContent = connected ? 'Connected: on' : 'Connected: off';
    });
  }
  const isConnected = () => connected;

  wireDialPointer(svgEl, toyId, refsList, hitToRef, isConnected);
  refsList.forEach((ref) => {
    wireScrollNudge(ref.hit, toyId, ref.motor);
    wireStepButtons(ref.row, toyId, ref.motor);
  });

  CommandManager.getState(toyId).onLevelChange = (action) => {
    const ref = refsList.find((r) => r.motor.action === action);
    if (ref) renderRing(toyId, ref);
  };

  refsList.forEach((ref) => renderRing(toyId, ref)); // initial paint

  return wrap;
}


// ---------------------------------------------------------------
// Utility
// ---------------------------------------------------------------

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}


// ---------------------------------------------------------------
// Link flow — QR code + manual code
// ---------------------------------------------------------------

async function handleLink() {
  const btn = document.getElementById('linkBtn');
  const resultEl = document.getElementById('linkResult');
  btn.disabled = true;
  resultEl.textContent = 'Requesting link…';
  try {
    const res = await fetch('/link', { method: 'POST' });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'link failed');
    resultEl.innerHTML = `
      <img src="${data.data?.qr || data.qrCode || data.qrcode || ''}" alt="QR" />
      <div>Or enter code: <span class="link-code">${escapeHtml(data.data?.code || data.qrcodeCode || '')}</span></div>
      <p class="small">After scanning, the app will call our callback and toys will appear below.</p>
    `;
  } catch (err) {
    resultEl.textContent = `Link failed: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
}


// ---------------------------------------------------------------
// Global controls wiring
// ---------------------------------------------------------------

function wireGlobalControls() {
  document.getElementById('panicStop').addEventListener('click', () => CommandManager.panicStopAll());
  document.getElementById('linkBtn').addEventListener('click', handleLink);
  document.getElementById('logoutBtn').addEventListener('click', async () => {
    await fetch('/auth/logout', { method: 'POST' });
    window.location.href = '/login';
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) CommandManager.bestEffortStopAll();
  });
  window.addEventListener('beforeunload', () => {
    CommandManager.bestEffortStopAll();
  });
}


// ---------------------------------------------------------------
// Init
// ---------------------------------------------------------------

async function init() {
  wireGlobalControls();
  await loadConfig();
  const toys = await loadToys();
  window.PanelGamepad?.init();
  // Poll for newly-linked toys until at least one shows up.
  if (!toys.length) {
    const poll = setInterval(async () => {
      const t = await loadToys();
      if (t.length) clearInterval(poll);
    }, 4000);
  }
}

document.addEventListener('DOMContentLoaded', init);

window.PanelApp = { loadToys, toyMotorsById };
