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
  const settings = Object.assign(
    { key: '', voice: true, traffic: true, avoidTolls: false, avoidMotorways: false, avoidFerries: false, recheckMin: 2, minGainSec: 30, speedWarn: 5, simulate: false,
      tracks: true, trackPavedKmh: 40, trackUnpavedKmh: 25, trackRuns: 0, fieldMode: 'off' },
    store.get('navi.settings', {})
  );
  if (!CFG.field[settings.fieldMode]) settings.fieldMode = 'off';
  const fieldCfg = () => CFG.field[settings.fieldMode] || null;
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
  };

  let map, puck, puckEl, pin, puckOn = false;

  /* =====================================================================
   * Karte
   * ===================================================================== */
  const EMPTY = { type: 'FeatureCollection', features: [] };
  const fc = (features) => ({ type: 'FeatureCollection', features });
  const line = (pts, props) => ({ type: 'Feature', properties: props || {}, geometry: { type: 'LineString', coordinates: pts } });
  const widthBy = (extra) => ['interpolate', ['linear'], ['zoom'], 6, 3 + extra, 12, 6 + extra, 16, 10 + extra, 19, 18 + extra];

  async function loadStyle() {
    const dark = matchMedia('(prefers-color-scheme: dark)').matches;
    for (const url of dark ? [CFG.styleDark, CFG.styleLight] : [CFG.styleLight]) {
      try {
        const r = await fetch(url);
        if (r.ok) { S.styleUrl = url; return url; }
      } catch { /* nächste Quelle versuchen */ }
    }
    // Notlösung, falls die Gratis-Karte nicht erreichbar ist: TomTom-Kacheln (brauchen den Schlüssel) oder leere Fläche.
    const style = { version: 8, sources: {}, layers: [{ id: 'bg', type: 'background', paint: { 'background-color': dark ? '#1b2622' : '#e4ebe7' } }] };
    if (settings.key) {
      style.sources.base = { type: 'raster', tiles: [`${CFG.tomtom}/map/1/tile/basic/main/{z}/{x}/{y}.png?key=${encodeURIComponent(settings.key)}&tileSize=256`], tileSize: 256, maxzoom: 22, attribution: '© TomTom' };
      style.layers.push({ id: 'base', type: 'raster', source: 'base' });
    } else {
      notice('map', 'Die Karte lädt gerade nicht. Routen funktionieren trotzdem.');
    }
    return style;
  }

  async function initMap() {
    const view = store.get('navi.view', CFG.startView);
    map = new maplibregl.Map({
      container: 'map',
      style: await loadStyle(),
      center: view.c, zoom: view.z,
      attributionControl: false,
      maxPitch: 60,
      fadeDuration: 0,
    });
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-left');
    map.touchZoomRotate.disableRotation();

    puckEl = document.createElement('div');
    puckEl.className = 'puck';
    puck = new maplibregl.Marker({ element: puckEl, rotationAlignment: 'map', pitchAlignment: 'map' });

    const pinEl = document.createElement('div');
    pinEl.innerHTML = '<svg class="pin" viewBox="0 0 34 44"><path d="M17 1C8.2 1 1 8 1 16.7 1 28.4 17 43 17 43s16-14.6 16-26.3C33 8 25.8 1 17 1z" fill="#c0261f" stroke="#fff" stroke-width="2"/><circle cx="17" cy="16.5" r="5.5" fill="#fff"/></svg>';
    pin = new maplibregl.Marker({ element: pinEl, anchor: 'bottom' });

    map.on('style.load', installLayers);
    if (map.isStyleLoaded()) installLayers();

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

  /* Route und Verkehr gehören über die Strassen, aber unter die Beschriftungen:
     die erste Textebene suchen, die nach der letzten Strassenebene kommt. */
  function labelLayerId() {
    const layers = (map.getStyle() && map.getStyle().layers) || [];
    let lastRoad = -1;
    layers.forEach((l, i) => { if (l.type === 'line' && l['source-layer'] === 'transportation') lastRoad = i; });
    const l = layers.find((x, i) => i > lastRoad && x.type === 'symbol' && x.layout && x.layout['text-field']);
    return l ? l.id : undefined;
  }

  /* Im dunklen Kartenstil sind die Strassen fast schwarz auf schwarz: etwas aufhellen, damit man Kreuzungen erkennt. */
  function brightenDarkRoads() {
    const style = map.getStyle();
    if (!style || !/dark/i.test(String(style.name || '') + ' ' + String(S.styleUrl || ''))) return;
    for (const l of style.layers || []) {
      if (l.type !== 'line' || l['source-layer'] !== 'transportation' || /rail|transit|ferry|aeroway/i.test(l.id)) continue;
      try { map.setPaintProperty(l.id, 'line-color', /casing/i.test(l.id) ? '#1d2623' : /motorway|trunk|major|primary/i.test(l.id) ? '#6f7f78' : '#4b5953'); } catch { /* Ebene ohne Farbe */ }
    }
  }

  function installLayers() {
    if (map.getSource('route')) { S.layersReady = true; return; }
    brightenDarkRoads();
    const before = labelLayerId();
    const round = { 'line-join': 'round', 'line-cap': 'round' };
    map.addSource('alts', { type: 'geojson', data: EMPTY });
    map.addSource('route', { type: 'geojson', data: EMPTY });
    map.addSource('jams', { type: 'geojson', data: EMPTY });
    map.addSource('tracks', { type: 'geojson', data: EMPTY });
    map.addLayer({ id: 'alts-case', type: 'line', source: 'alts', layout: round, paint: { 'line-color': '#56657c', 'line-width': widthBy(3), 'line-opacity': 0.7 } }, before);
    map.addLayer({ id: 'alts-line', type: 'line', source: 'alts', layout: round, paint: { 'line-color': '#b4c2d8', 'line-width': widthBy(0) } }, before);
    map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#0b3aa6', 'line-width': widthBy(3) } }, before);
    map.addLayer({ id: 'route-line', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#2f7bff', 'line-width': widthBy(0) } }, before);
    map.addLayer({
      id: 'jams-line', type: 'line', source: 'jams', layout: round,
      paint: { 'line-color': ['match', ['get', 'mag'], 1, '#ffa31a', 2, '#f25c05', 3, '#c81e1e', 4, '#4d0d0d', '#ffa31a'], 'line-width': widthBy(0) },
    }, before);
    // Feldweg-Abschnitte der Route: gelb gestrichelt auf der blauen Linie
    map.addLayer({ id: 'tracks-line', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'butt' }, paint: { 'line-color': '#ffd23f', 'line-width': widthBy(-2), 'line-dasharray': [1.4, 1.1] } }, before);
    S.layersReady = true;
    redraw();
    installFlow();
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
    if (!S.layersReady) return;
    const want = settings.traffic && !!settings.key;
    if (!want) {
      if (map.getLayer('flow')) map.removeLayer('flow');
      if (map.getSource('flow')) map.removeSource('flow');
      syncTrafficButton();
      clearIncidents();
      return;
    }
    if (S.flowKey !== settings.key) {
      S.flowKey = settings.key;
      S.flowTpl = null;
      if (map.getLayer('flow')) map.removeLayer('flow');
      if (map.getSource('flow')) map.removeSource('flow');
      const tpl = await pickFlowTiles(settings.key);
      if (S.flowKey !== settings.key) return;
      S.flowTpl = tpl;
    }
    if (S.flowTpl && settings.traffic && !map.getSource('flow')) {
      map.addSource('flow', { type: 'raster', tiles: [S.flowTpl], tileSize: 512, minzoom: 5, maxzoom: 15, attribution: 'Verkehr © TomTom' });
      map.addLayer({ id: 'flow', type: 'raster', source: 'flow', paint: { 'raster-opacity': 0.85 } }, map.getLayer('alts-case') ? 'alts-case' : undefined);
    }
    syncTrafficButton();
    refreshIncidents(true);
  }

  function setData(id, data) {
    const s = map && map.getSource(id);
    if (s) s.setData(data);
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
    map.fitBounds(boundsOf(pts), {
      padding: { top: topUi + 20, bottom: dockHeight() + 40, left: 40, right: 76 },
      bearing: 0, pitch: 0, duration: 600, maxZoom: 16,
    });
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
    return { top: Math.round(h * 0.36), bottom: dockHeight(), left: 0, right: 0 };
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
      if (S.mode === 'nav') map.jumpTo({ center: p, bearing: b, pitch: 55, zoom: S.navZoom, padding: navPadding() });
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
      map.easeTo({ center: here, bearing: anim.cur ? anim.cur.b : 0, pitch: 55, zoom: S.navZoom, padding: navPadding(), duration: 500 });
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

  async function planRoute() {
    const seq = ++S.planSeq;
    const dest = S.dest;
    $('btnStart').disabled = true;
    $('routeList').replaceChildren();
    S.options = []; S.selected = 0; S.userPicked = false;
    S.fieldPending = false; S.roadErr = null;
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
    // Feldweg-Modus: Die Route kommt aus den Kartendaten und braucht keinen TomTom-Schlüssel.
    const field = !!fieldCfg() && fieldInRange(from, dest.lngLat);
    if (!settings.key && !field) {
      routeMsg(fieldCfg()
        ? 'Der Feldweg-Modus rechnet nur bis ' + Math.round(CFG.fwMaxM / 1000) + ' km Luftlinie. Für längere Strecken fehlt der TomTom-Schlüssel.'
        : 'Für Routen mit Live-Verkehr fehlt noch der TomTom-Schlüssel.', false, 'Schlüssel eingeben', openSettings);
      map.easeTo({ center: dest.lngLat, zoom: Math.max(map.getZoom(), 13), duration: 500 });
      return;
    }
    routeMsg(field && !settings.key ? 'Feldweg-Route wird berechnet …' : 'Route wird berechnet …');
    if (field) planField(seq, from, dest);       // läuft nebenher, der Dienst braucht einige Sekunden
    if (!settings.key) return;
    try {
      const routes = await fetchRoutes(from, dest.lngLat, { heading: drivingHeading() });
      if (seq !== S.planSeq || S.mode !== 'preview' || S.dest !== dest) return;
      const fieldOpt = S.options.find((o) => o.field);
      const chosen = S.options[S.selected];
      S.options = fieldOpt ? [fieldOpt, ...routes] : routes;
      S.selected = S.userPicked && chosen ? Math.max(0, S.options.indexOf(chosen)) : 0;
      routeMsg(S.fieldPending ? 'Feldweg-Route wird gesucht …' : null);
      renderOptions();
      redraw();
      fitRoute(S.options[S.selected].pts);
      $('btnStart').disabled = false;
      refreshIncidents(false);
      if (!field) {
        if (fieldCfg()) toast('Feldweg-Modus nur bis ' + Math.round(CFG.fwMaxM / 1000) + ' km Luftlinie – hier die schnellste Route', '', 6000);
        searchFeldwegForPreview(seq, from, dest);
      }
      else if (!fieldOpt && !S.fieldPending) toast('Feldweg-Dienst antwortet nicht – nur die schnellste Route', '', 6000);
    } catch (e) {
      if (seq !== S.planSeq) return;
      if (S.options.some((o) => o.field)) { toast('Kein Vergleich mit der schnellsten Route: ' + shortErr(e), '', 6000); return; }
      if (S.fieldPending) { S.roadErr = e; routeMsg('Feldweg-Route wird berechnet …'); return; }
      showRouteError(e);
    }
  }

  function showRouteError(e) {
    if (e && (e.code === 'key' || e.code === 'nokey')) routeMsg(e.message, true, 'Einstellungen öffnen', openSettings);
    else routeMsg((e && e.message) || 'Route konnte nicht berechnet werden.', true, 'Nochmals versuchen', planRoute);
  }

  /* Feldweg-Modus: ganze Route aus den Kartendaten holen und als erste Wahl anbieten. */
  function fieldInRange(from, to) {
    const d = C.haversine(from, to);
    return d >= CFG.fieldMinM && d <= CFG.fwMaxM;
  }

  function planField(seq, from, dest) {
    S.fieldPending = true;
    const live = () => seq === S.planSeq && S.mode === 'preview' && S.dest === dest;
    fieldRoute(from, dest.lngLat, drivingHeading())
      .then((r) => {
        if (!live()) return;
        S.fieldPending = false;
        const chosen = S.options[S.selected];
        S.options = [r, ...S.options.filter((o) => !o.field)];
        S.selected = S.userPicked && chosen ? Math.max(0, S.options.indexOf(chosen)) : 0;
        routeMsg(null);
        renderOptions();
        redraw();
        fitRoute(S.options[S.selected].pts);
        $('btnStart').disabled = false;
      })
      .catch(() => {
        if (!live()) return;
        S.fieldPending = false;
        if (S.options.length) { routeMsg(null); toast('Feldweg-Dienst antwortet nicht – nur die schnellste Route', '', 6000); }
        else if (S.roadErr) showRouteError(S.roadErr);
        else if (!settings.key) routeMsg('Der Feldweg-Dienst antwortet gerade nicht.', true, 'Nochmals versuchen', planRoute);
        // sonst läuft die TomTom-Abfrage noch und meldet sich selbst
      });
  }

  function routeMsg(text, isErr, btnLabel, btnFn) {
    const el = $('routeMsg');
    el.replaceChildren();
    el.hidden = !text;
    el.className = 'route-msg' + (isErr ? ' err' : '');
    if (!text) return;
    el.append(text);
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
    S.options.forEach((r, i) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'route';
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', String(i === S.selected));
      const t = document.createElement('span'); t.className = 'rt-time'; t.textContent = C.fmtDur(r.time);
      const tag = document.createElement('span');
      const slower = r.time - best.time;
      if (r.field) { tag.className = 'rt-tag field'; tag.textContent = 'Feldweg-Modus' + (slower >= 60 ? ' · +' + C.fmtDur(slower) : ''); }
      else if (r === fastestRoad && slower < 60) { tag.className = 'rt-tag fast'; tag.textContent = 'Schnellste'; }
      else { tag.className = 'rt-tag slow'; tag.textContent = '+' + C.fmtDur(Math.max(60, slower)); }
      const sub = document.createElement('span'); sub.className = 'rt-sub';
      sub.append(C.fmtDist(r.length) + ' · Ankunft ' + C.fmtClock(new Date(Date.now() + r.time * 1000)) + (r.field ? '' : ' · '));
      const tr = document.createElement('span');
      if (r.field) {
        tr.className = 'fw line';
        const fwLen = C.trackLength(r);
        tr.textContent = (fwLen >= 100 ? C.fmtDist(fwLen) + ' Feldweg' : 'kein Feldweg möglich') + ' · ' + (r.village >= 100 ? C.fmtDist(r.village) + ' innerorts' : 'kein Dorf');
      }
      else if (r.delay >= 60) {
        const worst = r.jams.slice().sort((x, y) => y.delay - x.delay)[0];
        tr.className = 'jam';
        tr.textContent = '+' + C.fmtDur(r.delay) + ' ' + (worst && worst.cause ? worst.cause : 'Stau');
      }
      else { tr.className = 'free'; tr.textContent = 'freie Fahrt'; }
      sub.appendChild(tr);
      if (r.hybrid && !r.field) {
        const fw = document.createElement('span');
        fw.className = 'fw';
        fw.textContent = C.fmtDist(C.trackLength(r)) + ' Feldweg';
        sub.append(' · ', fw);
      }
      b.append(t, tag, sub);
      b.addEventListener('click', () => { S.userPicked = true; selectOption(i); });
      list.appendChild(b);
    });
  }

  function selectOption(i) {
    if (!S.options[i]) return;
    S.selected = i;
    [...$('routeList').children].forEach((el, k) => el.setAttribute('aria-checked', String(k === i)));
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
    if (r.field) toast('Feldweg-Modus: Fahrverbote vor Ort gelten, auch wenn sie in der Karte fehlen', '', 7000);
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
    const zTarget = kmh <= 30 ? 17.2 : kmh >= 130 ? 15.3 : 17.2 - ((kmh - 30) / 100) * 1.9;
    S.navZoom += (zTarget - S.navZoom) * 0.12;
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
      if (S.route.field && fieldCfg() && fieldInRange(S.pos.lngLat, S.dest.lngLat)) {
        // Feldweg-Modus bleibt Feldweg-Modus. Der Dienst braucht einige Sekunden; das Auto fährt inzwischen weiter.
        try { next = await fieldRoute(S.pos.lngLat, S.dest.lngLat, drivingHeading()); } catch { next = null; }
        if (S.mode !== 'nav') return;
        if (next) {
          const loc = C.locate(next, S.pos.lngLat, 0, CFG.offRouteM);
          if (loc && loc.dist <= Math.max(CFG.offRouteM, 60)) next = C.trimStart(next, loc.along);
          else if (S.rerouteN < 3) { S.rerouteAfter = Date.now() + 1500; if (S.offCount === 0) markChecked(); return; }   // schon woanders: gleich nochmals
          else next = null;
        }
        if (!next && !settings.key) { setStatus('Feldweg-Dienst antwortet nicht', true); return; }
        if (!next) toast('Feldweg-Dienst antwortet nicht – weiter auf der schnellsten Route', '', 6000);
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
    if (S.route.field) {                 // Feldweg-Modus: bewusst nicht die schnellste Strecke, also kein Wechsel
      S.lastCheck = Date.now();
      if (manual) toast('Im Feldweg-Modus bleibt die Route, wie sie ist');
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

  /* Das Profil mit meinen Tempi beim Dienst hinterlegen (hält dort nur eine Weile, darum merken und erneuern). */
  async function fwProfileId(field, force) {     // field = Stärke des Feldweg-Modus (aus CFG.field) oder null
    const opt = field ? field.optimism : CFG.fwOptimism;
    const step = (v) => Math.max(10, Math.min(100, Math.round((v * opt) / 5) * 5));
    const pv = step(settings.trackPavedKmh), up = step(settings.trackUnpavedKmh);
    const key = pv + '|' + up + (field ? '|feld|' + field.village + '|' + field.main : '|schnell') + '|2';
    const all = store.get('navi.fwProfiles', {});
    const known = all[key];
    if (!force && known && Date.now() - known.ts < 6 * 3600e3) return known.id;
    const text = String(window.NAVI_FW_PROFILE || '')
      .replace('__PAVED__', String(pv)).replace('__UNPAVED__', String(up))
      .replace('__FIELD__', field ? 'true' : 'false').replace('__VILLAGE__', String(field ? field.village : 0)).replace('__MAIN__', String(field ? field.main : 1));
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

  /* Feldweg-Modus: ganze Route aus den Kartendaten, mit meinen Feldweg-Tempi gerechnet. */
  async function fieldRoute(from, to, heading) {
    const br = await brouterRoute(from, to, fieldCfg() || CFG.field.mid, heading);
    const r = C.buildFieldRoute(br, trackSpeeds());
    if (!r) throw new Error('Feldweg-Route leer');
    return r;
  }

  async function brouterRoute(from, to, field, heading) {
    const ll = (c) => c[0].toFixed(6) + ',' + c[1].toFixed(6);
    const dir = heading != null && isFinite(heading) ? '&heading=' + (((Math.round(heading) % 360) + 360) % 360) : '';
    let last = '';
    // Der Dienst ist gratis und oft überlastet: Profil hochladen und Route holen je einmal wiederholen.
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await sleep(2500);
      try {
        const id = await fwProfileId(field || null, attempt > 0);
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
    if (!settings.tracks || !settings.key) return null;
    const d = C.haversine(from, to);
    if (d < CFG.fwMinM || d > CFG.fwMaxM) return null;
    const br = await brouterRoute(from, to);
    let secs = br.sections;
    if (!secs.length) return null;
    if (secs.length > 3) {                         // höchstens die drei längsten Feldwege (jeder kostet eine TomTom-Abfrage)
      const keep = secs.slice().sort((x, y) => y.length - x.length).slice(0, 3);
      secs = secs.filter((x) => keep.includes(x));
    }
    return feldwegHybrid(from, to, heading, br, secs);
  }

  function searchFeldwegForPreview(seq, from, dest) {
    if (!settings.tracks) return;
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
    if (!settings.tracks || S.fwJobs > 0 || S.mode !== 'nav' || !S.prog || !S.dest || S.route.field) return;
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
    if (fix.sim || !S.layersReady || !settings.tracks) return;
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
      setStatus(left >= 100 ? 'Feldweg-Modus · noch ' + C.fmtDist(left) + ' Feldweg' : 'Feldweg-Modus · ohne Live-Verkehr', false);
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
  }

  function setMode(mode) {
    S.mode = mode;
    $('top').hidden = mode === 'nav';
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
    redraw();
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
    if (settings.key) notice('key', null);
    else notice('key', 'Für Routen mit Live-Verkehr fehlt noch ein Gratis-Schlüssel von TomTom.', 'Einrichten', openSettings);
  }

  function rememberRecent(p) {
    if (!p) return;
    const item = { name: p.name, sub: p.sub || '', lngLat: p.lngLat };
    recents = [item, ...recents.filter((r) => !samePlace(r, item))].slice(0, 8);
    store.set('navi.recents', recents);
  }

  /* ---------- Einstellungen ---------- */
  function openSettings() {
    $('setKey').value = settings.key;
    $('setVoice').checked = settings.voice;
    $('setTraffic').checked = settings.traffic;
    $('setRecheck').value = String(settings.recheckMin);
    $('setGain').value = String(settings.minGainSec);
    $('setSpeedWarn').value = String(settings.speedWarn);
    $('setTolls').checked = settings.avoidTolls;
    $('setMotorways').checked = settings.avoidMotorways;
    $('setFerries').checked = settings.avoidFerries;
    $('setSim').checked = settings.simulate;
    $('setTracks').checked = settings.tracks;
    $('setFieldMode').value = settings.fieldMode;
    $('setTrackPaved').value = String(Math.round(settings.trackPavedKmh));
    $('setTrackUnpaved').value = String(Math.round(settings.trackUnpavedKmh));
    $('trackState').textContent = settings.trackRuns
      ? 'Angepasst aus ' + settings.trackRuns + (settings.trackRuns === 1 ? ' Feldweg-Fahrt' : ' Feldweg-Fahrten') + '. Die App lernt bei jeder weiteren dazu.'
      : 'Das sind Startwerte. Die App passt sie an, sobald du Feldwege fährst.';
    keyState(settings.key ? 'Schlüssel ist gespeichert.' : 'Ohne Schlüssel gibt es Karte und Suche, aber keine Routen.', '');
    const d = $('dlg');
    if (typeof d.showModal === 'function') d.showModal(); else d.setAttribute('open', '');
  }

  function keyState(text, cls) {
    const el = $('keyState');
    el.textContent = text;
    el.className = 'hint' + (cls ? ' ' + cls : '');
  }

  function readSettings() {
    const before = { key: settings.key, tolls: settings.avoidTolls, mw: settings.avoidMotorways, fer: settings.avoidFerries, sim: settings.simulate, fw: [settings.tracks, settings.fieldMode, Math.round(settings.trackPavedKmh), Math.round(settings.trackUnpavedKmh)].join() };
    settings.key = $('setKey').value.trim();
    settings.voice = $('setVoice').checked;
    settings.traffic = $('setTraffic').checked;
    settings.recheckMin = Math.max(1, Math.min(10, parseInt($('setRecheck').value, 10) || 2));
    settings.minGainSec = Math.max(10, Math.min(600, parseInt($('setGain').value, 10) || 30));
    settings.speedWarn = Math.max(0, Math.min(30, parseInt($('setSpeedWarn').value, 10) || 0));
    settings.avoidTolls = $('setTolls').checked;
    settings.avoidMotorways = $('setMotorways').checked;
    settings.avoidFerries = $('setFerries').checked;
    settings.simulate = $('setSim').checked;
    settings.tracks = $('setTracks').checked;
    settings.fieldMode = CFG.field[$('setFieldMode').value] ? $('setFieldMode').value : 'off';
    // Tempo nur überschreiben, wenn die Zahl im Feld geändert wurde (sonst gingen gelernte Nachkommastellen verloren)
    const num = (id, old) => { const v = parseFloat($(id).value); return isFinite(v) && Math.round(v) !== Math.round(old) ? Math.max(8, Math.min(80, v)) : old; };
    settings.trackPavedKmh = num('setTrackPaved', settings.trackPavedKmh);
    settings.trackUnpavedKmh = num('setTrackUnpaved', settings.trackUnpavedKmh);
    saveSettings();
    syncMute();
    syncKeyNotice();
    installFlow();
    const routingChanged = before.key !== settings.key || before.tolls !== settings.avoidTolls || before.mw !== settings.avoidMotorways || before.fer !== settings.avoidFerries || before.sim !== settings.simulate
      || before.fw !== [settings.tracks, settings.fieldMode, Math.round(settings.trackPavedKmh), Math.round(settings.trackUnpavedKmh)].join();
    if (routingChanged && S.mode === 'preview' && S.dest) planRoute();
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
    document.addEventListener('pointerdown', (e) => { if (!$('top').contains(e.target)) closeResults(); });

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
    syncKeyNotice();
    startGeo();
    if ('serviceWorker' in navigator && location.protocol === 'https:') {
      navigator.serviceWorker.register('sw.js').catch(() => { /* läuft auch ohne */ });
    }
  }

  // Für automatische Tests und zur Fehlersuche in der Konsole.
  window.__navi = { S, settings, C, recheck: () => recheck(true), stopNav, get map() { return map; } };

  init();
})();
