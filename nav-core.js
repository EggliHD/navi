/* Navi – Rechenkern (ohne Karte, ohne Netz). Läuft im Browser und in Node (Tests). */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.NavCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const R = 6371008.8;
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;

  /* ---------- Geometrie (Punkte sind [lon, lat]) ---------- */

  function haversine(a, b) {
    const dLat = rad(b[1] - a[1]);
    const dLon = rad(b[0] - a[0]);
    const s =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }

  function bearing(a, b) {
    const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
    const x =
      Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
      Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }

  function cumulative(pts) {
    const cum = new Float64Array(pts.length);
    for (let i = 1; i < pts.length; i++) cum[i] = cum[i - 1] + haversine(pts[i - 1], pts[i]);
    return cum;
  }

  /* Abstand von p zur Strecke a–b, lokal eben gerechnet (genau genug auf wenige km). */
  function projectOnSegment(p, a, b) {
    const k = Math.cos(rad(p[1]));
    const ax = (a[0] - p[0]) * k, ay = a[1] - p[1];
    const bx = (b[0] - p[0]) * k, by = b[1] - p[1];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let t = len2 > 0 ? -(ax * dx + ay * dy) / len2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const cx = ax + t * dx, cy = ay + t * dy;
    return { t, dist: Math.sqrt(cx * cx + cy * cy) * rad(1) * R };
  }

  function bearingAt(route, idx) {
    const pts = route.pts;
    const a = pts[Math.max(0, Math.min(idx, pts.length - 1))];
    for (let j = idx + 1; j < pts.length; j++) {
      if (haversine(a, pts[j]) > 1) return bearing(a, pts[j]);
    }
    for (let j = idx - 1; j >= 0; j--) {
      if (haversine(pts[j], a) > 1) return bearing(pts[j], a);
    }
    return 0;
  }

  function snap(route, p, from, to) {
    const pts = route.pts, cum = route.cum;
    const lo = Math.max(0, from | 0);
    const hi = Math.min(pts.length - 2, to == null ? pts.length - 2 : to | 0);
    let bi = -1, bt = 0, bd = Infinity;
    for (let i = lo; i <= hi; i++) {
      const r = projectOnSegment(p, pts[i], pts[i + 1]);
      if (r.dist < bd) { bd = r.dist; bi = i; bt = r.t; }
    }
    if (bi < 0) return null;
    const a = pts[bi], b = pts[bi + 1];
    return {
      idx: bi,
      t: bt,
      dist: bd,
      along: cum[bi] + bt * (cum[bi + 1] - cum[bi]),
      point: [a[0] + (b[0] - a[0]) * bt, a[1] + (b[1] - a[1]) * bt],
      bearing: bearingAt(route, bi),
    };
  }

  /* Position auf der Route finden: zuerst nahe am letzten bekannten Punkt, sonst überall. */
  function locate(route, p, lastIdx, maxDist) {
    let near = null;
    if (lastIdx != null && lastIdx >= 0) {
      near = snap(route, p, lastIdx - 8, lastIdx + 250);
      if (near && near.dist <= maxDist) return near;
    }
    const full = snap(route, p, 0);
    if (!near) return full;
    return full && full.dist < near.dist ? full : near;
  }

  function pointAt(route, along) {
    const pts = route.pts, cum = route.cum;
    const total = cum[cum.length - 1];
    const d = along <= 0 ? 0 : along >= total ? total : along;
    let lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (cum[mid] <= d) lo = mid; else hi = mid;
    }
    const seg = cum[hi] - cum[lo];
    const t = seg > 0 ? (d - cum[lo]) / seg : 0;
    const a = pts[lo], b = pts[hi];
    return { idx: lo, point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], bearing: bearingAt(route, lo) };
  }

  /* Zeitachse: Strecke -> Fahrzeit (aus den Abbiegepunkten), für eine brauchbare Restzeit. */
  function buildTimeline(ins, length, time) {
    const tlOff = [0], tlTime = [0];
    for (const i of ins) {
      const lastOff = tlOff[tlOff.length - 1], lastT = tlTime[tlTime.length - 1];
      if (i.off > lastOff + 1 && i.time >= lastT && i.off < length - 1) { tlOff.push(i.off); tlTime.push(i.time); }
    }
    tlOff.push(length);
    tlTime.push(Math.max(time, tlTime[tlTime.length - 1]));
    return { tlOff, tlTime };
  }

  /* ---------- TomTom-Antwort in die interne Form bringen ---------- */

  function normalizeRoute(r) {
    const pts = [];
    for (const leg of r.legs || []) {
      for (const q of leg.points || []) pts.push([q.longitude, q.latitude]);
    }
    if (pts.length < 2) throw new Error('Route ohne Geometrie');
    const cum = cumulative(pts);
    const length = cum[cum.length - 1];
    const s = r.summary || {};
    const time = s.travelTimeInSeconds || 0;

    const ins = ((r.guidance && r.guidance.instructions) || []).map((i) => {
      const point = i.point ? [i.point.longitude, i.point.latitude] : null;
      let off = i.routeOffsetInMeters || 0;
      if (point && Number.isInteger(i.pointIndex) && i.pointIndex >= 0 && i.pointIndex < pts.length) {
        off = cum[i.pointIndex] + haversine(pts[i.pointIndex], point);
      }
      return {
        off: Math.min(off, length),
        time: i.travelTimeInSeconds || 0,
        maneuver: i.maneuver || '',
        type: i.instructionType || '',
        msg: i.message || '',
        street: i.street || '',
        roadNumbers: i.roadNumbers || [],
        signpost: i.signpostText || '',
        exit: i.exitNumber || '',
        rbExit: i.roundaboutExitNumber,
        angle: i.turnAngleInDecimalDegrees,
        junction: i.junctionType || '',
        side: i.drivingSide || 'RIGHT',
        point,
      };
    });
    ins.sort((a, b) => a.off - b.off);

    const tl = buildTimeline(ins, length, time);
    const tlOff = tl.tlOff, tlTime = tl.tlTime;

    const jams = ((r.sections) || [])
      .filter((x) => x.sectionType === 'TRAFFIC' && Number.isInteger(x.startPointIndex) && Number.isInteger(x.endPointIndex))
      .map((x) => ({
        from: Math.max(0, x.startPointIndex),
        to: Math.min(pts.length - 1, x.endPointIndex),
        mag: x.magnitudeOfDelay == null ? 0 : x.magnitudeOfDelay,
        delay: x.delayInSeconds || 0,
        cat: x.simpleCategory || 'OTHER',
        cause: causeLabel(x),
        id: x.eventId || '',
      }))
      .filter((x) => x.to > x.from);

    // Gesetzliche Höchstgeschwindigkeit je Abschnitt (für die Tempo-Anzeige)
    const limits = ((r.sections) || [])
      .filter((x) => x.sectionType === 'SPEED_LIMIT' && x.maxSpeedLimitInKmh > 0 && Number.isInteger(x.startPointIndex) && Number.isInteger(x.endPointIndex))
      .map((x) => ({ from: Math.max(0, x.startPointIndex), to: Math.min(pts.length - 1, x.endPointIndex), kmh: Math.round(x.maxSpeedLimitInKmh) }))
      .filter((x) => x.to > x.from)
      .sort((a, b) => a.from - b.from);

    return {
      pts, cum, length,
      time,
      delay: s.trafficDelayInSeconds || 0,
      noTraffic: s.noTrafficTravelTimeInSeconds || null,
      ins, tlOff, tlTime, jams, limits,
    };
  }

  /* Ursache einer Verkehrsmeldung als kurzes Wort. Codes nach TPEG2-TEC (tec002:CauseCode). */
  const CAUSES = {
    1: 'Stau', 2: 'Unfall', 3: 'Baustelle', 4: 'Fahrbahnverengung', 5: 'Strasse gesperrt', 6: 'Glätte', 7: 'Aquaplaning',
    8: 'Brand', 9: 'Gefährliche Fahrbedingungen', 10: 'Gegenstände auf der Fahrbahn', 11: 'Tiere auf der Fahrbahn',
    12: 'Personen auf der Fahrbahn', 13: 'Pannenfahrzeug', 14: 'Falschfahrer', 15: 'Bergungsarbeiten', 16: 'Verkehrsbeschränkung',
    17: 'Unwetter', 18: 'Schlechte Sicht', 19: 'Starker Niederschlag', 20: 'Personen gefährden den Verkehr', 22: 'Geänderte Verkehrsführung',
    23: 'Grossveranstaltung', 26: 'Langsame Fahrzeuge', 27: 'Gefährliches Stauende', 28: 'Brandgefahr', 29: 'Verzögerung',
    31: 'Technische Störung',
    // 30 (Polizeikontrolle) fehlt mit Absicht: vor Kontrollen zu warnen ist in der Schweiz verboten.
  };
  const SIMPLE = { JAM: 'Stau', ROAD_WORK: 'Baustelle', ROAD_CLOSURE: 'Sperrung', OTHER: 'Verkehrsbehinderung' };

  function causeLabel(section) {
    const causes = (section.tec && section.tec.causes) || [];
    let label = '';
    for (const c of causes) {
      const l = CAUSES[c.mainCauseCode];
      if (!l) continue;
      if (!label || label === 'Stau' || label === 'Verzögerung') label = l;   // die genauere Ursache gewinnt
    }
    return label || SIMPLE[section.simpleCategory] || SIMPLE.OTHER;
  }

  /* Höchstgeschwindigkeit an der Stelle along (Meter ab Start) oder null, wenn unbekannt. */
  function limitAt(route, along) {
    const ls = route.limits || [];
    for (let i = 0; i < ls.length; i++) {
      if (along < route.cum[ls[i].from]) return null;
      if (along < route.cum[ls[i].to]) return ls[i].kmh;
    }
    return null;
  }

  /* Nächste Meldung voraus, die sich lohnt zu nennen: Verzögerung ab 1 min, Sperrung oder Gefahr. */
  function nextEvent(route, along) {
    let best = null;
    for (const j of route.jams || []) {
      const start = route.cum[j.from];
      if (route.cum[j.to] <= along) continue;
      const worth = j.delay >= 60 || j.mag === 4 || (j.cause !== 'Stau' && j.cause !== 'Verzögerung' && j.cause !== 'Verkehrsbehinderung');
      if (!worth) continue;
      if (!best || start < best.start) best = { jam: j, start, dist: Math.max(0, start - along) };
    }
    return best;
  }

  function eventText(jam) {
    if (jam.mag === 4 && jam.delay < 60) return jam.cause;
    return jam.delay >= 60 ? jam.cause + ', etwa ' + spokenMinutes(jam.delay) + ' Verzögerung' : jam.cause;
  }

  function spokenMinutes(sec) {
    const min = Math.max(1, Math.round(sec / 60));
    return min === 1 ? 'eine Minute' : min + ' Minuten';
  }

  function timeAt(route, along) {
    const o = route.tlOff, t = route.tlTime;
    if (along <= 0) return 0;
    if (along >= o[o.length - 1]) return t[t.length - 1];
    let lo = 0, hi = o.length - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (o[mid] <= along) lo = mid; else hi = mid;
    }
    const span = o[hi] - o[lo];
    return span > 0 ? t[lo] + ((along - o[lo]) / span) * (t[hi] - t[lo]) : t[lo];
  }

  const remainingTime = (route, along) => Math.max(0, route.time - timeAt(route, along));
  const remainingDist = (route, along) => Math.max(0, route.length - along);

  /* Tempo, das die Route an dieser Stelle erwartet (m/s) – für die Simulation. */
  function expectedSpeed(route, along) {
    const o = route.tlOff, t = route.tlTime;
    let i = 0;
    while (i < o.length - 2 && o[i + 1] <= along) i++;
    const dt = t[i + 1] - t[i], dd = o[i + 1] - o[i];
    const v = dt > 0 ? dd / dt : route.time > 0 ? route.length / route.time : 13.9;
    return Math.max(2, Math.min(45, v));
  }

  function nextInstruction(route, along) {
    for (let i = 0; i < route.ins.length; i++) {
      const ins = route.ins[i];
      if (ins.type === 'LOCATION_DEPARTURE' || ins.maneuver === 'DEPART') continue;
      if (ins.off > along + 8) return { i, ins, dist: ins.off - along, then: route.ins[i + 1] || null };
    }
    return null;
  }

  /* ---------- Routen vergleichen ---------- */

  /* Anteil von cand (0..1), der auf ref liegt. Stichproben entlang cand, Toleranz in Metern. */
  function overlap(cand, ref, refFromIdx, tol) {
    const tolM = tol || 40;
    const n = Math.max(20, Math.min(80, Math.round(cand.length / 150)));
    let hit = 0, win = Math.max(0, (refFromIdx | 0) - 8);
    for (let k = 1; k <= n; k++) {
      const p = pointAt(cand, (cand.length * k) / (n + 1)).point;
      let s = snap(ref, p, win, win + 400);
      if (!s || s.dist > tolM) s = snap(ref, p, 0);
      if (s && s.dist <= tolM) { hit++; win = s.idx; }
    }
    return hit / n;
  }

  /* Wie weit (in Metern ab Start von cand) laufen cand und ref gemeinsam? Geprüft bis limit. */
  function sharedPrefix(cand, ref, refFromIdx, limit, tol) {
    const tolM = tol || 40;
    const step = 25;
    const from = Math.max(0, (refFromIdx | 0) - 8);
    const max = Math.min(limit, cand.length);
    for (let d = step; d <= max; d += step) {
      const p = pointAt(cand, d).point;
      const s = snap(ref, p, from, from + 2000);
      if (!s || s.dist > tolM) return d - step;
    }
    return max;
  }

  /*
   * Entscheidet nach einer Verkehrsabfrage, was mit der laufenden Route passiert.
   * fresh[0] ist die aktuell schnellste Route ab Standort, danach Alternativen.
   *   refresh – gleiche Strecke, nur Zeiten/Staus auffrischen
   *   switch  – auf die schnellere Strecke wechseln
   *   keep    – nichts tun (Abzweigung wäre zu knapp vor dem Fahrzeug)
   */
  function decide(current, prog, fresh, speed, opts) {
    const o = Object.assign({ same: 0.9, minGainSec: 90, minGainRel: 0.03 }, opts || {});
    if (!fresh || !fresh.length) return { action: 'keep', reason: 'empty' };
    const best = fresh[0];
    const idx = prog ? prog.idx : 0;
    const along = prog ? prog.along : 0;

    if (overlap(best, current, idx) >= o.same) return { action: 'refresh', route: best, gain: 0 };

    let cur = null;
    for (let i = 1; i < fresh.length; i++) {
      if (overlap(fresh[i], current, idx) >= o.same) { cur = fresh[i]; break; }
    }
    const need = Math.max(o.minGainSec, best.time * o.minGainRel);
    const lead = Math.max(150, (speed || 0) * 10);
    const tooClose = sharedPrefix(best, current, idx, lead + 50) < lead;

    if (cur) {
      const gain = cur.time - best.time;
      if (gain < need) return { action: 'refresh', route: cur, gain, reason: 'gain-too-small' };
      if (tooClose) return { action: 'refresh', route: cur, gain, reason: 'too-close' };
      return { action: 'switch', route: best, gain };
    }
    if (tooClose) return { action: 'keep', reason: 'too-close' };
    return { action: 'switch', route: best, gain: remainingTime(current, along) - best.time, estimated: true };
  }

  /* ---------- Route ab einem Punkt (Antworten kommen an, wenn das Auto schon weiter ist) ---------- */

  function trimStart(route, along) {
    if (!(along > 1) || along >= route.length - 1) return route;
    const at = pointAt(route, along);
    const cut = at.idx + 1;                       // erster Punkt, der bleibt
    const pts = [at.point].concat(route.pts.slice(cut));
    if (pts.length < 2) return route;
    const cum = cumulative(pts);
    const length = cum[cum.length - 1];
    const t0 = timeAt(route, along);
    const shift = (i) => Math.max(0, i - cut + 1);
    const ins = route.ins
      .filter((i) => i.off > along + 1)
      .map((i) => Object.assign({}, i, { off: Math.min(length, i.off - along), time: Math.max(0, i.time - t0) }));
    const jams = route.jams
      .filter((j) => j.to >= cut)
      .map((j) => Object.assign({}, j, { from: shift(j.from), to: shift(j.to) }))
      .filter((j) => j.to > j.from);
    const limits = (route.limits || [])
      .filter((l) => l.to >= cut)
      .map((l) => Object.assign({}, l, { from: shift(l.from), to: shift(l.to) }))
      .filter((l) => l.to > l.from);
    const tracks = (route.tracks || [])
      .filter((t) => t.offTo > along + 5)
      .map((t) => {
        const offFrom = Math.max(0, t.offFrom - along), offTo = Math.min(length, t.offTo - along);
        const k = t.length > 0 ? (offTo - offFrom) / t.length : 1;
        return Object.assign({}, t, { from: shift(t.from), to: shift(t.to), offFrom, offTo, length: offTo - offFrom, time: t.time * k });
      });
    const time = Math.max(0, route.time - t0);
    const tl = buildTimeline(ins, length, time);
    return Object.assign({}, route, { pts, cum, length, time, ins, jams, limits, tracks, tlOff: tl.tlOff, tlTime: tl.tlTime });
  }

  /* ---------- Feldwege: Kartendaten-Route (BRouter) lesen und mit Strassen-Etappen zusammensetzen ---------- */

  const TRACK_EXTRA = 6; // Sekunden Zuschlag je Feldweg für Ein- und Ausfahrt

  const angleDiff = (from, to) => ((to - from + 540) % 360) - 180; // + = nach rechts

  function maneuverFromAngle(a) {
    const abs = Math.abs(a);
    if (abs < 25) return 'STRAIGHT';
    const side = a > 0 ? 'RIGHT' : 'LEFT';
    if (abs < 55) return 'BEAR_' + side;
    if (abs <= 135) return 'TURN_' + side;
    return 'SHARP_' + side;
  }

  function turnPhrase(maneuver) {
    switch (maneuver) {
      case 'TURN_LEFT': return 'Biegen Sie links ab';
      case 'TURN_RIGHT': return 'Biegen Sie rechts ab';
      case 'SHARP_LEFT': return 'Biegen Sie scharf links ab';
      case 'SHARP_RIGHT': return 'Biegen Sie scharf rechts ab';
      case 'BEAR_LEFT': case 'KEEP_LEFT': return 'Halten Sie sich links';
      case 'BEAR_RIGHT': case 'KEEP_RIGHT': return 'Halten Sie sich rechts';
      case 'MOTORWAY_EXIT_LEFT': return 'Nehmen Sie die Ausfahrt links';
      case 'MOTORWAY_EXIT_RIGHT': return 'Nehmen Sie die Ausfahrt rechts';
      case 'MAKE_UTURN': return 'Bitte wenden';
      default: return 'Fahren Sie geradeaus';
    }
  }

  function startBearing(pts) {
    for (let j = 1; j < pts.length; j++) if (haversine(pts[0], pts[j]) > 3) return bearing(pts[0], pts[j]);
    return 0;
  }
  function endBearing(pts) {
    const last = pts[pts.length - 1];
    for (let j = pts.length - 2; j >= 0; j--) if (haversine(pts[j], last) > 3) return bearing(pts[j], last);
    return 0;
  }

  const PAVED = /(^|\s)(tracktype=grade1|surface=(paved|asphalt|concrete|concrete:plates|concrete:lanes|paving_stones|sett))(\s|$)/;
  // Innerorts, so gut es die Kartendaten hergeben: Wohnstrassen, Tempo 50 und weniger, beleuchtet, erkannte Ortschaft
  const VILLAGE = /(^|\s)(highway=(residential|living_street)|maxspeed=(50|30|20|40|10|urban)|lit=yes|estimated_town_class=\d)(\s|$)/;
  const MAXSPEED = /(^|\s)maxspeed=(\d+)(\s|$)/;

  /*
   * BRouter-Antwort (GeoJSON) lesen. Liefert die Geometrie und die Feldweg-Abschnitte:
   * sections = [{ from, to, length, kinds: { paved, unpaved } }] (from/to = Punktindizes).
   */
  function parseBrouter(gj) {
    const f = gj && gj.features && gj.features[0];
    if (!f || !f.geometry || !Array.isArray(f.geometry.coordinates) || f.geometry.coordinates.length < 2) throw new Error('BRouter: keine Route');
    const pts = f.geometry.coordinates.map((c) => [c[0], c[1]]);
    const cum = cumulative(pts);
    const props = f.properties || {};
    const msg = props.messages || [];
    const head = msg[0] || [];
    const iLon = head.indexOf('Longitude'), iLat = head.indexOf('Latitude'), iTags = head.indexOf('WayTags');

    // Jede Zeile beschreibt ein Wegstück bis zu ihrem Endpunkt; den Endpunkt in der Geometrie suchen.
    const rows = [];
    let cursor = 0;
    if (iLon >= 0 && iLat >= 0 && iTags >= 0) {
      for (let r = 1; r < msg.length; r++) {
        const lon = Number(msg[r][iLon]) / 1e6, lat = Number(msg[r][iLat]) / 1e6;
        let end = -1;
        for (let i = cursor; i < pts.length; i++) {
          if (Math.abs(pts[i][0] - lon) < 2.5e-6 && Math.abs(pts[i][1] - lat) < 2.5e-6) { end = i; break; }
        }
        if (end < 0) continue;
        const tags = String(msg[r][iTags] || '');
        const ms = MAXSPEED.exec(tags);
        rows.push({
          from: cursor, to: end, len: cum[end] - cum[cursor],
          track: /(^|\s)highway=track(\s|$)/.test(tags), paved: PAVED.test(tags),
          village: VILLAGE.test(tags), kmh: ms ? Number(ms[2]) : 0,
        });
        cursor = end;
      }
    }

    const sections = [];
    let cur = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      if (row.track) {
        if (!cur) cur = { from: row.from, to: row.to, kinds: { paved: 0, unpaved: 0 } };
        cur.to = row.to;
        cur.kinds[row.paved ? 'paved' : 'unpaved'] += row.len;
      } else if (cur) {
        // kurze Strassenquerung zwischen zwei Feldweg-Stücken gehört zum selben Abschnitt
        const next = rows[i + 1];
        if (row.len <= 40 && next && next.track) { cur.to = row.to; cur.kinds.paved += row.len; }
        else { sections.push(cur); cur = null; }
      }
    }
    if (cur) sections.push(cur);
    for (const s of sections) s.length = cum[s.to] - cum[s.from];

    const hints = (props.voicehints || []).map((h) => ({ idx: h[0], cmd: h[1], exit: h[2], angle: Number(h[4]) || 0 }));
    // Fahrzeit bis zu jedem Punkt, wie sie der Dienst rechnet (ein Wert je Punkt)
    const times = Array.isArray(f.properties.times) && f.properties.times.length === pts.length ? f.properties.times.map(Number) : null;
    return { pts, cum, length: cum[cum.length - 1], time: Number(props['total-time']) || 0, sections: sections.filter((s) => s.length >= 80), hints, rows, times };
  }

  /* Fahrzeit auf einem Feldweg-Abschnitt mit den (gelernten) Tempi in km/h. */
  function trackTime(kinds, speeds) {
    return kinds.paved / (speeds.paved / 3.6) + kinds.unpaved / (speeds.unpaved / 3.6) + TRACK_EXTRA;
  }

  /*
   * Zusammengesetzte Route: Strassen-Etappen (TomTom, mit Verkehr) und dazwischen Feldweg-Abschnitte.
   * legs.length === secs.length + 1. Gibt null zurück, wenn die Etappen nicht an die Feldwege anschliessen.
   */
  function buildHybrid(br, secs, legs, speeds, maxGap) {
    if (!secs.length || legs.length !== secs.length + 1) return null;
    const gap = maxGap || 40;
    const pts = [], legAt = [], trackAt = [];
    for (let i = 0; i < legs.length; i++) {
      const start = pts.length;
      for (const p of legs[i].pts) pts.push(p);
      legAt.push({ start, end: pts.length - 1 });
      if (i < secs.length) {
        const s = secs[i];
        if (haversine(pts[pts.length - 1], br.pts[s.from]) > gap) return null;        // Etappe endet nicht am Feldweg
        if (haversine(legs[i + 1].pts[0], br.pts[s.to]) > gap) return null;            // nächste Etappe beginnt nicht an seinem Ende
        const ts = pts.length;
        for (let k = s.from; k <= s.to; k++) pts.push(br.pts[k]);
        trackAt.push({ start: ts, end: pts.length - 1 });
      }
    }
    const cum = cumulative(pts);
    const length = cum[cum.length - 1];
    const ins = [], jams = [], limits = [], tracks = [];
    let t = 0, delay = 0;
    const turn = (maneuver, angle, suffix, street, off, time, point) => ({
      off, time, maneuver, type: 'TURN', msg: turnPhrase(maneuver) + (suffix ? ' ' + suffix : ''), street: street || '',
      roadNumbers: [], signpost: '', exit: '', rbExit: undefined, angle, junction: 'REGULAR', side: 'RIGHT', point,
    });

    for (let i = 0; i < legs.length; i++) {
      const leg = legs[i], la = legAt[i], off0 = cum[la.start];
      for (const x of leg.ins) {
        if (x.type === 'LOCATION_DEPARTURE' || x.maneuver === 'DEPART') continue;
        if (isArrival(x) && i < legs.length - 1) continue;
        ins.push(Object.assign({}, x, { off: Math.min(length, off0 + x.off), time: t + x.time }));
      }
      for (const j of leg.jams) jams.push(Object.assign({}, j, { from: j.from + la.start, to: j.to + la.start }));
      for (const l of leg.limits || []) limits.push({ from: l.from + la.start, to: l.to + la.start, kmh: l.kmh });
      delay += leg.delay || 0;
      t += leg.time;
      if (i >= secs.length) break;

      const s = secs[i], ta = trackAt[i];
      const trackPts = pts.slice(ta.start, ta.end + 1);
      const offA = cum[ta.start], offB = cum[ta.end], len = offB - offA;
      const time = trackTime(s.kinds, speeds);
      const aIn = angleDiff(endBearing(leg.pts), startBearing(trackPts));
      ins.push(turn(maneuverFromAngle(aIn), aIn, 'auf den Feldweg', 'Feldweg', offA, t, pts[ta.start]));
      for (const h of br.hints) {
        if (h.idx <= s.from || h.idx >= s.to) continue;
        const man = maneuverFromAngle(h.angle);
        if (man === 'STRAIGHT') continue;
        const off = cum[ta.start + (h.idx - s.from)];
        ins.push(turn(man, h.angle, '', 'Feldweg', off, t + (len > 0 ? ((off - offA) / len) * time : 0), pts[ta.start + (h.idx - s.from)]));
      }
      t += time;
      const next = legs[i + 1];
      const dep = next.ins.find((x) => x.type === 'LOCATION_DEPARTURE' || x.maneuver === 'DEPART');
      const street = (dep && dep.street) || '';
      const aOut = angleDiff(endBearing(trackPts), startBearing(next.pts));
      ins.push(turn(maneuverFromAngle(aOut), aOut, street ? 'auf ' + street : 'auf die Strasse', street, offB, t, pts[ta.end]));
      tracks.push({ from: ta.start, to: ta.end, offFrom: offA, offTo: offB, length: len, time, kinds: s.kinds, v: len / Math.max(1, time - TRACK_EXTRA) });
    }
    ins.sort((a, b) => a.off - b.off);
    const tl = buildTimeline(ins, length, t);
    return { pts, cum, length, time: t, delay, noTraffic: null, ins, tlOff: tl.tlOff, tlTime: tl.tlTime, jams, limits, tracks, hybrid: true };
  }

  const trackLength = (route) => (route.tracks || []).reduce((sum, t) => sum + t.length, 0);

  /*
   * Stück der Route rund um ein Manöver (off = Meter ab Start), für den Abbiegepfeil auf der Karte.
   * Gibt { line: [[lon, lat], …], tip, bearing } zurück oder null, wenn zu wenig Strecke da ist.
   */
  function turnArrow(route, off, before, after) {
    const a = Math.max(0, off - (before == null ? 40 : before));
    const b = Math.min(route.length, off + (after == null ? 45 : after));
    if (!(b - a > 15)) return null;
    const pa = pointAt(route, a), pb = pointAt(route, b);
    const raw = [pa.point];
    for (let i = pa.idx + 1; i <= pb.idx; i++) raw.push(route.pts[i]);
    raw.push(pb.point);
    const pts = raw.filter((p, i) => i === 0 || haversine(p, raw[i - 1]) > 0.3);
    if (pts.length < 2) return null;
    return { line: pts, tip: pts[pts.length - 1], bearing: endBearing(pts) };
  }

  /*
   * Feldweg-Modus: Die ganze Strecke stammt aus den Kartendaten (BRouter), nicht nur die Feldwege.
   * Fahrzeit: auf Feldwegen mit den (gelernten) Tempi, auf Strassen die Zeit des Dienstes mal roadFactor
   * (er rechnet mit freier Fahrt am Tempolimit). Kein Live-Verkehr, keine Strassennamen.
   */
  const HINT_MANEUVER = {
    2: 'TURN_LEFT', 3: 'BEAR_LEFT', 4: 'SHARP_LEFT', 5: 'TURN_RIGHT', 6: 'BEAR_RIGHT', 7: 'SHARP_RIGHT',
    8: 'KEEP_LEFT', 9: 'KEEP_RIGHT', 10: 'SHARP_LEFT', 11: 'SHARP_RIGHT', 15: 'MAKE_UTURN',   // 10/11 = Spitzkehre in einen anderen Weg, 15 = wenden
    17: 'MOTORWAY_EXIT_LEFT', 18: 'MOTORWAY_EXIT_RIGHT',
  };

  function buildFieldRoute(br, speeds, roadFactor) {
    const pts = br.pts, cum = br.cum, n = pts.length, length = br.length;
    if (n < 2 || !(length > 0)) return null;
    const k = roadFactor || 1.1;
    const rowOf = new Array(n - 1).fill(null);          // Wegstück je Teilstrecke i -> i+1
    for (const row of br.rows || []) for (let i = row.from; i < row.to && i < n - 1; i++) rowOf[i] = row;
    const vTrack = (row) => (row.paved ? speeds.paved : speeds.unpaved) / 3.6;

    const t = new Array(n).fill(0);
    let village = 0, wasTrack = false;
    for (let i = 0; i < n - 1; i++) {
      const row = rowOf[i], d = cum[i + 1] - cum[i];
      let dt;
      if (row && row.track) {
        dt = d / vTrack(row) + (wasTrack ? 0 : TRACK_EXTRA);
      } else if (br.times) {
        dt = Math.max(0, br.times[i + 1] - br.times[i]) * k;
      } else {
        dt = (d / ((row && row.kmh ? row.kmh : 50) / 3.6)) * k;
      }
      if (row && !row.track && row.village) village += d;
      wasTrack = !!(row && row.track);
      t[i + 1] = t[i] + dt;
    }
    const time = t[n - 1];

    const mk = (off, at, maneuver, angle, msg, street, extra) => Object.assign({
      off, time: at, maneuver, type: 'TURN', msg, street: street || '', roadNumbers: [], signpost: '', exit: '',
      rbExit: undefined, angle, junction: 'REGULAR', side: 'RIGHT', point: null,
    }, extra || {});
    const ins = [];
    for (const h of br.hints || []) {
      if (!(h.idx > 0) || h.idx >= n - 1) continue;
      const before = rowOf[h.idx - 1], after = rowOf[h.idx];
      const toTrack = !!(after && after.track), fromTrack = !!(before && before.track);
      const point = pts[h.idx];
      if (h.cmd === 13 || h.cmd === 14) {
        const a = h.angle, abs = Math.abs(a);
        const man = abs > 150 ? 'ROUNDABOUT_BACK' : abs < 45 ? 'ROUNDABOUT_CROSS' : a > 0 ? 'ROUNDABOUT_RIGHT' : 'ROUNDABOUT_LEFT';
        ins.push(mk(cum[h.idx], t[h.idx], man, a, '', '', { junction: 'ROUNDABOUT', rbExit: h.exit || undefined, point }));
        continue;
      }
      const man = HINT_MANEUVER[h.cmd];
      if (!man) continue;                                  // geradeaus, Luftlinie, unbekannt
      const suffix = toTrack && !fromTrack ? ' auf den Feldweg' : fromTrack && !toTrack ? ' auf die Strasse' : '';
      ins.push(mk(cum[h.idx], t[h.idx], man, h.angle, turnPhrase(man) + suffix, toTrack ? 'Feldweg' : '', { point }));
    }
    // Kleinkram weglassen: «halten Sie sich …» direkt vor der nächsten Anweisung oder gleich nach einem Kreisel
    const soft = (x) => /^(BEAR|KEEP)_/.test(x.maneuver);
    for (let i = ins.length - 1; i >= 0; i--) {
      if (!soft(ins[i])) continue;
      const prev = ins[i - 1], next = ins[i + 1];
      if ((next && next.off - ins[i].off < 40) || (prev && prev.junction === 'ROUNDABOUT' && ins[i].off - prev.off < 80)) ins.splice(i, 1);
    }
    ins.push(mk(length, time, 'ARRIVE', 0, 'Sie haben Ihr Ziel erreicht', '', { type: 'LOCATION_ARRIVAL', point: pts[n - 1] }));

    // Tempolimit, wo es in der Karte steht (auf Feldwegen und ohne Eintrag bleibt das Schild weg)
    const limits = [];
    for (const row of br.rows || []) {
      if (row.track || !(row.kmh > 0) || row.to <= row.from) continue;
      const last = limits[limits.length - 1];
      if (last && last.kmh === row.kmh && last.to === row.from) last.to = row.to;
      else limits.push({ from: row.from, to: row.to, kmh: row.kmh });
    }

    const tracks = (br.sections || []).map((s) => {
      const len = cum[s.to] - cum[s.from], sec = t[s.to] - t[s.from];
      return { from: s.from, to: s.to, offFrom: cum[s.from], offTo: cum[s.to], length: len, time: sec, kinds: s.kinds, v: len / Math.max(1, sec - TRACK_EXTRA) };
    });

    // Zeitachse direkt aus den Punkten (genauer als aus den Abbiegepunkten)
    const tlOff = [0], tlTime = [0];
    for (let i = 1; i < n; i++) {
      if (cum[i] > tlOff[tlOff.length - 1] + 1) { tlOff.push(cum[i]); tlTime.push(t[i]); }
    }
    if (tlOff[tlOff.length - 1] < length) { tlOff.push(length); tlTime.push(time); }
    else tlTime[tlTime.length - 1] = time;

    return { pts, cum, length, time, delay: 0, noTraffic: null, ins, tlOff, tlTime, jams: [], limits, tracks, hybrid: true, field: true, village };
  }

  /*
   * Aus einer echten Fahrt lernen: vAct = gefahrenes Tempo, vPred = erwartetes Tempo (beide m/s),
   * kinds = Meter je Belag. Gibt die neuen Tempi in km/h zurück.
   */
  function learnTrackSpeeds(speeds, kinds, vAct, vPred) {
    const total = (kinds.paved || 0) + (kinds.unpaved || 0);
    if (!(total > 0) || !(vAct > 0) || !(vPred > 0)) return null;
    const ratio = Math.max(0.5, Math.min(2, vAct / vPred));
    const out = {};
    for (const k of ['paved', 'unpaved']) {
      const share = (kinds[k] || 0) / total;
      const v = speeds[k] + 0.4 * share * (speeds[k] * ratio - speeds[k]);
      out[k] = Math.round(Math.max(8, Math.min(80, v)) * 10) / 10;
    }
    return out;
  }

  /* ---------- Verkehrsmeldungen für die Karte (TomTom Incident Details) ---------- */

  const INCIDENT = {
    1: 'Unfall', 2: 'Nebel', 3: 'Gefahr', 4: 'Starker Regen', 5: 'Glätte', 6: 'Stau', 7: 'Fahrstreifen gesperrt',
    8: 'Strasse gesperrt', 9: 'Baustelle', 10: 'Starker Wind', 11: 'Überschwemmung', 14: 'Pannenfahrzeug',
  };

  function normalizeIncidents(json) {
    const out = [];
    for (const f of (json && json.incidents) || []) {
      const p = f.properties || {}, g = f.geometry || {};
      let pts = [];
      if (g.type === 'Point' && Array.isArray(g.coordinates)) pts = [g.coordinates];
      else if (g.type === 'LineString' && Array.isArray(g.coordinates)) pts = g.coordinates;
      if (!pts.length || !Array.isArray(pts[0])) continue;
      const cat = Number(p.iconCategory);
      const ev = (p.events || []).map((e) => e && e.description).filter(Boolean);
      // Meldungen zu Polizei- oder Tempokontrollen nicht anzeigen (in der Schweiz verboten).
      if (/polizei|kontroll|radar|blitzer|police|speed (check|camera|trap)/i.test(ev.join(' '))) continue;
      out.push({
        id: String(p.id || pts[0].join(',')),
        cat,
        title: INCIDENT[cat] || 'Verkehrsmeldung',
        text: ev.join('. '),
        from: p.from || '', to: p.to || '',
        delay: Number(p.delay) || 0,
        length: Number(p.length) || 0,
        roads: Array.isArray(p.roadNumbers) ? p.roadNumbers.slice(0, 3) : [],
        at: [Number(pts[0][0]), Number(pts[0][1])],
      });
    }
    return out;
  }

  /* Rechteck um einen Punkt für die Abfrage: halbe Kantenlänge in km (der Dienst erlaubt höchstens 10'000 km²). */
  function incidentBbox(center, halfKm) {
    const h = Math.min(45, Math.max(2, halfKm));
    const dLat = h / 111.32, dLon = h / (111.32 * Math.max(0.2, Math.cos(rad(center[1]))));
    return [center[0] - dLon, center[1] - dLat, center[0] + dLon, center[1] + dLat].map((v) => Math.round(v * 1e5) / 1e5);
  }

  /* ---------- Ansagen ---------- */

  function thresholds(speed) {
    if (speed >= 25) return [2000, 500];   // ab ca. 90 km/h
    if (speed >= 14) return [700, 200];    // ab ca. 50 km/h
    return [250];
  }

  /*
   * st = { last: Infinity, now: false } je Manöver. Gibt null oder
   * { stage: 'now' } / { stage: <Meter> } zurück und führt st nach.
   */
  function pickAnnouncement(dist, speed, st) {
    const now = Math.max(35, (speed || 0) * 3.5);
    if (dist <= now) {
      if (st.now) return null;
      st.now = true; st.last = Math.min(st.last, dist);
      return { stage: 'now' };
    }
    if (dist < now * 1.8) return null;
    let stage = null;
    for (const t of thresholds(speed || 0)) if (dist <= t) stage = t;
    if (stage == null) return null;
    if (!(stage < st.last * 0.6)) return null;
    st.last = dist;
    return { stage };
  }

  const isArrival = (ins) => /^ARRIVE|^WAYPOINT/.test(ins.maneuver) || ins.type === 'LOCATION_ARRIVAL';

  function spokenDistance(m) {
    if (m >= 950) {
      const km = Math.round(m / 100) / 10;
      const txt = Number.isInteger(km) ? String(km) : String(km).replace('.', ',');
      return txt === '1' ? 'einem Kilometer' : txt + ' Kilometern';
    }
    const r = Math.max(50, Math.round(m / 50) * 50);
    return r + ' Metern';
  }

  function announcementText(ins, dist, stage) {
    if (isArrival(ins)) {
      if (stage === 'now') return null; // die Ankunft selbst sagt die App an
      const side = ins.maneuver === 'ARRIVE_LEFT' ? ' auf der linken Seite' : ins.maneuver === 'ARRIVE_RIGHT' ? ' auf der rechten Seite' : '';
      return 'In ' + spokenDistance(dist) + ' erreichen Sie Ihr Ziel' + side + '.';
    }
    const msg = (ins.msg || '').trim() || fallbackMessage(ins);
    if (stage === 'now') return msg;
    return 'In ' + spokenDistance(dist) + ': ' + msg;
  }

  function fallbackMessage(ins) {
    const k = maneuverKind(ins);
    if (k.type === 'roundabout') return 'Im Kreisverkehr die ' + (k.exit ? k.exit + '. ' : '') + 'Ausfahrt nehmen.';
    if (k.type === 'uturn') return 'Bitte wenden.';
    if (k.type === 'arrow') {
      if (k.angle >= 60) return 'Rechts abbiegen.';
      if (k.angle <= -60) return 'Links abbiegen.';
      if (k.angle > 0) return 'Rechts halten.';
      if (k.angle < 0) return 'Links halten.';
    }
    return 'Geradeaus weiterfahren.';
  }

  /* Für das Pfeilsymbol. angle: 0 = geradeaus, + = rechts, - = links. */
  function maneuverKind(ins) {
    const m = ins.maneuver || '';
    const sign = typeof ins.angle === 'number' && ins.angle !== 0 ? Math.sign(ins.angle) : ins.side === 'LEFT' ? -1 : 1;
    if (isArrival(ins)) return { type: 'arrive' };
    if (m.startsWith('ROUNDABOUT') || ins.junction === 'ROUNDABOUT') {
      const dir = m === 'ROUNDABOUT_RIGHT' ? 90 : m === 'ROUNDABOUT_LEFT' ? -90 : m === 'ROUNDABOUT_BACK' ? 180 : 0;
      return { type: 'roundabout', exit: ins.rbExit || null, dir };
    }
    if (m === 'MAKE_UTURN' || m === 'TRY_MAKE_UTURN') return { type: 'uturn' };
    switch (m) {
      case 'TURN_RIGHT': return { type: 'arrow', angle: 90 };
      case 'TURN_LEFT': return { type: 'arrow', angle: -90 };
      case 'SHARP_RIGHT': return { type: 'arrow', angle: 135 };
      case 'SHARP_LEFT': return { type: 'arrow', angle: -135 };
      case 'KEEP_RIGHT': case 'BEAR_RIGHT': case 'MOTORWAY_EXIT_RIGHT': return { type: 'arrow', angle: 40 };
      case 'KEEP_LEFT': case 'BEAR_LEFT': case 'MOTORWAY_EXIT_LEFT': return { type: 'arrow', angle: -40 };
      case 'TAKE_EXIT': case 'SWITCH_PARALLEL_ROAD': case 'SWITCH_MAIN_ROAD': return { type: 'arrow', angle: 40 * sign };
      case 'ENTER_MOTORWAY': case 'ENTER_FREEWAY': case 'ENTER_HIGHWAY': case 'ENTRANCE_RAMP':
        return { type: 'arrow', angle: typeof ins.angle === 'number' && Math.abs(ins.angle) > 15 ? 40 * Math.sign(ins.angle) : 0 };
      default: return { type: 'arrow', angle: 0 };
    }
  }

  /* ---------- Anzeige ---------- */

  function fmtDist(m) {
    if (m < 0) m = 0;
    if (m < 95) return Math.max(10, Math.round(m / 10) * 10) + ' m';
    if (m < 950) return Math.round(m / 50) * 50 + ' m';
    if (m < 9950) return (Math.round(m / 100) / 10).toFixed(1).replace('.', ',') + ' km';
    return Math.round(m / 1000) + ' km';
  }

  function fmtDur(s) {
    const min = Math.max(1, Math.round(s / 60));
    if (min < 60) return min + ' min';
    const h = Math.floor(min / 60), m = min % 60;
    return h + ' h ' + String(m).padStart(2, '0') + ' min';
  }

  function fmtClock(d) {
    return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  /* "46.97, 7.19" oder "46.97 7.19" als Ziel erkennen. */
  function parseCoord(q) {
    const m = /^\s*(-?\d{1,2}[.,]\d{2,})\s*[,; ]\s*(-?\d{1,3}[.,]\d{2,})\s*$/.exec(q || '');
    if (!m) return null;
    const lat = parseFloat(m[1].replace(',', '.')), lon = parseFloat(m[2].replace(',', '.'));
    if (!isFinite(lat) || !isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return null;
    return [lon, lat];
  }

  return {
    haversine, bearing, cumulative, projectOnSegment, bearingAt, snap, locate, pointAt,
    normalizeRoute, timeAt, remainingTime, remainingDist, expectedSpeed, nextInstruction,
    overlap, sharedPrefix, decide,
    limitAt, nextEvent, eventText, causeLabel, spokenMinutes, normalizeIncidents, incidentBbox,
    trimStart, parseBrouter, buildHybrid, buildFieldRoute, turnArrow, trackTime, trackLength, learnTrackSpeeds, maneuverFromAngle, angleDiff, TRACK_EXTRA,
    thresholds, pickAnnouncement, announcementText, spokenDistance, maneuverKind, isArrival,
    fmtDist, fmtDur, fmtClock, parseCoord,
  };
});
