/* Navi – Karte, Suche, Routen mit Live-Verkehr, Abbiegehinweise, automatische Umleitung. */
(() => {
  'use strict';

  const C = window.NavCore;
  const $ = (id) => document.getElementById(id);

  const CFG = {
    tomtom: 'https://api.tomtom.com',
    photon: 'https://photon.komoot.io',
    brouter: 'https://brouter.de',   // Routing über Kartendaten inkl. Feldwege; später durch einen eigenen Server ersetzbar
    styleLight: 'https://tiles.openfreemap.org/styles/liberty',
    styleDark: 'https://tiles.openfreemap.org/styles/dark',
    offRouteM: 45,     // so weit neben der Route gilt als "abgekommen"
    arriveM: 35,
    simFactor: 3,      // Simulation fährt dreimal so schnell wie echt
    fwOptimism: 1.2,   // Feldweg-Suche etwas grosszügig rechnen; entschieden wird danach mit den echten Tempi
    smartOptimism: 1.1, // Schleichweg ohne TomTom: Feldwege so rechnen wie die Strassen (der Dienst fährt überall am Limit)
    navPitch: 60,      // Neigung der Karte während der Fahrt (3D)
    fwMinM: 1500,      // Feldweg-Suche nur für Strecken zwischen 1.5 und 40 km Luftlinie (der Dienst ist langsam)
    fwMaxM: 40000,
    // Feldweg-Modus in zwei Stärken
    // optimism = Feldwege für die Suche so viel schneller rechnen; village/main = Zuschlag je Meter in Ortschaften / auf Hauptstrassen
    field: { mid: { optimism: 2.0, village: 3, main: 1 }, strong: { optimism: 2.8, village: 5, main: 2.5 } },
    fieldMinM: 300,
    startView: { c: [8.23, 46.82], z: 7 },
  };

  /* ---------- Speicher (nur auf diesem Gerät) ---------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* voll oder gesperrt: geht auch ohne */ } },
  };
  /* Routenart: 'smart' = Schleichweg (schnellste Strecke, Feldwege wenn sie Zeit sparen),
     'field' = möglichst viel Feldweg, 'road' = nur Strassen. */
  function migrate(o) {
    if (!o.routeMode) {                        // ältere Versionen kannten «tracks» (an/aus) und «fieldMode» (off/mid/strong)
      if (o.fieldMode === 'mid' || o.fieldMode === 'strong') o.fieldStrength = o.fieldMode;
      o.routeMode = o.tracks === false ? 'road' : 'smart';
    }
    delete o.tracks; delete o.fieldMode;
    return o;
  }
  const settings = Object.assign(
    { key: '', voice: true, traffic: true, avoidTolls: false, avoidMotorways: false, avoidFerries: false, recheckMin: 2, minGainSec: 30, speedWarn: 5, simulate: false,
      routeMode: 'smart', fieldStrength: 'strong', trackPavedKmh: 40, trackUnpavedKmh: 25, trackRuns: 0,
      mapStyle: 'map', map3d: true },
    migrate(store.get('navi.settings', {}))
  );
  if (!['smart', 'field', 'road'].includes(settings.routeMode)) settings.routeMode = 'smart';
  if (!CFG.field[settings.fieldStrength]) settings.fieldStrength = 'strong';
  if (settings.mapStyle !== 'sat') settings.mapStyle = 'map';
  const fieldCfg = () => (settings.routeMode === 'field' ? CFG.field[settings.fieldStrength] : null);
  const saveSettings = () => store.set('navi.settings', settings);
  let favs = store.get('navi.favs', []);
  let recents = store.get('navi.recents', []);

  /* ---------- Zustand ---------- */
  const S = {
    mode: 'idle',        // idle | preview | nav
    gps: null,           // letzter echter GPS-Fix
    pos: null,           // Position, mit der gerechnet wird (GPS oder Simulation)
    dest: null,          // { name, sub, lngLat }
    options: [], selected: 0,
    route: null, prog: null,
    follow: true, refollowTimer: 0,
    offCount: 0, rerouteN: 0, rerouteAfter: 0,
    busy: false, lastCheck: 0,
    ann: new Map(),
    navZoom: 16.5,
    wake: null, sim: 0, watchId: null,
    layersReady: false, flowTpl: null, flowKey: null,
    planSeq: 0, waitingForFix: false, gpsLost: false, checkedAt: null, touching: false,
    userPicked: false, fwJobs: 0, lastFw: 0, trackRun: null, freeRun: null,
    statusStale: false, limitNow: null, overSince: 0, overWarned: false, evAnn: new Set(),
    fieldPending: false, roadErr: null,
    sheetMini: false, stylePending: false, terrainWant: null, baseStyle: null, styleKey: '', satCh: false, satProbe: null, navPitch: 60, turn: null, turnKey: '', dlgMode: 'smart', mapErr: '',
  };

  let map, puck, puckEl, pin, puckOn = false;

  /* =====================================================================
   * Karte
   * Der Stil kommt aus map-style.js: helle oder dunkle Karte oder Satellit, mit oder ohne 3D.
   * Die eigenen Ebenen (Route, Stau, Feldwege, Abbiegepfeil) stecken im Stil selbst.
   * ===================================================================== */
  const EMPTY = { type: 'FeatureCollection', features: [] };
  const fc = (features) => ({ type: 'FeatureCollection', features });
  const line = (pts, props) => ({ type: 'Feature', properties: props || {}, geometry: { type: 'LineString', coordinates: pts } });
  const darkQuery = matchMedia('(prefers-color-scheme: dark)');
  // Querformat und breite Bildschirme: Leisten stehen links, die Karte ist rechts frei (gleiche Bedingung wie in style.css)
  const sidePanel = matchMedia('(orientation: landscape) and (max-height: 520px), (min-width: 760px)');
  const navPitchTarget = (near) => (settings.map3d ? (near ? CFG.navPitch - 10 : CFG.navPitch) : 0);

  async function loadBaseStyle() {
    try {
      const r = await fetch(CFG.styleLight);
      if (r.ok) { const j = await r.json(); if (j && Array.isArray(j.layers)) return j; }
    } catch { /* Notlösung unten */ }
    // Notlösung, falls die Gratis-Karte nicht erreichbar ist: TomTom-Kacheln (brauchen den Schlüssel) oder leere Fläche.
    const style = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#e4ebe7' } }] };
    if (settings.key) {
      style.sources.base = { type: 'raster', tiles: [`${CFG.tomtom}/map/1/tile/basic/main/{z}/{x}/{y}.png?key=${encodeURIComponent(settings.key)}&tileSize=256`], tileSize: 256, maxzoom: 22, attribution: '© TomTom' };
      style.layers.push({ id: 'base', type: 'raster', source: 'base' });
    } else {
      notice('map', 'Die Karte lädt gerade nicht. Routen funktionieren trotzdem.');
    }
    return style;
  }

  function styleOpts() {
    const sat = settings.mapStyle === 'sat';
    return {
      theme: darkQuery.matches ? 'dark' : 'light',
      sat, satCh: sat && S.satCh,
      map3d: !!settings.map3d,
      terrain: sat && !!settings.map3d && S.mode === 'nav',     // 3D-Gelände: im Satellitenbild während der Fahrt
      flowTpl: settings.traffic && settings.key && S.flowTpl ? S.flowTpl : null,
    };
  }

  /* Ansicht anwenden. MapLibre ändert nur, was sich unterscheidet; die Daten der eigenen Ebenen kommen danach neu.
     Das 3D-Gelände schaltet die App selbst ein und aus (vor bzw. nach dem Stil): Über den Stil-Vergleich von
     MapLibre 5.24 scheitert das und die Karte würde jedes Mal ganz neu aufgebaut. */
  function applyStyle() {
    if (!map || !S.baseStyle) return;
    const o = styleOpts(), key = JSON.stringify(o);
    if (key === S.styleKey) return;
    if (!S.layersReady) { S.stylePending = true; return; }      // der Stil lädt noch: gleich danach nachholen
    S.styleKey = key;
    S.layersReady = false;
    const style = window.NaviStyle.build(S.baseStyle, o);
    const want = style.terrain || null;
    S.terrainWant = want;
    try {
      if (!want && map.getTerrain()) map.setTerrain(null);                                 // erst das Gelände weg, dann die Quelle
      else if (want && !map.getTerrain() && map.getSource(want.source)) map.setTerrain(want);
    } catch { /* dann eben ohne Gelände */ }
    if (!map.getTerrain()) delete style.terrain;                                           // Höhenmodell fehlt noch: Gelände folgt in onStyle
    map.setStyle(style);
    onStyle();
  }

  function onStyle() {
    let ok = false;
    try { ok = !!map.getSource('route'); } catch { ok = false; }
    if (!ok) return;                             // der Stil lädt noch ganz neu: «style.load» meldet sich
    ensureImages();
    S.layersReady = true;
    try {
      if (S.terrainWant && !map.getTerrain() && map.getSource(S.terrainWant.source)) map.setTerrain(S.terrainWant);
      else if (!S.terrainWant && map.getTerrain()) map.setTerrain(null);
    } catch { /* dann eben ohne Gelände */ }
    redraw();
    drawTurn();
    if (S.stylePending) { S.stylePending = false; applyStyle(); }
  }

  /* Pfeilspitze für den Abbiegepfeil (zeigt nach oben, die Karte dreht sie in Fahrtrichtung) */
  function ensureImages() {
    if (map.hasImage('navi-turn-head')) return;
    const n = 64, c = document.createElement('canvas');
    c.width = c.height = n;
    const g = c.getContext('2d');
    g.beginPath(); g.moveTo(n / 2, 5); g.lineTo(n - 9, n - 14); g.lineTo(n / 2, n - 25); g.lineTo(9, n - 14); g.closePath();
    g.lineJoin = 'round'; g.lineWidth = 6; g.strokeStyle = '#08204D'; g.stroke();
    g.fillStyle = '#fff'; g.fill();
    map.addImage('navi-turn-head', g.getImageData(0, 0, n, n), { pixelRatio: 2 });
  }

  async function initMap() {
    const view = store.get('navi.view', CFG.startView);
    S.baseStyle = await loadBaseStyle();
    const o = styleOpts();
    S.styleKey = JSON.stringify(o);
    map = new maplibregl.Map({
      container: 'map',
      style: window.NaviStyle.build(S.baseStyle, o),
      center: view.c, zoom: view.z,
      attributionControl: false,
      maxPitch: 70,
      fadeDuration: 0,
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
    setTimeout(collapseAttribution, 10000);          // Quellenangabe zuerst offen zeigen, dann auf das «i» einklappen
    map.touchZoomRotate.disableRotation();
    map.on('error', (e) => { S.mapErr = e && e.error ? String(e.error.message || e.error) : 'Kartenfehler'; });

    puckEl = document.createElement('div');
    puckEl.className = 'puck';
    puck = new maplibregl.Marker({ element: puckEl, rotationAlignment: 'map', pitchAlignment: 'map' });

    const pinEl = document.createElement('div');
    pinEl.innerHTML = '<svg class="pin" viewBox="0 0 34 44"><path d="M17 1C8.2 1 1 8 1 16.7 1 28.4 17 43 17 43s16-14.6 16-26.3C33 8 25.8 1 17 1z" fill="#d5231b" stroke="#fff" stroke-width="2"/><circle cx="17" cy="16.5" r="5.5" fill="#fff"/></svg>';
    pin = new maplibregl.Marker({ element: pinEl, anchor: 'bottom' });

    map.on('style.load', onStyle);
    map.on('styleimagemissing', (e) => { if (e.id === 'navi-turn-head') ensureImages(); });
    if (map.isStyleLoaded()) onStyle();
    darkQuery.addEventListener('change', applyStyle);

    // Nutzer bewegt die Karte selbst: Mitführen pausieren.
    for (const ev of ['dragstart', 'zoomstart', 'rotatestart', 'pitchstart']) {
      map.on(ev, (e) => { if (e.originalEvent) userMovedMap(); });
    }
    // Solange ein Finger auf der Karte liegt, die Kamera nicht nachführen –
    // sonst bricht das Nachführen jede Wisch- oder Zoomgeste sofort wieder ab.
    const box = map.getCanvasContainer();
    const touchState = (e) => { S.touching = e.touches.length > 0; };
    box.addEventListener('touchstart', touchState, { passive: true });
    box.addEventListener('touchend', touchState, { passive: true });
    box.addEventListener('touchcancel', touchState, { passive: true });
    box.addEventListener('mousedown', () => { S.touching = true; });
    addEventListener('mouseup', () => { S.touching = false; });
    box.addEventListener('wheel', () => userMovedMap(), { passive: true });
    let viewTimer = 0;
    map.on('moveend', () => {
      clearTimeout(viewTimer);
      viewTimer = setTimeout(() => {
        if (S.mode === 'nav') return;
        const c = map.getCenter();
        store.set('navi.view', { c: [+c.lng.toFixed(5), +c.lat.toFixed(5)], z: +map.getZoom().toFixed(2) });
        refreshIncidents(false);
        checkSatCoverage();
      }, 800);
    });

    // Alternative Route antippen
    for (const id of ['alts-case', 'alts-line']) {
      map.on('click', id, (e) => {
        const f = e.features && e.features[0];
        if (f && S.mode === 'preview') { S.userPicked = true; selectOption(f.properties.i); }
      });
    }

    // Lange drücken: Ziel auf der Karte setzen
    let lpTimer = 0, lpPoint = null, lpAt = 0;
    const lpCancel = () => { clearTimeout(lpTimer); lpTimer = 0; lpPoint = null; };
    map.on('touchstart', (e) => {
      lpCancel();
      if (S.mode === 'nav' || !e.originalEvent || e.originalEvent.touches.length !== 1) return;
      lpPoint = e.point;
      const ll = e.lngLat;
      lpTimer = setTimeout(() => { lpTimer = 0; lpAt = Date.now(); pickOnMap([ll.lng, ll.lat]); }, 650);
    });
    map.on('touchmove', (e) => { if (lpPoint && Math.hypot(e.point.x - lpPoint.x, e.point.y - lpPoint.y) > 10) lpCancel(); });
    map.on('touchend', lpCancel);
    map.on('touchcancel', lpCancel);
    map.on('contextmenu', (e) => {
      if (S.mode === 'nav' || Date.now() - lpAt < 1500) return;
      pickOnMap([e.lngLat.lng, e.lngLat.lat]);
    });
  }

  /* Verkehrslage als farbige Linien über der Karte (TomTom-Kacheln). */
  async function pickFlowTiles(key) {
    const k = encodeURIComponent(key);
    const candidates = [
      `${CFG.tomtom}/traffic/map/4/tile/flow/relative0/{z}/{x}/{y}.png?key=${k}&tileSize=512`,
      `${CFG.tomtom}/maps/orbis/traffic/flow/raster/tile/{z}/{x}/{y}?apiVersion=2&key=${k}&style=light&tileSize=512`,
    ];
    for (const tpl of candidates) {
      try {
        const r = await fetch(tpl.replace('{z}', '7').replace('{x}', '66').replace('{y}', '45'));
        if (r.ok) return tpl;
      } catch { /* nächste Variante */ }
    }
    return null;
  }

  async function installFlow() {
    if (!map) return;
    const want = settings.traffic && !!settings.key;
    if (!want) {
      applyStyle();
      syncTrafficButton();
      clearIncidents();
      return;
    }
    if (S.flowKey !== settings.key) {
      S.flowKey = settings.key;
      S.flowTpl = null;
      const tpl = await pickFlowTiles(settings.key);
      if (S.flowKey !== settings.key) return;
      S.flowTpl = tpl;
    }
    applyStyle();
    syncTrafficButton();
    refreshIncidents(true);
  }

  /* Zeigt das Schweizer Luftbild hier etwas? Ausserhalb liefert es weisse Kacheln; dann bleibt das weltweite Bild allein. */
  async function checkSatCoverage(lngLat) {
    if (settings.mapStyle !== 'sat' || !map) return;
    const NS = window.NaviStyle;
    const c = lngLat || map.getCenter().toArray();
    const t = NS.tileAt(c[0], c[1], 14), key = t.x + '/' + t.y;
    if (S.satProbe === key) return;
    S.satProbe = key;
    let ok = false;
    try {
      const r = await fetchT(NS.tileUrl(NS.SRC.satCh, t), null, 8000);
      ok = r.ok && (await r.blob()).size > 900;
    } catch { ok = false; }
    if (S.satProbe !== key || ok === S.satCh) return;
    S.satCh = ok;
    applyStyle();
  }

  function setMapStyle(v) {
    if ((v !== 'map' && v !== 'sat') || v === settings.mapStyle) return;
    settings.mapStyle = v;
    saveSettings();
    S.satProbe = null;
    applyStyle();
    syncMapButtons();
    checkSatCoverage(S.mode === 'nav' && S.pos ? S.pos.lngLat : null);
  }

  function toggle3d() {
    settings.map3d = !settings.map3d;
    saveSettings();
    applyStyle();
    syncMapButtons();
    if (S.mode === 'nav') { S.navPitch = navPitchTarget(false); if (S.follow) recenter(); }
    else map.easeTo({ pitch: settings.map3d ? 55 : 0, duration: 500 });   // ausserhalb der Fahrt: Karte kippen, damit man den Unterschied sieht
    toast(settings.map3d ? '3D-Ansicht ein' : '3D-Ansicht aus');
  }

  function setData(id, data) {
    const src = map && map.getSource(id);
    if (src) src.setData(data);
  }

  function drawRoute(r) {
    setData('route', fc([line(r.pts)]));
    setData('jams', fc(r.jams.map((j) => line(r.pts.slice(j.from, j.to + 1), { mag: j.mag }))));
    setData('tracks', fc((r.tracks || []).map((t) => line(r.pts.slice(t.from, t.to + 1)))));
  }

  function redraw() {
    if (!S.layersReady) return;
    if (S.mode === 'preview' && S.options.length) {
      setData('alts', fc(S.options.map((r, i) => (i === S.selected ? null : line(r.pts, { i }))).filter(Boolean)));
      drawRoute(S.options[S.selected]);
    } else if (S.mode === 'nav' && S.route) {
      setData('alts', EMPTY);
      drawRoute(S.route);
    } else {
      setData('alts', EMPTY); setData('route', EMPTY); setData('jams', EMPTY); setData('tracks', EMPTY);
    }
  }

  /* Abbiegepfeil an der nächsten Abzweigung (nur während der Fahrt) */
  function drawTurn() {
    if (!S.layersReady) return;
    const t = S.mode === 'nav' ? S.turn : null;
    setData('turn', t ? fc([line(t.line), { type: 'Feature', properties: { bearing: t.bearing }, geometry: { type: 'Point', coordinates: t.tip } }]) : EMPTY);
  }

  function boundsOf(pts) {
    let w = 180, s = 90, e = -180, n = -90;
    const step = Math.max(1, Math.floor(pts.length / 400));
    for (let i = 0; i < pts.length; i += step) {
      const p = pts[i];
      if (p[0] < w) w = p[0]; if (p[0] > e) e = p[0]; if (p[1] < s) s = p[1]; if (p[1] > n) n = p[1];
    }
    const last = pts[pts.length - 1];
    w = Math.min(w, last[0]); e = Math.max(e, last[0]); s = Math.min(s, last[1]); n = Math.max(n, last[1]);
    return [[w, s], [e, n]];
  }

  function fitRoute(pts) {
    if (!pts || pts.length < 2) return;
    map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    const topUi = S.mode === 'nav' ? $('banner').offsetHeight + 40 : 100;
    const box = map.getContainer();
    const right = Math.max(76, box.clientWidth - $('fabs').getBoundingClientRect().left + 14);    // links von den Kartenknöpfen bleiben
    const panel = S.mode === 'nav' ? $('navbar') : $('sheet');
    let padding = { top: topUi + 20, bottom: dockHeight() + 40, left: 40, right };
    if (sidePanel.matches && !panel.hidden) padding = { top: 50, bottom: 50, left: panel.offsetWidth + 40, right };
    // sehr kleine Kartenfläche: lieber knapper Rand als eine abgeschnittene Route
    if (box.clientHeight - padding.top - padding.bottom < 120) { padding.top = Math.min(padding.top, 70); padding.bottom = Math.min(padding.bottom, Math.max(40, box.clientHeight - padding.top - 120)); }
    if (box.clientWidth - padding.left - padding.right < 120) { padding.left = 30; padding.right = Math.min(right, 90); }
    map.fitBounds(boundsOf(pts), { padding, bearing: 0, pitch: 0, duration: 600, maxZoom: 16 });
  }

  /* ---------- Positionsmarke und Mitführen ---------- */
  const anim = { from: null, to: null, cur: null, t0: 0, dur: 0, raf: 0, last: 0, drawn: 0 };
  const lerp = (a, b, k) => a + (b - a) * k;
  const lerpAngle = (a, b, k) => (a + ((((b - a) % 360) + 540) % 360 - 180) * k + 360) % 360;

  function moveTo(lngLat, brg, instant) {
    const now = performance.now();
    const cur = anim.cur || { p: lngLat, b: brg };
    const jump = instant || !anim.cur || C.haversine(cur.p, lngLat) > 400;
    anim.from = { p: cur.p.slice(), b: cur.b };
    anim.to = { p: lngLat.slice(), b: brg };
    anim.t0 = now;
    anim.dur = jump ? 0 : Math.min(1500, Math.max(250, anim.last ? now - anim.last : 1000));
    anim.last = now;
    if (!puckOn) { puck.setLngLat(lngLat).addTo(map); puckOn = true; }
    if (!anim.raf) anim.raf = requestAnimationFrame(frame);
  }

  function navPadding() {
    const box = map.getContainer();
    const h = box.clientHeight, w = box.clientWidth;
    const bar = $('navbar');
    // Querformat: die Leisten stehen links, also das Auto in die freie rechte Hälfte rücken.
    if (!bar.hidden && w - bar.offsetWidth > 240) return { top: Math.round(h * 0.3), bottom: 0, left: bar.offsetWidth, right: 0 };
    // In 3D steht das Auto weiter unten, damit viel Strecke voraus zu sehen ist.
    return { top: Math.round(h * (settings.map3d ? 0.44 : 0.36)), bottom: dockHeight(), left: 0, right: 0 };
  }

  function frame(now) {
    anim.raf = 0;
    if (!anim.to) return;
    const k = anim.dur ? Math.min(1, (now - anim.t0) / anim.dur) : 1;
    // Höchstens ca. 30 Bilder pro Sekunde: flüssig genug und schont Akku und Handy-Temperatur.
    if (k < 1 && now - anim.drawn < 30) { anim.raf = requestAnimationFrame(frame); return; }
    anim.drawn = now;
    const p = [lerp(anim.from.p[0], anim.to.p[0], k), lerp(anim.from.p[1], anim.to.p[1], k)];
    const b = lerpAngle(anim.from.b, anim.to.b, k);
    anim.cur = { p, b };
    puck.setLngLat(p);
    puck.setRotation(S.mode === 'nav' ? b : 0);
    if (S.follow && !S.touching) {
      if (S.mode === 'nav') map.jumpTo({ center: p, bearing: b, pitch: S.navPitch, zoom: S.navZoom, padding: navPadding() });
      else if (S.mode === 'idle') map.jumpTo({ center: p });
    }
    if (k < 1) anim.raf = requestAnimationFrame(frame);
  }

  function userMovedMap() {
    if (!S.follow && S.mode !== 'nav') return;
    S.follow = false;
    $('btnLocate').classList.add('attn');
    clearTimeout(S.refollowTimer);
    if (S.mode === 'nav') S.refollowTimer = setTimeout(recenter, 20000);
  }

  function recenter() {
    clearTimeout(S.refollowTimer);
    $('btnLocate').classList.remove('attn');
    if (S.mode === 'preview') { fitRoute(S.options[S.selected] && S.options[S.selected].pts); return; }
    if (!S.pos) { startGeo(); toast('Standort wird gesucht …'); return; }
    S.follow = true;
    const here = anim.cur ? anim.cur.p : S.pos.lngLat;
    if (S.mode === 'nav') {
      map.easeTo({ center: here, bearing: anim.cur ? anim.cur.b : 0, pitch: S.navPitch, zoom: S.navZoom, padding: navPadding(), duration: 500 });
    } else {
      map.easeTo({ center: here, zoom: Math.max(map.getZoom(), 15), bearing: 0, pitch: 0, duration: 500 });
    }
  }

  /* =====================================================================
   * Standort
   * ===================================================================== */
  function startGeo() {
    if (S.watchId != null) return;
    if (!('geolocation' in navigator)) { notice('geo', 'Dieser Browser gibt keinen Standort frei.'); return; }
    S.watchId = navigator.geolocation.watchPosition(onGeo, onGeoError, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  }

  function onGeo(g) {
    const c = g.coords;
    const fix = {
      lngLat: [c.longitude, c.latitude],
      acc: c.accuracy || 0,
      speed: c.speed != null && isFinite(c.speed) ? Math.max(0, c.speed) : null,
      heading: c.heading != null && isFinite(c.heading) ? c.heading : null,
      ts: Date.now(),
    };
    const prev = S.gps;
    if (prev) {
      const dt = (fix.ts - prev.ts) / 1000;
      const d = C.haversine(prev.lngLat, fix.lngLat);
      // Liefert das Gerät kein Tempo, aus der Bewegung schätzen und etwas glätten.
      if (fix.speed == null) fix.speed = dt > 0.3 && dt < 10 ? 0.5 * (prev.speed || 0) + 0.5 * (d / dt) : prev.speed || 0;
      if (fix.heading == null) fix.heading = d > 4 ? C.bearing(prev.lngLat, fix.lngLat) : prev.heading;
    }
    if (fix.speed == null) fix.speed = 0;
    S.gps = fix;
    notice('geo', null);
    if (S.sim) return; // Simulation läuft: echte Position nicht einmischen
    onFix(fix);
  }

  function onGeoError(err) {
    if (err && err.code === 1) {
      notice('geo', 'Standortzugriff ist gesperrt. Bitte in den Browser-Einstellungen für diese Seite erlauben.');
      if (S.watchId != null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
    } else if (!S.gps) {
      notice('geo', 'Noch kein GPS-Signal. Am besten unter freiem Himmel versuchen.');
    }
  }

  function onFix(fix) {
    const first = !S.pos;
    S.pos = fix;
    puckEl.classList.remove('stale');
    if (S.gpsLost) { S.gpsLost = false; if (S.mode === 'nav') markChecked(); }
    if (S.statusStale === 'gps') S.statusStale = false;
    learnFromMap(fix);
    if (S.mode === 'nav') { navTick(fix); return; }
    moveTo(fix.lngLat, fix.heading || 0, first);
    if (first && S.mode === 'idle') {
      S.follow = true;
      map.jumpTo({ center: fix.lngLat, zoom: Math.max(map.getZoom(), 14) });
    }
    if (S.waitingForFix && S.mode === 'preview') { S.waitingForFix = false; planRoute(); }
  }

  // Alle 2 s, unabhängig vom GPS: Marke ausgrauen, wenn länger kein Fix kommt,
  // und den Verkehr auch dann prüfen, wenn das Auto steht (im Stau liefert das GPS oft nichts Neues).
  setInterval(() => {
    if (S.mode !== 'nav' || !S.pos) return;
    const now = Date.now();
    if (!S.sim && now - S.pos.ts > 8000 && !S.gpsLost) {
      S.gpsLost = true;
      puckEl.classList.add('stale');
      setStatus('Kein GPS-Signal', true, 'gps');
    }
    if (!S.busy && S.prog && S.offCount === 0 && now - S.lastCheck >= settings.recheckMin * 60000) recheck();
  }, 2000);

  /* =====================================================================
   * Suche
   * ===================================================================== */
  const ICON = {
    place: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 21s7-6.2 7-11.5A7 7 0 0 0 5 9.5C5 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.3"/></svg>',
    star: '<svg class="ico" viewBox="0 0 24 24"><path d="M12 3.6l2.6 5.3 5.8.8-4.2 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8-4.2-4.1 5.8-.8z"/></svg>',
    clock: '<svg class="ico" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
    soundOn: '<svg class="ico" viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M15.5 9a4.2 4.2 0 0 1 0 6M18 6.5a7.8 7.8 0 0 1 0 11"/></svg>',
    soundOff: '<svg class="ico" viewBox="0 0 24 24"><path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5z"/><path d="M16 9.5l5 5M21 9.5l-5 5"/></svg>',
  };

  const biasPoint = () => (S.pos ? S.pos.lngLat : map.getCenter().toArray());

  async function photonSearch(q, signal) {
    const c = biasPoint();
    const url = `${CFG.photon}/api/?q=${encodeURIComponent(q)}&limit=7&lang=de&lat=${c[1].toFixed(2)}&lon=${c[0].toFixed(2)}`;
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error('photon ' + r.status);
    const j = await r.json();
    return (j.features || []).filter((f) => f.geometry && f.geometry.type === 'Point').map((f) => placeFromPhoton(f));
  }

  function placeFromPhoton(f) {
    const p = f.properties || {};
    const street = [p.street, p.housenumber].filter(Boolean).join(' ');
    const town = p.city || p.town || p.village || p.locality || '';
    const name = p.name || street || town || 'Ort';
    const parts = [];
    if (street && street !== name) parts.push(street);
    const place = [p.postcode, town].filter(Boolean).join(' ');
    if (place && town !== name) parts.push(place); else if (p.postcode && town === name) parts.push(p.postcode);
    if (p.country && p.countrycode !== 'CH') parts.push(p.country);
    else if (p.state && p.state !== name && !place) parts.push(p.state);
    return { name, sub: parts.join(', '), lngLat: [f.geometry.coordinates[0], f.geometry.coordinates[1]] };
  }

  async function tomtomSearch(q, signal) {
    const c = biasPoint();
    const url = `${CFG.tomtom}/search/2/search/${encodeURIComponent(q)}.json?key=${encodeURIComponent(settings.key)}&limit=7&language=de-DE&typeahead=true&lat=${c[1].toFixed(2)}&lon=${c[0].toFixed(2)}`;
    const r = await fetch(url, { signal });
    if (!r.ok) throw new Error('tomtom search ' + r.status);
    const j = await r.json();
    return (j.results || []).filter((x) => x.position).map((x) => {
      const a = x.address || {};
      const name = (x.poi && x.poi.name) || a.freeformAddress || 'Ort';
      const sub = x.poi ? a.freeformAddress || '' : [a.countrySubdivision, a.country].filter(Boolean).join(', ');
      return { name, sub, lngLat: [x.position.lon, x.position.lat] };
    });
  }

  async function geocode(q, signal) {
    const coord = C.parseCoord(q);
    if (coord) return [{ name: 'Koordinaten', sub: coord[1].toFixed(5) + ', ' + coord[0].toFixed(5), lngLat: coord }];
    try {
      return await photonSearch(q, signal);
    } catch (e) {
      if (e.name === 'AbortError' || !settings.key) throw e;
      return await tomtomSearch(q, signal); // Ersatz, falls die Gratis-Suche nicht antwortet
    }
  }

  let searchSeq = 0, searchAbort = null, searchTimer = 0;

  function resultRow(place, icon) {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    const ic = document.createElement('span');
    ic.className = 'r-ico';
    ic.innerHTML = icon;
    const tx = document.createElement('span');
    tx.className = 'r-txt';
    const n = document.createElement('div');
    n.className = 'r-name';
    n.textContent = place.name;
    tx.appendChild(n);
    if (place.sub) {
      const s = document.createElement('div');
      s.className = 'r-sub';
      s.textContent = place.sub;
      tx.appendChild(s);
    }
    b.append(ic, tx);
    b.addEventListener('click', () => chooseDest(place));
    li.appendChild(b);
    return li;
  }

  function resultNote(text, cls) {
    const li = document.createElement('li');
    li.className = cls;
    li.textContent = text;
    return li;
  }

  function showSaved() {
    const ul = $('results');
    ul.replaceChildren();
    if (favs.length) { ul.appendChild(resultNote('Favoriten', 'r-head')); favs.forEach((p) => ul.appendChild(resultRow(p, ICON.star))); }
    const rec = recents.filter((r) => !favs.some((f) => samePlace(f, r)));
    if (rec.length) { ul.appendChild(resultNote('Zuletzt', 'r-head')); rec.forEach((p) => ul.appendChild(resultRow(p, ICON.clock))); }
    ul.hidden = !ul.children.length;
  }

  function showResults(items, err) {
    const ul = $('results');
    ul.replaceChildren();
    if (err) ul.appendChild(resultNote(err, 'r-empty'));
    else if (!items.length) ul.appendChild(resultNote('Nichts gefunden. Ort oder Adresse genauer eingeben.', 'r-empty'));
    else items.forEach((p) => ul.appendChild(resultRow(p, ICON.place)));
    ul.hidden = false;
  }

  async function runSearch(q) {
    const seq = ++searchSeq;
    if (searchAbort) searchAbort.abort();
    searchAbort = new AbortController();
    try {
      const items = await geocode(q, searchAbort.signal);
      if (seq === searchSeq) showResults(items);
    } catch (e) {
      if (e.name !== 'AbortError' && seq === searchSeq) showResults([], 'Suche gerade nicht erreichbar. Internetverbindung prüfen.');
    }
  }

  function closeResults() { $('results').hidden = true; }
  const samePlace = (a, b) => C.haversine(a.lngLat, b.lngLat) < 25;

  async function pickOnMap(lngLat) {
    if (navigator.vibrate) { try { navigator.vibrate(25); } catch { /* egal */ } }
    const place = { name: 'Markierter Ort', sub: lngLat[1].toFixed(5) + ', ' + lngLat[0].toFixed(5), lngLat };
    chooseDest(place);
    try {
      const r = await fetch(`${CFG.photon}/reverse?lat=${lngLat[1].toFixed(5)}&lon=${lngLat[0].toFixed(5)}&lang=de`);
      if (!r.ok) return;
      const j = await r.json();
      const f = j.features && j.features[0];
      if (!f || S.dest !== place) return;
      const named = placeFromPhoton(f);
      place.name = named.name; place.sub = named.sub;
      $('dName').textContent = place.name; $('dSub').textContent = place.sub;
    } catch { /* Name bleibt "Markierter Ort" */ }
  }

  /* =====================================================================
   * Routen (TomTom, mit Live-Verkehr)
   * ===================================================================== */
  class ApiError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  async function fetchRoutes(from, to, opt) {
    const o = Object.assign({ alts: 2, heading: null }, opt || {});
    if (!settings.key) throw new ApiError('nokey', 'Es fehlt noch der TomTom-Schlüssel für Routen mit Live-Verkehr.');
    const p = new URLSearchParams({
      key: settings.key,
      traffic: 'true',
      routeType: 'fastest',
      travelMode: 'car',
      maxAlternatives: String(o.alts),
      instructionsType: 'text',
      language: 'de-DE',
      sectionType: 'traffic',
      routeRepresentation: 'polyline',
      computeTravelTimeFor: 'all',
    });
    p.append('sectionType', 'speedLimit');   // gesetzliche Höchstgeschwindigkeit je Abschnitt
    if (settings.avoidTolls) p.append('avoid', 'tollRoads');
    if (settings.avoidMotorways) p.append('avoid', 'motorways');
    if (settings.avoidFerries) p.append('avoid', 'ferries');
    if (o.heading != null && isFinite(o.heading)) p.set('vehicleHeading', String(((Math.round(o.heading) % 360) + 360) % 360));
    const loc = (c) => c[1].toFixed(6) + ',' + c[0].toFixed(6);
    const url = `${CFG.tomtom}/routing/1/calculateRoute/${loc(from)}:${loc(to)}/json?${p}`;

    let res;
    try { res = await fetch(url); }
    catch { throw new ApiError('net', 'Keine Internetverbindung.'); }
    if (!res.ok) {
      let detail = '', code = '';
      try {
        const j = await res.json();
        const d = j.detailedError || j.error || {};
        detail = d.message || d.description || '';
        code = d.code || '';
      } catch { /* kein JSON */ }
      if (res.status === 403 || res.status === 401) throw new ApiError('key', 'TomTom lehnt den Schlüssel ab. In den Einstellungen prüfen.');
      if (res.status === 429) throw new ApiError('quota', 'Das Gratis-Kontingent bei TomTom ist aufgebraucht.');
      if (code === 'NO_ROUTE_FOUND') throw new ApiError('noroute', 'Dorthin gibt es keine befahrbare Route.');
      if (code === 'MAP_MATCHING_FAILURE') throw new ApiError('noroute', 'Start oder Ziel liegt nicht an einer Strasse.');
      throw new ApiError('other', detail ? 'TomTom meldet: ' + detail : 'Der Routendienst antwortet nicht (Fehler ' + res.status + ').');
    }
    const j = await res.json();
    const routes = (j.routes || []).map((r) => { try { return C.normalizeRoute(r); } catch { return null; } }).filter(Boolean);
    if (!routes.length) throw new ApiError('noroute', 'Dorthin gibt es keine befahrbare Route.');
    const best = routes[0];
    const rest = routes.slice(1).sort((a, b) => a.time - b.time);
    return [best, ...rest];
  }

  const drivingHeading = () => (S.pos && (S.pos.speed || 0) > 3 && S.pos.heading != null ? S.pos.heading : null);

  function chooseDest(place) {
    closeResults();
    $('q').blur();
    $('q').value = place.name;
    $('qClear').hidden = false;
    S.dest = place;
    S.options = []; S.selected = 0; S.userPicked = false;
    pin.setLngLat(place.lngLat).addTo(map);
    $('dName').textContent = place.name;
    $('dSub').textContent = place.sub || '';
    syncFavButton();
    setMode('preview');
    planRoute();
  }

  const KIND = {
    smart: { tag: 'Schleichweg', name: 'Schleichweg', busy: 'Route wird berechnet …', down: 'Der Routendienst antwortet gerade nicht.' },
    field: { tag: 'Feldweg', name: 'Feldweg-Modus', busy: 'Feldweg-Route wird berechnet …', down: 'Der Feldweg-Dienst antwortet gerade nicht.' },
    road: { tag: 'Strasse', name: 'Nach Karte', busy: 'Route wird berechnet …', down: 'Der Routendienst antwortet gerade nicht.' },
  };

  async function planRoute() {
    const seq = ++S.planSeq;
    const dest = S.dest;
    const mode = settings.routeMode;
    setStartEnabled(false);
    setSheetMini(false);
    $('routeList').replaceChildren();
    S.options = []; S.selected = 0; S.userPicked = false;
    S.fieldPending = false; S.roadErr = null;
    routeNote();
    redraw();

    let from = S.pos ? S.pos.lngLat : null;
    if (!from && settings.simulate) from = store.get('navi.view', CFG.startView).c; // Testmodus ohne GPS: ab Kartenmitte
    if (!from) {
      S.waitingForFix = true;
      routeMsg('Warte auf den Standort …');
      startGeo();
      map.easeTo({ center: dest.lngLat, zoom: Math.max(map.getZoom(), 13), duration: 500 });
      return;
    }
    // Ohne TomTom-Schlüssel und im Feldweg-Modus kommt die Route aus den Kartendaten (bis 40 km Luftlinie).
    const km = Math.round(CFG.fwMaxM / 1000);
    const inRange = fieldInRange(from, dest.lngLat);
    const md = inRange && (mode === 'field' || !settings.key);
    if (!settings.key && !md) {
      routeMsg('Ohne TomTom-Schlüssel rechnet die App nur bis ' + km + ' km Luftlinie.', false, 'Schlüssel eingeben', openSettings);
      map.easeTo({ center: dest.lngLat, zoom: Math.max(map.getZoom(), 13), duration: 500 });
      return;
    }
    routeMsg(md && !settings.key ? KIND[mode].busy : 'Route wird berechnet …');
    if (md) planField(seq, from, dest, mode);       // läuft nebenher, der Dienst braucht einige Sekunden
    if (!settings.key) return;
    try {
      const routes = await fetchRoutes(from, dest.lngLat, { heading: drivingHeading() });
      if (seq !== S.planSeq || S.mode !== 'preview' || S.dest !== dest) return;
      const fieldOpt = S.options.find((o) => o.field);
      const chosen = S.options[S.selected];
      S.options = fieldOpt ? [fieldOpt, ...routes] : routes;
      S.selected = S.userPicked && chosen ? Math.max(0, S.options.indexOf(chosen)) : 0;
      routeMsg(S.fieldPending ? 'Feldweg-Route wird gesucht …' : null);
      showOptions();
      refreshIncidents(false);
      if (mode === 'smart') searchFeldwegForPreview(seq, from, dest);
      else if (mode === 'field' && !inRange) toast('Feldweg-Modus nur bis ' + km + ' km Luftlinie – hier die schnellste Route', '', 6000);
      else if (mode === 'field' && !fieldOpt && !S.fieldPending) toast('Feldweg-Dienst antwortet nicht – nur die schnellste Route', '', 6000);
    } catch (e) {
      if (seq !== S.planSeq) return;
      if (S.options.some((o) => o.field)) { toast('Kein Vergleich mit der schnellsten Route: ' + shortErr(e), '', 6000); return; }
      if (S.fieldPending) { S.roadErr = e; routeMsg('Feldweg-Route wird berechnet …'); return; }
      // TomTom fällt aus: nach Karte rechnen, statt gar keine Route zu zeigen.
      if (mode !== 'field' && inRange && e.code !== 'noroute') { S.roadErr = e; routeMsg('Route wird nach Karte berechnet …'); planField(seq, from, dest, mode); return; }
      showRouteError(e);
    }
  }

  function showOptions() {
    renderOptions();
    redraw();
    fitRoute(S.options[S.selected].pts);
    setStartEnabled(true);
  }

  function showRouteError(e) {
    if (e && (e.code === 'key' || e.code === 'nokey')) routeMsg(e.message, true, 'Einstellungen öffnen', openSettings);
    else routeMsg((e && e.message) || 'Route konnte nicht berechnet werden.', true, 'Nochmals versuchen', planRoute);
  }

  /* Route aus den Kartendaten (ohne TomTom): reicht bis 40 km Luftlinie, weil der Dienst langsam ist. */
  function fieldInRange(from, to) {
    const d = C.haversine(from, to);
    return d >= CFG.fieldMinM && d <= CFG.fwMaxM;
  }

  function planField(seq, from, dest, kind) {
    S.fieldPending = true;
    const live = () => seq === S.planSeq && S.mode === 'preview' && S.dest === dest;
    fieldRoute(from, dest.lngLat, drivingHeading(), kind)
      .then((r) => {
        if (!live()) return;
        S.fieldPending = false;
        const chosen = S.options[S.selected];
        S.options = [r, ...S.options.filter((o) => !o.field)];
        S.selected = S.userPicked && chosen ? Math.max(0, S.options.indexOf(chosen)) : 0;
        routeMsg(null);
        showOptions();
        if (S.roadErr && settings.key) toast((kind === 'field' ? 'Kein Vergleich mit der schnellsten Route: ' : 'Ohne Live-Verkehr: ') + shortErr(S.roadErr), '', 6000);
      })
      .catch(() => {
        if (!live()) return;
        S.fieldPending = false;
        if (S.options.length) { routeMsg(null); toast('Feldweg-Dienst antwortet nicht – nur die schnellste Route', '', 6000); }
        else if (S.roadErr) showRouteError(S.roadErr);
        else if (!settings.key) routeMsg(KIND[kind].down, true, 'Nochmals versuchen', planRoute);
        // sonst läuft die TomTom-Abfrage noch und meldet sich selbst
      });
  }

  /* Hinweis unter der Routenliste, wenn die gewählte Route ohne Live-Verkehr gerechnet ist */
  function routeNote() {
    const el = $('routeNote');
    const r = S.options[S.selected];
    el.replaceChildren();
    el.hidden = !(r && r.field);
    if (el.hidden) return;
    el.append('Nach Karte gerechnet, ohne Live-Verkehr. ');
    if (!settings.key) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = 'Live-Verkehr einrichten';
      b.addEventListener('click', openSettings);
      el.append(b);
    }
  }

  function syncModeSeg() {
    for (const b of $('modeSeg').children) b.setAttribute('aria-checked', String(b.dataset.mode === settings.routeMode));
  }

  function setRouteMode(mode) {
    if (!KIND[mode] || mode === settings.routeMode) return;
    settings.routeMode = mode;
    saveSettings();
    syncModeSeg();
    if (S.mode === 'preview' && S.dest) planRoute();
  }

  function routeMsg(text, isErr, btnLabel, btnFn) {
    const el = $('routeMsg');
    el.replaceChildren();
    el.hidden = !text;
    el.className = 'route-msg' + (isErr ? ' err' : '');
    if (!text) { syncPeek(); return; }
    el.append(text);
    syncPeek();
    if (isErr) setSheetMini(false);        // Fehler und Nachfragen brauchen die ganze Routenwahl
    if (btnLabel) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ghost'; b.textContent = btnLabel;
      b.addEventListener('click', btnFn);
      el.append(document.createElement('br'), b);
    }
  }

  function renderOptions() {
    const list = $('routeList');
    list.replaceChildren();
    const best = S.options.reduce((a, b) => (b.time < a.time ? b : a), S.options[0]);
    const fastestRoad = S.options.find((o) => !o.field);
    const el = (cls, text) => { const x = document.createElement('span'); if (cls) x.className = cls; if (text != null) x.textContent = text; return x; };
    S.options.forEach((r, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'route';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(i === S.selected));
      const slower = r.time - best.time;
      const side = el('rt-side');
      if (r.field) {
        if (slower >= 60) side.append(el('rt-plus', '+' + C.fmtDur(slower)));
        side.append(el('rt-tag ' + r.kind, KIND[r.kind].tag));
      } else if (r === fastestRoad && slower < 60) {
        side.append(el('rt-tag fast', 'Schnellste'));
      } else {
        side.append(el('rt-tag slow', '+' + C.fmtDur(Math.max(60, slower))));
      }
      const meta = el('rt-meta');
      meta.append(el('', C.fmtDist(r.length)), el('', 'an ' + C.fmtClock(new Date(Date.now() + r.time * 1000))));
      const info = el('rt-info');
      const fwLen = C.trackLength(r);
      if (fwLen >= 100) info.append(el('fw', C.fmtDist(fwLen) + ' Feldweg'));
      if (r.field) {
        if (r.kind === 'field') {
          if (fwLen < 100) info.append(el('vil', 'kein Feldweg möglich'));
          info.append(el('vil', r.village >= 100 ? C.fmtDist(r.village) + ' innerorts' : 'kein Dorf'));
        }
      } else if (r.delay >= 60) {
        const worst = r.jams.slice().sort((x, y) => y.delay - x.delay)[0];
        info.append(el('jam', '+' + C.fmtDur(r.delay) + ' ' + (worst && worst.cause ? worst.cause : 'Stau')));
      } else {
        info.append(el('free', 'freie Fahrt'));
      }
      b.append(el('rt-time', C.fmtDur(r.time)), side, meta, info);
      b.addEventListener('click', () => { S.userPicked = true; selectOption(i); });
      list.appendChild(b);
    });
    routeNote();
    showSelectedCard();
    syncPeek();
  }

  /* Die gewählte Karte in den sichtbaren Teil der Reihe holen (bei mehr als drei Routen wird seitlich gewischt) */
  function showSelectedCard() {
    const list = $('routeList'), card = list.children[S.selected];
    if (!card) return;
    const l = card.offsetLeft - list.offsetLeft, r = l + card.offsetWidth;
    if (l - 14 < list.scrollLeft) list.scrollLeft = Math.max(0, l - 14);
    else if (r + 14 > list.scrollLeft + list.clientWidth) list.scrollLeft = r + 14 - list.clientWidth;
  }

  /* ---------- Routenwahl einklappen ----------
     Nach unten wischen (oder auf den Griff tippen) lässt nur eine Zeile mit Fahrzeit und Start stehen:
     Die Karte zeigt dann alle Routen, eine andere wählt man durch Antippen der Linie. Nach oben wischen holt die Auswahl zurück. */
  function setStartEnabled(on) {
    $('btnStart').disabled = !on;
    $('pkStart').disabled = !on;
  }

  function syncPeek() {
    const r = S.options[S.selected];
    const msg = $('routeMsg');
    $('pkTime').textContent = r ? C.fmtDur(r.time) : (S.dest ? S.dest.name : '');
    $('pkMeta').textContent = r
      ? C.fmtDist(r.length) + ' · Ankunft ' + C.fmtClock(new Date(Date.now() + r.time * 1000)) + (C.trackLength(r) >= 100 ? ' · ' + C.fmtDist(C.trackLength(r)) + ' Feldweg' : '')
      : (msg.hidden ? '' : msg.firstChild ? msg.firstChild.textContent : '');
  }

  function setSheetMini(mini) {
    mini = !!mini && S.mode === 'preview' && !sidePanel.matches;
    if (mini === S.sheetMini) return;
    S.sheetMini = mini;
    $('sheet').classList.toggle('mini', mini);
    $('peek').hidden = !mini;
    $('sheetBody').hidden = mini;
    $('sheetGrip').setAttribute('aria-expanded', String(!mini));
    $('sheetGrip').setAttribute('aria-label', mini ? 'Routenwahl aufklappen' : 'Routenwahl einklappen');
    syncPeek();
    if (!mini) showSelectedCard();
    layout();
    const r = S.options[S.selected];
    if (r && S.mode === 'preview') fitRoute(r.pts);        // die freie Kartenfläche ist jetzt grösser oder kleiner
  }

  function bindSheetDrag() {
    const sheet = $('sheet');
    let d = null, swipedAt = 0;
    sheet.addEventListener('pointerdown', (e) => {
      if (sidePanel.matches || (e.pointerType === 'mouse' && e.button !== 0)) return;
      d = { id: e.pointerId, x: e.clientX, y: e.clientY, moved: false };
    });
    sheet.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      if (!d.moved) {
        if (Math.abs(dy) < 10 || Math.abs(dy) < Math.abs(dx) * 1.2) return;     // noch kein Wisch nach oben oder unten
        d.moved = true;
        try { sheet.setPointerCapture(d.id); } catch { /* geht auch ohne */ }
        sheet.classList.add('dragging');
      }
      // dem Finger folgen: aufgeklappt nach unten, eingeklappt ein kleines Stück nach oben
      sheet.style.transform = 'translateY(' + (S.sheetMini ? Math.max(-18, Math.min(0, dy * 0.3)) : Math.max(0, dy)) + 'px)';
    });
    const end = (e) => {
      if (!d || e.pointerId !== d.id) return;
      const dy = e.clientY - d.y, moved = d.moved;
      d = null;
      sheet.classList.remove('dragging');
      sheet.style.transform = '';
      if (!moved) return;
      swipedAt = performance.now();
      if (e.type === 'pointercancel') return;
      if (!S.sheetMini && dy > 44) setSheetMini(true);
      else if (S.sheetMini && dy < -24) setSheetMini(false);
    };
    sheet.addEventListener('pointerup', end);
    sheet.addEventListener('pointercancel', end);
    // nach einem Wisch keinen Knopf auslösen
    sheet.addEventListener('click', (e) => { if (performance.now() - swipedAt < 350) { e.stopPropagation(); e.preventDefault(); } }, true);
    $('sheetGrip').addEventListener('click', () => setSheetMini(!S.sheetMini));
    $('pkOpen').addEventListener('click', () => setSheetMini(false));
    $('pkStart').addEventListener('click', startNav);
    sidePanel.addEventListener('change', () => { setSheetMini(false); layout(); });
  }

  function selectOption(i) {
    if (!S.options[i]) return;
    S.selected = i;
    [...$('routeList').children].forEach((el, k) => el.setAttribute('aria-checked', String(k === i)));
    routeNote();
    showSelectedCard();
    syncPeek();
    redraw();
  }

  /* =====================================================================
   * Fahrt
   * ===================================================================== */
  function startNav() {
    const r = S.options[S.selected];
    if (!r) return;
    S.route = r;
    S.prog = null;
    S.offCount = 0; S.rerouteN = 0; S.rerouteAfter = 0;
    S.ann.clear();
    S.lastCheck = Date.now();
    S.busy = false;
    S.follow = true;
    S.navZoom = 16.6;
    S.navPitch = navPitchTarget(false);
    S.turn = null; S.turnKey = '';
    S.trackRun = null;
    S.evAnn.clear();
    S.limitNow = null; S.overSince = 0; S.overWarned = false;
    primeAudio();
    if (!S.lastFw) S.lastFw = Date.now();
    rememberRecent(S.dest);
    setMode('nav');
    S.checkedAt = new Date();
    markChecked();
    wakeOn();
    if (C.trackLength(r) >= 100) toast('Fahrverbote vor Ort gelten, auch wenn sie in der Karte fehlen', '', 7000);
    const first = C.nextInstruction(r, 0);
    speak('Los gehts.' + (first && !C.isArrival(first.ins) && first.ins.msg && first.dist < 400 ? ' ' + first.ins.msg : ''), true);
    if (settings.simulate) startSim();
    else if (S.pos) navTick(S.pos);
    else { startGeo(); setStatus('Warte auf GPS …', true, 'gps'); }
  }

  function stopNav(silent) {
    stopSim();
    wakeOff();
    clearTimeout(S.refollowTimer);
    if (!silent && 'speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch { /* egal */ } }
    S.route = null; S.prog = null; S.options = []; S.dest = null;
    S.gpsLost = false;
    S.trackRun = null; S.lastFw = 0;
    S.pos = S.gps;
    pin.remove();
    $('q').value = ''; $('qClear').hidden = true;
    setMode('idle');
    S.follow = !!S.pos;
    $('btnLocate').classList.remove('attn');
    if (S.pos) {
      anim.cur = null;
      moveTo(S.pos.lngLat, 0, true);
      map.easeTo({ center: S.pos.lngLat, zoom: 15, bearing: 0, pitch: 0, duration: 600 });
    } else {
      puck.remove(); puckOn = false;
      anim.cur = null; anim.to = null;
      map.easeTo({ bearing: 0, pitch: 0, duration: 600 });
    }
  }

  function closePreview() {
    S.planSeq++;
    S.options = []; S.dest = null; S.waitingForFix = false;
    pin.remove();
    $('q').value = ''; $('qClear').hidden = true;
    setMode('idle');
  }

  function arrive() {
    const name = S.dest ? S.dest.name : '';
    speak('Sie haben Ihr Ziel erreicht.', true);
    stopNav(true);
    toast('Ziel erreicht' + (name ? ': ' + name : ''), 'good', 6000);
  }

  function navTick(fix) {
    const r = S.route;
    if (!r) return;
    const now = Date.now();
    const speed = fix.speed || 0;
    const loc = C.locate(r, fix.lngLat, S.prog ? S.prog.idx : 0, CFG.offRouteM);
    const tol = Math.max(CFG.offRouteM, Math.min(fix.acc || 0, 100));
    const on = !!loc && loc.dist <= tol;

    if (on) {
      S.offCount = 0; S.rerouteN = 0;
      if (!S.prog || loc.along >= S.prog.along - 30) S.prog = loc;
    } else {
      S.offCount++;
    }

    // Anzeige: auf der Route an der Linie entlang, sonst die rohe GPS-Position.
    // Die Marke gleitet in der nächsten Sekunde dorthin, wo das Auto dann sein wird –
    // so hinkt sie dem echten Standort nicht hinterher.
    if (on && S.prog) {
      const ahead = C.pointAt(r, S.prog.along + Math.min(speed, 45));
      moveTo(ahead.point, ahead.bearing);
    } else {
      moveTo(fix.lngLat, fix.heading != null ? fix.heading : S.prog ? S.prog.bearing : 0);
    }

    const kmh = speed * 3.6;
    // Kamera: je schneller, desto weiter weg; kurz vor dem Abbiegen näher heran und etwas steiler von oben.
    const nxt = S.prog ? C.nextInstruction(r, S.prog.along) : null;
    const near = !!nxt && nxt.dist < 180 && !C.isArrival(nxt.ins);
    const zTarget = Math.min(17.6, (kmh <= 30 ? 17.2 : kmh >= 130 ? 15.3 : 17.2 - ((kmh - 30) / 100) * 1.9) + (near ? 0.4 : 0));
    S.navZoom += (zTarget - S.navZoom) * 0.12;
    S.navPitch += (navPitchTarget(near) - S.navPitch) * 0.15;
    if (settings.mapStyle === 'sat') checkSatCoverage(fix.lngLat);
    $('spVal').textContent = String(Math.round(kmh));
    const here = S.prog ? S.prog.along : 0;
    updateSpeedLimit(on ? C.limitAt(r, here) : null, kmh, now);
    if (on) {
      announceEvents(here);
      if (!S.statusStale) markChecked();
    }

    updateGuidance(speed, on);
    learnOnRoute(fix, on);

    const along = S.prog ? S.prog.along : 0;
    if ((on && C.remainingDist(r, along) <= CFG.arriveM) || C.haversine(fix.lngLat, S.dest.lngLat) <= CFG.arriveM) { arrive(); return; }

    if (!on && S.offCount >= 3 && now >= S.rerouteAfter && !S.busy) { reroute(); return; }
    if (on && !S.busy && now - S.lastCheck >= settings.recheckMin * 60000) recheck();
  }

  function bannerText(ins) {
    if (C.isArrival(ins)) return S.dest ? S.dest.name : 'Ziel';
    const parts = [];
    const k = C.maneuverKind(ins);
    if (k.type === 'roundabout' && k.exit) parts.push(k.exit + '. Ausfahrt');
    if (ins.exit) parts.push('Ausfahrt ' + ins.exit);
    const road = ins.roadNumbers.length ? ins.roadNumbers.slice(0, 2).join(' / ') : '';
    const name = ins.signpost || ins.street || road;
    if (name) parts.push(name);
    if (parts.length) return parts.join(' · ');
    return ins.msg || 'Weiter geradeaus';
  }

  function iconSvg(kind) {
    const open = '<svg viewBox="0 0 48 48" fill="none" stroke="currentColor" stroke-width="5" stroke-linecap="round" stroke-linejoin="round">';
    if (kind.type === 'arrive') return open + '<path d="M15 43V7"/><path d="M15 9h20l-5 6.5 5 6.5H15z" fill="currentColor" stroke-width="3"/></svg>';
    if (kind.type === 'uturn') return open + '<path d="M33 43V19a9.5 9.5 0 0 0-19 0v12"/><path d="M6 24l8 9 8-9"/></svg>';
    if (kind.type === 'roundabout') {
      const n = kind.exit ? '<text x="24" y="29" text-anchor="middle" font-size="14" font-weight="800" fill="currentColor" stroke="none" font-family="system-ui,sans-serif">' + Number(kind.exit) + '</text>' : '';
      const turn = kind.dir === 180 ? 150 : kind.dir || 0; // Ausfahrtspfeil um den Kreis drehen
      return open + '<circle cx="24" cy="24" r="10.5" stroke-width="4"/><path d="M24 45V35" stroke-width="4"/><g transform="rotate(' + turn + ' 24 24)" stroke-width="4"><path d="M24 13V4"/><path d="M19 8.5l5-5 5 5"/></g>' + n + '</svg>';
    }
    const a = (kind.angle * Math.PI) / 180;
    const bend = kind.angle === 0 ? null : [24, 27];
    const tip = kind.angle === 0 ? [24, 7] : [24 + 17 * Math.sin(a), 27 - 17 * Math.cos(a)];
    const head = (off) => [tip[0] - 11 * Math.sin(a + off), tip[1] + 11 * Math.cos(a + off)];
    const h1 = head(0.62), h2 = head(-0.62);
    const f = (p) => p[0].toFixed(1) + ' ' + p[1].toFixed(1);
    const stem = bend ? 'M24 44V' + bend[1] + 'L' + f(tip) : 'M24 44V' + tip[1];
    return open + '<path d="' + stem + '"/><path d="M' + f(h1) + 'L' + f(tip) + 'L' + f(h2) + '"/></svg>';
  }

  let lastIconKey = '';
  function updateGuidance(speed, on) {
    const r = S.route;
    const along = S.prog ? S.prog.along : 0;
    const restT = C.remainingTime(r, along);
    $('nbEta').textContent = C.fmtClock(new Date(Date.now() + restT * 1000));
    $('nbRest').textContent = C.fmtDur(restT) + ' · ' + C.fmtDist(C.remainingDist(r, along));

    const nx = C.nextInstruction(r, along);
    // Der Hinweis ist ein Wegweiser: Blau = Strasse, Grün = Autobahn, Gelb = Feldweg.
    const cls = signClass(nx ? nx.ins : null);
    $('banner').classList.toggle('track', cls === 'track');
    $('banner').classList.toggle('motorway', cls === 'motorway');
    // Abbiegepfeil auf der Karte
    const tkey = nx && !C.isArrival(nx.ins) ? Math.round(nx.ins.off) + '|' + Math.round(r.length) : '';
    if (tkey !== S.turnKey) {
      S.turnKey = tkey;
      S.turn = tkey ? C.turnArrow(r, nx.ins.off, 40, nx.ins.junction === 'ROUNDABOUT' ? 70 : 45) : null;
      drawTurn();
    }
    if (!nx) {
      $('bnDist').textContent = C.fmtDist(C.remainingDist(r, along));
      $('bnText').textContent = S.dest ? S.dest.name : 'Ziel';
      setIcon({ type: 'arrive' });
      $('bnThen').hidden = true;
      return;
    }
    $('bnDist').textContent = C.fmtDist(nx.dist);
    $('bnText').textContent = bannerText(nx.ins);
    setIcon(C.maneuverKind(nx.ins));

    const then = nx.then;
    if (then && !C.isArrival(nx.ins) && then.off - nx.ins.off < 300) {
      $('bnThen').textContent = 'Danach: ' + (C.isArrival(then) ? 'Ziel' : then.msg || bannerText(then));
      $('bnThen').hidden = false;
    } else {
      $('bnThen').hidden = true;
    }

    if (!on) return;
    const key = nx.ins.maneuver + '@' + (nx.ins.point ? nx.ins.point[1].toFixed(4) + ',' + nx.ins.point[0].toFixed(4) : Math.round(nx.ins.off));
    let st = S.ann.get(key);
    if (!st) { if (S.ann.size > 300) S.ann.clear(); st = { last: Infinity, now: false }; S.ann.set(key, st); }
    const a = C.pickAnnouncement(nx.dist, speed, st);
    if (a) {
      const text = C.announcementText(nx.ins, nx.dist, a.stage);
      if (text) speak(text, a.stage === 'now');
    }
  }

  function signClass(ins) {
    if (!ins || C.isArrival(ins)) return 'road';
    if (ins.street === 'Feldweg' || / auf den Feldweg$/.test(ins.msg || '')) return 'track';
    if (/MOTORWAY|FREEWAY|HIGHWAY/.test(ins.maneuver || '') || (ins.roadNumbers || []).some((x) => /^A\s?\d/.test(x))) return 'motorway';
    return 'road';
  }

  function setIcon(kind) {
    const key = JSON.stringify(kind);
    if (key === lastIconKey) return;
    lastIconKey = key;
    $('bnIcon').innerHTML = iconSvg(kind);
  }

  function adopt(route) {
    S.route = route;
    S.prog = S.pos ? C.locate(route, S.pos.lngLat, 0, CFG.offRouteM) : null;
    if (S.prog && S.prog.dist > 120) S.prog = null;
    S.offCount = 0;
    S.turnKey = '';
    redraw();
    updateGuidance(S.pos ? S.pos.speed || 0 : 0, false);
  }

  /* Von der Route abgekommen: sofort neu rechnen. */
  async function reroute() {
    S.busy = true;
    S.rerouteN++;
    S.rerouteAfter = Date.now() + Math.min(60000, 8000 * 2 ** (S.rerouteN - 1));
    setStatus('Route wird neu berechnet …', true);
    if (S.rerouteN === 1) speak('Route wird neu berechnet.', true);
    try {
      let next = null;
      if (S.route.field && fieldInRange(S.pos.lngLat, S.dest.lngLat)) {
        // Eine Route nach Karte bleibt bei ihrer Art (Schleichweg, Feldweg, Strasse). Der Dienst braucht einige Sekunden; das Auto fährt inzwischen weiter.
        const kind = S.route.kind || 'smart';
        try { next = await fieldRoute(S.pos.lngLat, S.dest.lngLat, drivingHeading(), kind); } catch { next = null; }
        if (S.mode !== 'nav') return;
        if (next) {
          const loc = C.locate(next, S.pos.lngLat, 0, CFG.offRouteM);
          if (loc && loc.dist <= Math.max(CFG.offRouteM, 60)) next = C.trimStart(next, loc.along);
          else if (S.rerouteN < 3) { S.rerouteAfter = Date.now() + 1500; if (S.offCount === 0) markChecked(); return; }   // schon woanders: gleich nochmals
          else next = null;
        }
        if (!next && !settings.key) { setStatus(kind === 'field' ? 'Feldweg-Dienst antwortet nicht' : 'Routendienst antwortet nicht', true); return; }
        if (!next) toast((kind === 'field' ? 'Feldweg-Dienst' : 'Routendienst') + ' antwortet nicht – weiter auf der schnellsten Route', '', 6000);
      }
      if (!next) {
        const routes = await fetchRoutes(S.pos.lngLat, S.dest.lngLat, { heading: drivingHeading(), alts: 0 });
        if (S.mode !== 'nav') return;
        next = routes[0];
      }
      adopt(next);
      S.lastCheck = Date.now();
      S.checkedAt = new Date();
      markChecked();
    } catch (e) {
      if (S.mode === 'nav') setStatus(shortErr(e), true);
    } finally {
      S.busy = false;
    }
  }

  /* Regelmässige Verkehrsprüfung: gibt es inzwischen eine schnellere Strecke? */
  function gainText(gain) {
    const sec = Math.round(gain / 10) * 10, min = Math.round(gain / 60);
    return gain >= 90
      ? { shown: C.fmtDur(gain), said: min === 1 ? 'eine Minute' : min + ' Minuten' }
      : { shown: sec + ' s', said: sec + ' Sekunden' };
  }

  async function recheck(manual) {
    if (S.busy || S.mode !== 'nav' || !S.pos) return;
    if (S.route.field) {                 // nach Karte gerechnet: ohne Live-Verkehr gibt es nichts zu vergleichen
      S.lastCheck = Date.now();
      if (manual) toast(S.route.kind === 'field' ? 'Im Feldweg-Modus bleibt die Route, wie sie ist' : 'Ohne Live-Verkehr bleibt die Route, wie sie ist');
      refreshIncidents(false);
      return;
    }
    const along = S.prog ? S.prog.along : 0;
    const tracks = S.route.tracks || [];
    // Kurz vor und auf einem Feldweg wird nicht umgeplant; gleich danach wieder.
    if (tracks.some((t) => along >= t.offFrom - 60 && along <= t.offTo)) {
      S.lastCheck = Date.now() - settings.recheckMin * 60000 + 20000;
      if (manual) toast('Auf dem Feldweg wird nicht umgeplant');
      return;
    }
    S.busy = true;
    S.lastCheck = Date.now();
    try {
      const from = S.prog ? S.prog.point : S.pos.lngLat;
      const moving = (S.pos.speed || 0) > 3;
      const heading = moving ? (S.prog ? S.prog.bearing : S.pos.heading) : null;
      const jobs = [fetchRoutes(from, S.dest.lngLat, { heading, alts: 2 })];
      // Läuft die Fahrt über Feldwege, deren Strassen-Etappen mit frischem Verkehr neu rechnen.
      const fw = S.route.fw;
      const ahead = tracks.filter((t) => t.offFrom > along);
      if (fw && ahead.length) jobs.push(feldwegHybrid(from, S.dest.lngLat, heading, fw.br, fw.secs.slice(fw.secs.length - ahead.length)));
      const res = await Promise.all(jobs);
      if (S.mode !== 'nav') return;
      let fresh = res[0];
      if (res[1]) fresh = [...fresh, res[1]].sort((x, y) => x.time - y.time);
      // Wechseln, sobald die neue Strecke um die eingestellte Zeit schneller ist (Standard: 30 Sekunden).
      const d = C.decide(S.route, S.prog, fresh, S.pos.speed || 0, { minGainSec: settings.minGainSec, minGainRel: 0 });
      if (d.action === 'switch') {
        adopt(d.route);
        if (d.gain >= 20 && !d.estimated) {
          const g = gainText(d.gain);
          toast('Schnellere Route gefunden · spart ' + g.shown, 'good', 7000);
          speak('Neue schnellere Route. Sie sparen etwa ' + g.said + '.', true);
        } else {
          toast('Route an den Verkehr angepasst', 'good', 6000);
          speak('Die Route wurde an den Verkehr angepasst.', true);
        }
      } else if (d.action === 'refresh') {
        adopt(d.route);
        if (manual) toast('Du bist auf der schnellsten Route');
      } else if (manual) {
        toast('Du bist auf der schnellsten Route');
      }
      S.checkedAt = new Date();
      markChecked();
      refreshIncidents(false);
      maybeSearchFeldweg();
    } catch (e) {
      if (S.mode === 'nav') {
        setStatus('Verkehr nicht aktualisiert: ' + shortErr(e), true);
        S.lastCheck = Date.now() - settings.recheckMin * 60000 + 30000; // in 30 s nochmals
      }
    } finally {
      S.busy = false;
    }
  }

  /* =====================================================================
   * Feldwege
   * TomTom kennt den Live-Verkehr, rechnet aber nicht mit meinem Tempo auf Feldwegen.
   * Darum sucht ein zweiter Dienst (BRouter, OpenStreetMap-Daten) eine Strecke, die Feldwege
   * mit meinem gelernten Tempo nutzen darf. Die Strassen-Etappen davor, dazwischen und danach
   * rechnet wieder TomTom mit Verkehr. Erst die Summe entscheidet, ob der Feldweg wirklich schneller ist.
   * ===================================================================== */
  const trackSpeeds = () => ({ paved: settings.trackPavedKmh, unpaved: settings.trackUnpavedKmh });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function fetchT(url, init, ms) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), ms);
    try { return await fetch(url, Object.assign({ signal: ac.signal }, init || {})); }
    finally { clearTimeout(timer); }
  }

  /* Welche Rechnung der Kartendaten-Dienst machen soll: Feldweg-Modus (Stärke) oder nicht, Feldwege erlaubt?,
     und wie grosszügig Feldwege für die Suche gerechnet werden. Ohne kind: Suche nach Abkürzungen (mit TomTom). */
  function variantFor(kind) {
    if (kind === 'field') { const f = CFG.field[settings.fieldStrength] || CFG.field.strong; return { field: f, offroad: true, optimism: f.optimism }; }
    if (kind === 'road') return { field: null, offroad: false, optimism: 1 };
    if (kind === 'smart') return { field: null, offroad: true, optimism: CFG.smartOptimism };
    return { field: null, offroad: true, optimism: CFG.fwOptimism };
  }

  /* Das Profil mit meinen Tempi beim Dienst hinterlegen (hält dort nur eine Weile, darum merken und erneuern). */
  async function fwProfileId(v, force) {
    const step = (x) => Math.max(10, Math.min(100, Math.round((x * v.optimism) / 5) * 5));
    const pv = step(settings.trackPavedKmh), up = step(settings.trackUnpavedKmh);
    const key = [pv, up, v.field ? 'feld' + v.field.village + '/' + v.field.main : 'schnell', v.offroad ? 'fw' : 'str', settings.avoidTolls ? 'maut' : '', settings.avoidMotorways ? 'ab' : '', 3].join('|');
    const all = store.get('navi.fwProfiles', {});
    const known = all[key];
    if (!force && known && Date.now() - known.ts < 6 * 3600e3) return known.id;
    const yes = (b) => (b ? 'true' : 'false');
    const text = String(window.NAVI_FW_PROFILE || '')
      .replace('__PAVED__', String(pv)).replace('__UNPAVED__', String(up))
      .replace('__FIELD__', yes(v.field)).replace('__VILLAGE__', String(v.field ? v.field.village : 0)).replace('__MAIN__', String(v.field ? v.field.main : 1))
      .replace('__OFFROAD__', yes(v.offroad))
      .replace('__AVOIDTOLL__', yes(settings.avoidTolls)).replace('__AVOIDMW__', yes(settings.avoidMotorways));
    if (!text) throw new Error('Feldweg-Profil fehlt');
    const r = await fetchT(CFG.brouter + '/brouter/profile', { method: 'POST', body: text }, 40000);
    const j = await r.json();
    if (!j || !j.profileid || j.error) throw new Error('Feldweg-Profil abgelehnt');
    const keep = {};
    for (const k of Object.keys(all)) if (Date.now() - all[k].ts < 6 * 3600e3) keep[k] = all[k];
    keep[key] = { id: j.profileid, ts: Date.now() };
    store.set('navi.fwProfiles', keep);
    return j.profileid;
  }

  /* Ganze Route aus den Kartendaten, mit meinen Feldweg-Tempi gerechnet. kind: 'smart' | 'field' | 'road' */
  async function fieldRoute(from, to, heading, kind) {
    const k = KIND[kind] ? kind : 'smart';
    const br = await brouterRoute(from, to, variantFor(k), heading);
    const r = C.buildFieldRoute(br, trackSpeeds());
    if (!r) throw new Error('Route leer');
    r.kind = k;
    return r;
  }

  async function brouterRoute(from, to, variant, heading) {
    const ll = (c) => c[0].toFixed(6) + ',' + c[1].toFixed(6);
    const dir = heading != null && isFinite(heading) ? '&heading=' + (((Math.round(heading) % 360) + 360) % 360) : '';
    let last = '';
    // Der Dienst ist gratis und oft überlastet: Profil hochladen und Route holen je einmal wiederholen.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(2500);
      try {
        const id = await fwProfileId(variant || variantFor(), attempt > 0);
        const url = `${CFG.brouter}/brouter?lonlats=${ll(from)}%7C${ll(to)}&profile=${encodeURIComponent(id)}&alternativeidx=0&format=geojson&timode=2${dir}`;
        const r = await fetchT(url, null, 40000);
        last = await r.text();
        return C.parseBrouter(JSON.parse(last));
      } catch (e) { if (!last) last = (e && e.message) || 'keine Antwort'; }
    }
    throw new Error('Feldweg-Dienst antwortet nicht brauchbar: ' + String(last).slice(0, 80));
  }

  /* Strassen-Etappen bei TomTom holen und mit den Feldweg-Abschnitten zu einer Route zusammensetzen. */
  async function feldwegHybrid(from, to, heading, br, secs) {
    if (!secs.length) return null;
    if (C.haversine(from, br.pts[secs[0].from]) < 40) return null;                    // wir stehen schon an der Einfahrt
    if (C.haversine(br.pts[secs[secs.length - 1].to], to) < 40) return null;          // Ziel liegt auf dem Feldweg
    const stops = [from];
    for (const sec of secs) { stops.push(br.pts[sec.from]); stops.push(br.pts[sec.to]); }
    stops.push(to);
    const jobs = [];
    for (let i = 0; i < stops.length; i += 2) jobs.push(fetchRoutes(stops[i], stops[i + 1], { alts: 0, heading: i === 0 ? heading : null }));
    const legs = (await Promise.all(jobs)).map((r) => r[0]);
    const h = C.buildHybrid(br, secs, legs, trackSpeeds());
    if (h) h.fw = { br, secs };
    return h;
  }

  async function feldwegSearch(from, to, heading) {
    if (settings.routeMode !== 'smart' || !settings.key) return null;
    const d = C.haversine(from, to);
    if (d < CFG.fwMinM || d > CFG.fwMaxM) return null;
    const br = await brouterRoute(from, to, variantFor());
    let secs = br.sections;
    if (!secs.length) return null;
    if (secs.length > 3) {                         // höchstens die drei längsten Feldwege (jeder kostet eine TomTom-Abfrage)
      const keep = secs.slice().sort((x, y) => y.length - x.length).slice(0, 3);
      secs = secs.filter((x) => keep.includes(x));
    }
    return feldwegHybrid(from, to, heading, br, secs);
  }

  function searchFeldwegForPreview(seq, from, dest) {
    if (settings.routeMode !== 'smart') return;
    const d = C.haversine(from, dest.lngLat);
    if (d < CFG.fwMinM || d > CFG.fwMaxM) return;
    routeMsg('Feldweg-Abkürzung wird gesucht …');
    S.fwJobs++;
    S.lastFw = Date.now();
    feldwegSearch(from, dest.lngLat, drivingHeading())
      .then((h) => {
        if (S.dest !== dest) return;
        if (S.mode === 'nav') { if (h) considerCandidate(h); return; }   // inzwischen losgefahren
        if (S.mode !== 'preview' || seq !== S.planSeq) return;
        routeMsg(null);
        if (!h || !S.options.length) return;
        if (S.options[0].time - h.time < settings.minGainSec) return;    // lohnt sich nicht
        const chosen = S.options[S.selected];
        S.options = [...S.options, h].sort((x, y) => x.time - y.time);
        S.selected = S.userPicked ? Math.max(0, S.options.indexOf(chosen)) : 0;
        renderOptions();
        redraw();
        fitRoute(S.options[S.selected].pts);
      })
      .catch(() => { if (S.mode === 'preview' && seq === S.planSeq) routeMsg(null); })
      .finally(() => { S.fwJobs--; });
  }

  /* Unterwegs: eine gefundene Feldweg-Route übernehmen, wenn sie ab jetzt wirklich schneller ist. */
  function considerCandidate(h) {
    if (S.mode !== 'nav' || !S.pos || !S.prog || !S.route || S.route.field || S.offCount > 0) return false;
    const loc = C.locate(h, S.pos.lngLat, 0, CFG.offRouteM);
    if (!loc || loc.dist > CFG.offRouteM) return false;              // wir sind nicht (mehr) auf ihrem Anfang
    const cand = C.trimStart(h, loc.along);
    const lead = Math.max(150, (S.pos.speed || 0) * 10);
    if (C.overlap(cand, S.route, S.prog.idx) >= 0.9) return false;   // ist die Strecke, die wir schon fahren
    if (C.sharedPrefix(cand, S.route, S.prog.idx, lead + 50) < lead) return false; // Abzweigung zu knapp voraus
    const gain = C.remainingTime(S.route, S.prog.along) - cand.time;
    if (gain < settings.minGainSec) return false;
    adopt(cand);
    const g = gainText(gain);
    toast('Feldweg-Abkürzung · spart ' + g.shown, 'good', 7000);
    speak('Neue Route über einen Feldweg. Sie sparen etwa ' + g.said + '.', true);
    return true;
  }

  /* Unterwegs ab und zu neu suchen (nicht bei jeder Verkehrsprüfung: der Dienst ist langsam und gratis). */
  function maybeSearchFeldweg() {
    if (settings.routeMode !== 'smart' || S.fwJobs > 0 || S.mode !== 'nav' || !S.prog || !S.dest || S.route.field) return;
    const every = Math.max(4, settings.recheckMin * 2) * 60000;
    if (Date.now() - S.lastFw < every) return;
    const from = S.prog.point, dest = S.dest;
    const d = C.haversine(from, dest.lngLat);
    if (d < CFG.fwMinM || d > CFG.fwMaxM) return;
    S.fwJobs++;
    S.lastFw = Date.now();
    const heading = (S.pos.speed || 0) > 3 ? S.prog.bearing : null;
    feldwegSearch(from, dest.lngLat, heading)
      .then((h) => { if (h && S.dest === dest) considerCandidate(h); })
      .catch(() => { /* ohne Feldweg weiter */ })
      .finally(() => { S.fwJobs--; });
  }

  /* ---------- Mein Tempo auf Feldwegen lernen ---------- */
  function applyLearning(kinds, vAct, vPred) {
    const next = C.learnTrackSpeeds(trackSpeeds(), kinds, vAct, vPred);
    if (!next) return;
    settings.trackPavedKmh = next.paved;
    settings.trackUnpavedKmh = next.unpaved;
    settings.trackRuns = (settings.trackRuns || 0) + 1;
    saveSettings();
    toast('Feldweg-Tempo gelernt: ' + Math.round(vAct * 3.6) + ' km/h gefahren', null, 5000);
  }

  /* a) Auf einem Feldweg-Abschnitt der laufenden Route: gefahrene Zeit mit der erwarteten vergleichen. */
  function learnOnRoute(fix, on) {
    if (fix.sim || !S.route) return;
    const along = S.prog ? S.prog.along : 0;
    const tr = on && S.route.tracks ? S.route.tracks.find((t) => along > t.offFrom && along < t.offTo) : null;
    const run = S.trackRun;
    if (tr) {
      const end = S.route.pts[tr.to];
      const key = end[0].toFixed(5) + ',' + end[1].toFixed(5);
      if (!run || run.key !== key) {
        if (run) finishTrackRun(run);
        S.trackRun = { key, t0: fix.ts, t1: fix.ts, dist: 0, last: fix.lngLat, vPred: tr.v, kinds: tr.kinds };
      } else {
        run.dist += C.haversine(run.last, fix.lngLat);
        run.last = fix.lngLat;
        run.t1 = fix.ts;
      }
    } else if (run) {
      S.trackRun = null;
      finishTrackRun(run);
    }
  }

  function finishTrackRun(run) {
    const sec = (run.t1 - run.t0) / 1000;
    if (run.dist >= 200 && sec >= 10) applyLearning(run.kinds, run.dist / sec, run.vPred);
  }

  /* b) Irgendwo auf einem Feldweg unterwegs (auch ohne Route): die Karte sagt, ob unter dem Auto ein Feldweg liegt. */
  function trackUnderCar(lngLat) {
    try {
      const p = map.project(lngLat);
      const feats = map.queryRenderedFeatures([[p.x - 7, p.y - 7], [p.x + 7, p.y + 7]]);
      let kind = null;
      for (const f of feats) {
        if (f.sourceLayer !== 'transportation' || !f.properties || !/Line/.test(f.geometry.type)) continue;
        const cls = f.properties.class;
        if (cls === 'track') {
          const surface = f.properties.surface;
          if (surface === 'paved' || surface === 'unpaved') kind = kind || surface;
        } else if (cls !== 'path' && cls !== 'rail' && cls !== 'transit' && cls !== 'ferry') {
          return null;                                 // daneben liegt eine normale Strasse: nicht eindeutig
        }
      }
      return kind;
    } catch { return null; }
  }

  function learnFromMap(fix) {
    if (fix.sim || !S.layersReady || settings.routeMode === 'road') return;
    if (S.trackRun) { S.freeRun = null; return; }      // wird schon über die Route gelernt
    const kind = (fix.speed || 0) > 2 && (fix.acc || 0) < 30 ? trackUnderCar(fix.lngLat) : null;
    const run = S.freeRun;
    if (kind) {
      if (!run) { S.freeRun = { t0: fix.ts, t1: fix.ts, last: fix.lngLat, kinds: { paved: 0, unpaved: 0 }, miss: 0 }; return; }
      run.kinds[kind] += C.haversine(run.last, fix.lngLat);
      run.last = fix.lngLat; run.t1 = fix.ts; run.miss = 0;
    } else if (run && ++run.miss >= 3) {
      S.freeRun = null;
      const dist = run.kinds.paved + run.kinds.unpaved, sec = (run.t1 - run.t0) / 1000;
      if (dist >= 250 && sec >= 12) applyLearning(run.kinds, dist / sec, dist / (C.trackTime(run.kinds, trackSpeeds()) - C.TRACK_EXTRA));
    }
  }

  const shortErr = (e) => (e && e.code === 'net' ? 'keine Verbindung' : e && e.code === 'quota' ? 'TomTom-Kontingent aufgebraucht' : e && e.code === 'key' ? 'Schlüssel abgelehnt' : (e && e.message) || 'Fehler');

  /* stale: die Zeile zeigt eine Störung und bleibt stehen, bis sie behoben ist ('gps' = bis zum nächsten GPS-Fix). */
  function setStatus(text, stale, kind) {
    const el = $('nbStatus');
    if (el.textContent !== text) el.textContent = text;
    el.classList.toggle('stale', !!stale);
    S.statusStale = stale ? kind || 'err' : false;
  }

  function markChecked() {
    const r = S.route;
    if (!r) return;
    const along = S.prog ? S.prog.along : 0;
    if (r.field) {
      let left = 0;
      for (const t of r.tracks) left += Math.max(0, t.offTo - Math.max(along, t.offFrom));
      const name = (KIND[r.kind] || KIND.smart).name;
      setStatus(left >= 100 ? name + ' · noch ' + C.fmtDist(left) + ' Feldweg' : name + ' · ohne Live-Verkehr', false);
      return;
    }
    const ev = C.nextEvent(r, along);
    let tail = ' · frei';
    if (ev) {
      tail = ' · ' + ev.jam.cause + (ev.dist > 50 ? ' in ' + C.fmtDist(ev.dist) : '') + (ev.jam.delay >= 60 ? ' · +' + C.fmtDur(ev.jam.delay) : '');
    } else {
      let delay = 0;
      for (const j of r.jams) if (r.cum[j.to] > along) delay += j.delay;
      if (delay >= 60) tail = ' · ' + C.fmtDur(delay) + ' Stau voraus';
    }
    setStatus('Live-Verkehr · geprüft ' + C.fmtClock(S.checkedAt || new Date()) + tail, false);
  }

  /* ---------- Tempolimit: Schild anzeigen, bei Überschreitung warnen ---------- */
  let audioCtx = null;
  function primeAudio() {
    try {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return;
      audioCtx = audioCtx || new AC();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch { /* ohne Ton */ }
  }
  function chime() {
    if (!settings.voice || !audioCtx) return;
    try {
      const t = audioCtx.currentTime;
      for (const at of [0, 0.2]) {
        const o = audioCtx.createOscillator(), g = audioCtx.createGain();
        o.type = 'sine'; o.frequency.value = 880;
        g.gain.setValueAtTime(0.0001, t + at);
        g.gain.exponentialRampToValueAtTime(0.3, t + at + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t + at + 0.15);
        o.connect(g); g.connect(audioCtx.destination);
        o.start(t + at); o.stop(t + at + 0.17);
      }
    } catch { /* ohne Ton */ }
  }

  function updateSpeedLimit(limit, kmh, now) {
    $('limit').hidden = !limit;
    if (limit) $('lmVal').textContent = String(limit);
    if (limit !== S.limitNow) { S.limitNow = limit; S.overWarned = false; S.overSince = 0; }
    const over = !!limit && settings.speedWarn > 0 && kmh > limit + settings.speedWarn;
    $('speed').classList.toggle('over', over);
    if (over) {
      if (!S.overSince) S.overSince = now;
      if (!S.overWarned && now - S.overSince >= 2500) { S.overWarned = true; chime(); }
    } else {
      S.overSince = 0;
      if (!limit || kmh <= limit) S.overWarned = false;
    }
  }

  /* ---------- Verkehrsmeldungen auf der Route ansagen ---------- */
  function announceEvents(along) {
    const ev = C.nextEvent(S.route, along);
    if (!ev || ev.dist > 2500 || ev.dist < 150) return;
    const p = S.route.pts[ev.jam.from];
    const key = ev.jam.id || ev.jam.cause + '@' + p[1].toFixed(3) + ',' + p[0].toFixed(3);
    if (S.evAnn.has(key)) return;
    S.evAnn.add(key);
    speak('In ' + C.spokenDistance(ev.dist) + ': ' + C.eventText(ev.jam) + '.');
    toast(ev.jam.cause + ' in ' + C.fmtDist(ev.dist) + (ev.jam.delay >= 60 ? ' · +' + C.fmtDur(ev.jam.delay) : ''), null, 6000);
  }

  /* ---------- Verkehrsmeldungen auf der Karte (Unfall, Baustelle, Sperrung, Wetter) ---------- */
  const INC_ICON = {
    warn: '<svg viewBox="0 0 24 24"><path d="M12 3.5 21.5 20h-19z" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"/><path d="M12 10v4.5" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/><circle cx="12" cy="17.3" r="1.3" fill="currentColor"/></svg>',
    closed: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5" fill="none" stroke="currentColor" stroke-width="2.2"/><path d="M7.5 12h9" stroke="currentColor" stroke-width="3" stroke-linecap="round"/></svg>',
  };
  const incClass = (cat) => (cat === 8 ? 'closed' : cat === 1 ? 'accident' : cat === 9 || cat === 7 ? 'works' : cat === 2 || cat === 4 || cat === 5 || cat === 10 || cat === 11 ? 'weather' : 'hazard');
  let incMarkers = [], incLast = { t: 0, c: null }, incSeq = 0, incCardTimer = 0;

  function clearIncidents() {
    for (const m of incMarkers) m.remove();
    incMarkers = [];
    $('incident').hidden = true;
  }

  function showIncidents(list, center) {
    clearIncidents();
    const near = list.slice().sort((a, b) => C.haversine(a.at, center) - C.haversine(b.at, center)).slice(0, 40);
    for (const item of near) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'inc inc-' + incClass(item.cat);
      el.setAttribute('aria-label', item.title);
      el.innerHTML = item.cat === 8 ? INC_ICON.closed : INC_ICON.warn;
      el.addEventListener('click', (e) => { e.stopPropagation(); showIncidentCard(item); });
      incMarkers.push(new maplibregl.Marker({ element: el }).setLngLat(item.at).addTo(map));
    }
  }

  function showIncidentCard(item) {
    $('icTitle').textContent = item.title + (item.roads.length ? ' · ' + item.roads.join(' / ') : '');
    const lines = [];
    if (item.text && item.text !== item.title) lines.push(item.text);
    if (item.from && item.to) lines.push(item.from + ' → ' + item.to);
    const meta = [];
    if (item.delay >= 60) meta.push('+' + C.fmtDur(item.delay));
    if (item.length >= 100) meta.push(C.fmtDist(item.length));
    if (meta.length) lines.push(meta.join(' · '));
    $('icText').textContent = lines.join('\n');
    $('incident').hidden = false;
    clearTimeout(incCardTimer);
    incCardTimer = setTimeout(() => { $('incident').hidden = true; }, 12000);
  }

  /* Sparsam abfragen: das Gratis-Kontingent für Meldungen ist klein. */
  async function refreshIncidents(force) {
    if (!map || !S.layersReady) return;
    if (!settings.key || !settings.traffic) { clearIncidents(); return; }
    if (S.mode !== 'nav' && map.getZoom() < 9.5) return;
    const center = S.mode === 'nav' && S.pos ? S.pos.lngLat : map.getCenter().toArray();
    const now = Date.now();
    const moved = incLast.c ? C.haversine(incLast.c, center) : Infinity;
    if (now - incLast.t < 20000) return;
    if (!force && now - incLast.t < (S.mode === 'nav' ? 300000 : 180000) && moved < 12000) return;
    incLast = { t: now, c: center };
    const seq = ++incSeq;
    const fields = '{incidents{type,geometry{type,coordinates},properties{id,iconCategory,magnitudeOfDelay,events{description,code,iconCategory},from,to,length,delay,roadNumbers,timeValidity}}}';
    const url = `${CFG.tomtom}/traffic/services/5/incidentDetails?key=${encodeURIComponent(settings.key)}&bbox=${C.incidentBbox(center, 20).join(',')}`
      + `&fields=${encodeURIComponent(fields)}&language=de-DE&categoryFilter=1,2,3,4,5,7,8,9,10,11,14&timeValidityFilter=present`;
    try {
      const r = await fetchT(url, null, 15000);
      if (!r.ok) return;
      const list = C.normalizeIncidents(await r.json());
      if (seq === incSeq) showIncidents(list, center);
    } catch { /* ohne Meldungen weiter */ }
  }

  /* ---------- Simulation (Testmodus) ---------- */
  function startSim() {
    stopSim();
    S.sim = setInterval(() => {
      if (S.mode !== 'nav' || !S.route) { stopSim(); return; }
      const base = S.prog ? S.prog.along : 0;
      const v = C.expectedSpeed(S.route, base);
      const pt = C.pointAt(S.route, base + v * CFG.simFactor);
      const fix = { lngLat: pt.point, acc: 5, speed: v, heading: pt.bearing, ts: Date.now(), sim: true };
      S.pos = fix;
      navTick(fix);
    }, 1000);
    const start = C.pointAt(S.route, 0);
    S.pos = { lngLat: start.point, acc: 5, speed: 0, heading: start.bearing, ts: Date.now(), sim: true };
    navTick(S.pos);
  }
  function stopSim() { if (S.sim) { clearInterval(S.sim); S.sim = 0; } }

  /* ---------- Sprache und Bildschirm ---------- */
  let voice = null;
  function pickVoice() {
    if (!('speechSynthesis' in window)) return;
    const vs = speechSynthesis.getVoices() || [];
    voice = vs.find((v) => /^de[-_]CH/i.test(v.lang)) || vs.find((v) => /^de[-_]DE/i.test(v.lang)) || vs.find((v) => /^de/i.test(v.lang)) || null;
  }
  if ('speechSynthesis' in window) {
    pickVoice();
    try { speechSynthesis.addEventListener('voiceschanged', pickVoice); } catch { /* ältere Browser */ }
  }

  function speak(text, urgent) {
    if (!settings.voice || !text || !('speechSynthesis' in window)) return;
    try {
      if (urgent) speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = voice ? voice.lang : 'de-DE';
      if (voice) u.voice = voice;
      u.rate = 1.03;
      speechSynthesis.speak(u);
    } catch { /* ohne Ton weiter */ }
  }

  async function wakeOn() {
    try {
      if ('wakeLock' in navigator && !S.wake) {
        S.wake = await navigator.wakeLock.request('screen');
        S.wake.addEventListener('release', () => { S.wake = null; });
      }
    } catch { /* z.B. Akku-Sparmodus */ }
  }
  function wakeOff() { try { if (S.wake) S.wake.release(); } catch { /* egal */ } S.wake = null; }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || S.mode !== 'nav') return;
    wakeOn();
    if (Date.now() - S.lastCheck > settings.recheckMin * 60000) recheck();
  });

  /* =====================================================================
   * Oberfläche
   * ===================================================================== */
  function dockHeight() {
    const el = S.mode === 'preview' ? $('sheet') : S.mode === 'nav' ? $('navbar') : null;
    return el && !el.hidden ? el.offsetHeight : 0;
  }

  function layout() {
    const h = dockHeight();
    // Gratis-Hosting bei Netlify blendet unten rechts ein Abzeichen ein (gehört zum Gratis-Tarif).
    // Die eigenen Knöpfe weichen ihm aus, statt darunter zu liegen.
    const badge = !!document.querySelector('script[data-nf-variant="public"]');
    document.documentElement.classList.toggle('has-badge', badge);
    document.documentElement.style.setProperty('--dock', h ? h + 'px' : badge ? 'max(64px, env(safe-area-inset-bottom, 0px))' : 'env(safe-area-inset-bottom, 0px)');
    const bn = $('banner');
    if (!bn.hidden) $('bnThen').style.top = bn.getBoundingClientRect().bottom - 2 + 'px';
    // Ist zwischen Suche (oder Hinweis) und der unteren Leiste zu wenig Platz für die Knöpfe übereinander, stehen sie nebeneinander.
    const fabs = $('fabs');
    const n = [...fabs.children].filter((b) => !b.hidden).length;
    const topEdge = (bn.hidden ? $('top') : bn).getBoundingClientRect().bottom;
    const dock = sidePanel.matches ? 0 : h;
    fabs.classList.toggle('squeezed', n * 62 + 22 > innerHeight - dock - topEdge);
  }

  function setMode(mode) {
    S.mode = mode;
    document.documentElement.classList.toggle('driving', mode === 'nav');
    toggleLayers(false);
    if (mode !== 'idle') collapseAttribution();      // Routenvorschau und Fahrt brauchen den Platz auf der Karte
    if (mode !== 'nav') { S.turn = null; S.turnKey = ''; $('banner').classList.remove('track', 'motorway'); }
    $('top').hidden = mode === 'nav';
    if (mode !== 'preview' && S.sheetMini) {              // beim nächsten Ziel wieder aufgeklappt beginnen
      S.sheetMini = false;
      $('sheet').classList.remove('mini'); $('peek').hidden = true; $('sheetBody').hidden = false;
      $('sheetGrip').setAttribute('aria-expanded', 'true');
    }
    $('sheet').hidden = mode !== 'preview';
    $('navbar').hidden = mode !== 'nav';
    $('banner').hidden = mode !== 'nav';
    $('bnThen').hidden = true;
    $('speed').hidden = mode !== 'nav';
    if (mode !== 'nav') { $('limit').hidden = true; $('speed').classList.remove('over'); }
    $('btnMute').hidden = mode !== 'nav';
    puckEl.classList.toggle('nav', mode === 'nav');
    lastIconKey = '';
    if (mode !== 'nav') map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    if (mode === 'preview') { S.follow = false; }
    syncMute();
    layout();
    applyStyle();
    redraw();
    drawTurn();
  }

  let toastTimer = 0;
  function toast(text, kind, ms) {
    const el = $('toast');
    el.textContent = text;
    el.className = 'toast' + (kind ? ' ' + kind : '');
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, ms || 3500);
  }

  const notices = new Map();
  function notice(id, text, btnLabel, btnFn) {
    if (text) notices.set(id, { text, btnLabel, btnFn }); else notices.delete(id);
    const el = $('notice');
    el.replaceChildren();
    el.hidden = !notices.size;
    for (const n of notices.values()) {
      const item = document.createElement('div');
      item.className = 'notice-item';
      const span = document.createElement('span');
      span.textContent = n.text;
      item.appendChild(span);
      if (n.btnLabel) {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'ghost'; b.textContent = n.btnLabel;
        b.addEventListener('click', n.btnFn);
        item.appendChild(b);
      }
      el.appendChild(item);
    }
  }

  function syncMute() {
    $('btnMute').innerHTML = settings.voice ? ICON.soundOn : ICON.soundOff;
    $('btnMute').setAttribute('aria-pressed', String(settings.voice));
  }
  function syncTrafficButton() {
    $('btnTraffic').setAttribute('aria-pressed', String(settings.traffic && !!settings.key && !!S.flowTpl));
  }
  function syncFavButton() {
    $('btnFav').setAttribute('aria-pressed', String(!!S.dest && favs.some((f) => samePlace(f, S.dest))));
  }
  function syncKeyNotice() {
    notice('key', null);                 // der Schlüssel ist freiwillig: kein Dauerhinweis mehr, nur der Vermerk bei der Route
    routeNote();
  }
  function syncMapButtons() {
    for (const b of $('styleSeg').children) b.setAttribute('aria-checked', String(b.dataset.style === settings.mapStyle));
    $('btn3d').setAttribute('aria-pressed', String(!!settings.map3d));
    syncTrafficButton();
  }
  /* Quellenangabe der Karte auf das «i» einklappen (bleibt per Tipp erreichbar); während der Fahrt braucht die Karte den Platz. */
  function collapseAttribution() {
    const el = document.querySelector('.maplibregl-ctrl-attrib.maplibregl-compact');
    if (el) el.classList.remove('maplibregl-compact-show');
  }
  function toggleLayers(open) {
    const el = $('layers');
    const show = open == null ? el.hidden : !!open;
    el.hidden = !show;
    $('btnLayers').setAttribute('aria-expanded', String(show));
    if (show) $('incident').hidden = true;
  }

  function rememberRecent(p) {
    if (!p) return;
    const item = { name: p.name, sub: p.sub || '', lngLat: p.lngLat };
    recents = [item, ...recents.filter((r) => !samePlace(r, item))].slice(0, 8);
    store.set('navi.recents', recents);
  }

  /* ---------- Einstellungen ---------- */
  const MODE_HINT = {
    smart: 'Schnellste Strecke. Feldwege und Nebenstrassen nimmt die App nur, wenn sie Zeit sparen.',
    field: 'Möglichst viel Feldweg und Nebenstrasse; Dörfer und Hauptstrassen werden gemieden. Dauert länger.',
    road: 'Schnellste Strecke nur auf Strassen, ohne Feldwege.',
  };
  function syncSetMode() {
    for (const b of $('setModeSeg').children) b.setAttribute('aria-checked', String(b.dataset.mode === S.dlgMode));
    $('modeHint').textContent = MODE_HINT[S.dlgMode] + (S.dlgMode === 'road' ? '' : ' Feldwege nur, wo sie laut Karte für Autos offen sind. Fahrverbote, die dort fehlen, kennt die App nicht.');
    $('rowFieldStrength').hidden = S.dlgMode !== 'field';
  }

  function openSettings() {
    S.dlgMode = settings.routeMode;
    syncSetMode();
    $('setFieldStrength').value = settings.fieldStrength;
    $('setKey').value = settings.key;
    $('setVoice').checked = settings.voice;
    $('setRecheck').value = String(settings.recheckMin);
    $('setGain').value = String(settings.minGainSec);
    $('setSpeedWarn').value = String(settings.speedWarn);
    $('setTolls').checked = settings.avoidTolls;
    $('setMotorways').checked = settings.avoidMotorways;
    $('setFerries').checked = settings.avoidFerries;
    $('setSim').checked = settings.simulate;
    $('setTrackPaved').value = String(Math.round(settings.trackPavedKmh));
    $('setTrackUnpaved').value = String(Math.round(settings.trackUnpavedKmh));
    $('trackState').textContent = settings.trackRuns
      ? 'Angepasst aus ' + settings.trackRuns + (settings.trackRuns === 1 ? ' Feldweg-Fahrt' : ' Feldweg-Fahrten') + '. Die App lernt bei jeder weiteren dazu.'
      : 'Das sind Startwerte. Die App passt sie an, sobald du Feldwege fährst.';
    keyState(settings.key ? 'Schlüssel ist gespeichert.' : 'Noch kein Schlüssel gespeichert.', '');
    toggleLayers(false);
    const d = $('dlg');
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  function keyState(text, cls) {
    const el = $('keyState');
    el.textContent = text;
    el.className = 'hint' + (cls ? ' ' + cls : '');
  }

  function readSettings() {
    const snap = () => [settings.key, settings.avoidTolls, settings.avoidMotorways, settings.avoidFerries, settings.simulate, settings.routeMode, settings.fieldStrength, Math.round(settings.trackPavedKmh), Math.round(settings.trackUnpavedKmh)].join();
    const before = snap();
    settings.key = $('setKey').value.trim();
    settings.voice = $('setVoice').checked;
    settings.recheckMin = Math.max(1, Math.min(10, parseInt($('setRecheck').value, 10) || 2));
    settings.minGainSec = Math.max(10, Math.min(600, parseInt($('setGain').value, 10) || 30));
    settings.speedWarn = Math.max(0, Math.min(30, parseInt($('setSpeedWarn').value, 10) || 0));
    settings.avoidTolls = $('setTolls').checked;
    settings.avoidMotorways = $('setMotorways').checked;
    settings.avoidFerries = $('setFerries').checked;
    settings.simulate = $('setSim').checked;
    if (KIND[S.dlgMode]) settings.routeMode = S.dlgMode;
    settings.fieldStrength = CFG.field[$('setFieldStrength').value] ? $('setFieldStrength').value : 'strong';
    // Tempo nur überschreiben, wenn die Zahl im Feld geändert wurde (sonst gingen gelernte Nachkommastellen verloren)
    const num = (id, old) => { const v = parseFloat($(id).value); return isFinite(v) && Math.round(v) !== Math.round(old) ? Math.max(8, Math.min(80, v)) : old; };
    settings.trackPavedKmh = num('setTrackPaved', settings.trackPavedKmh);
    settings.trackUnpavedKmh = num('setTrackUnpaved', settings.trackUnpavedKmh);
    saveSettings();
    syncMute();
    syncKeyNotice();
    syncModeSeg();
    installFlow();
    if (before !== snap() && S.mode === 'preview' && S.dest) planRoute();
  }

  /* Schlüssel prüfen; funktioniert er, wird er sofort gespeichert (nur auf diesem Gerät). */
  async function testKey() {
    const key = $('setKey').value.trim();
    if (!key) { keyState('Bitte zuerst den Schlüssel einfügen.', 'err'); return false; }
    const old = settings.key;
    settings.key = key;
    keyState('Wird geprüft …', '');
    try {
      await fetchRoutes([7.4391, 46.9489], [7.4474, 46.948], { alts: 0 });
    } catch (e) {
      settings.key = old;
      keyState(e.message || 'Schlüssel konnte nicht geprüft werden.', 'err');
      return false;
    }
    $('setKey').value = key;
    saveSettings();
    syncKeyNotice();
    installFlow();
    keyState('Schlüssel funktioniert und ist gespeichert.', 'ok');
    if (S.mode === 'preview' && S.dest && !S.options.length) planRoute();
    return true;
  }

  /* Ein Tipp statt Tippen: den bei TomTom kopierten Schlüssel aus der Zwischenablage holen und gleich prüfen. */
  async function pasteKey() {
    let text = '';
    try {
      text = ((await navigator.clipboard.readText()) || '').trim();
    } catch {
      keyState('Der Browser gibt die Zwischenablage nicht frei. Lange ins Feld drücken und «Einfügen» wählen, dann «Testen».', 'err');
      $('setKey').focus();
      return;
    }
    if (!/^[A-Za-z0-9_-]{20,80}$/.test(text)) {
      keyState('In der Zwischenablage liegt kein TomTom-Schlüssel. Bitte zuerst bei TomTom kopieren.', 'err');
      return;
    }
    $('setKey').value = text;
    await testKey();
  }

  /* ---------- Bedienung ---------- */
  function bindUi() {
    const q = $('q');
    q.addEventListener('input', () => {
      const v = q.value.trim();
      $('qClear').hidden = !q.value;
      clearTimeout(searchTimer);
      if (v.length < 2) { searchSeq++; showSaved(); return; }
      searchTimer = setTimeout(() => runSearch(v), 320);
    });
    q.addEventListener('focus', () => { if (q.value.trim().length < 2) showSaved(); else q.select(); });
    $('searchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      clearTimeout(searchTimer);
      const v = q.value.trim();
      if (v.length >= 2) runSearch(v);
    });
    $('qClear').addEventListener('click', () => {
      q.value = ''; $('qClear').hidden = true; searchSeq++;
      if (S.mode === 'preview') closePreview();
      q.focus();
    });
    document.addEventListener('pointerdown', (e) => {
      if (!$('top').contains(e.target)) closeResults();
      if (!$('layers').hidden && !$('layers').contains(e.target) && !$('btnLayers').contains(e.target)) toggleLayers(false);
    });

    // Routenart: in der Routenvorschau sofort, in den Einstellungen beim Schliessen
    $('modeSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) setRouteMode(b.dataset.mode); });
    $('setModeSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-mode]'); if (b) { S.dlgMode = b.dataset.mode; syncSetMode(); } });
    // Kartenansicht
    $('btnLayers').addEventListener('click', () => toggleLayers());
    $('styleSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-style]'); if (b) setMapStyle(b.dataset.style); });
    $('btn3d').addEventListener('click', toggle3d);

    $('btnSettings').addEventListener('click', openSettings);
    $('dlg').addEventListener('close', readSettings);
    $('btnKeyTest').addEventListener('click', testKey);
    $('btnKeyPaste').addEventListener('click', pasteKey);

    $('btnLocate').addEventListener('click', recenter);
    $('btnTraffic').addEventListener('click', () => {
      if (!settings.key) { toast('Die Verkehrslage braucht den TomTom-Schlüssel'); openSettings(); return; }
      settings.traffic = !settings.traffic;
      saveSettings();
      installFlow();
      toast(settings.traffic ? 'Verkehrslage eingeblendet' : 'Verkehrslage ausgeblendet');
    });
    $('btnMute').addEventListener('click', () => {
      settings.voice = !settings.voice;
      saveSettings(); syncMute();
      if (settings.voice) speak('Sprachansagen ein.', true);
      else if ('speechSynthesis' in window) { try { speechSynthesis.cancel(); } catch { /* egal */ } }
      toast(settings.voice ? 'Sprachansagen ein' : 'Sprachansagen aus');
    });

    $('btnClose').addEventListener('click', closePreview);
    $('btnFav').addEventListener('click', () => {
      if (!S.dest) return;
      const had = favs.some((f) => samePlace(f, S.dest));
      favs = had ? favs.filter((f) => !samePlace(f, S.dest)) : [{ name: S.dest.name, sub: S.dest.sub || '', lngLat: S.dest.lngLat }, ...favs].slice(0, 12);
      store.set('navi.favs', favs);
      syncFavButton();
      toast(had ? 'Favorit entfernt' : 'Als Favorit gespeichert');
    });
    $('btnStart').addEventListener('click', startNav);
    bindSheetDrag();

    $('btnStop').addEventListener('click', () => stopNav());
    $('icClose').addEventListener('click', () => { $('incident').hidden = true; });
    $('btnOverview').addEventListener('click', () => {
      if (!S.route) return;
      S.follow = false;
      $('btnLocate').classList.add('attn');
      const from = S.prog ? S.prog.idx : 0;
      fitRoute(S.route.pts.slice(from));
      clearTimeout(S.refollowTimer);
      S.refollowTimer = setTimeout(recenter, 12000);
    });
    $('navbar').querySelector('.nb-main').addEventListener('click', () => {
      if (S.busy) return;
      toast('Verkehr wird geprüft …');
      recheck(true);
    });

    if ('ResizeObserver' in window) {
      const ro = new ResizeObserver(layout);
      ro.observe($('sheet')); ro.observe($('navbar')); ro.observe($('banner'));
    }
    addEventListener('resize', layout);
  }

  /* ---------- Start ---------- */
  async function init() {
    bindUi();
    try {
      await initMap();
    } catch (e) {
      notice('map', 'Die Karte startet auf diesem Gerät nicht (WebGL fehlt).');
      layout();
      return;
    }
    setMode('idle');
    syncModeSeg();
    syncMapButtons();
    installFlow();
    checkSatCoverage();
    startGeo();
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => { /* läuft auch ohne */ });
    }
  }

  // Für automatische Tests und zur Fehlersuche in der Konsole.
  window.__navi = { S, settings, C, recheck: () => recheck(true), stopNav, styleOpts, showOptions, select: selectOption, get map() { return map; } };

  init();
})();
