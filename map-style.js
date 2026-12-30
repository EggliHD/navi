/* Navi – Kartenstil. Macht aus dem Grundstil (OpenFreeMap «Liberty») die Ansichten der App:
   helle Karte, dunkle Karte, Satellit, je mit oder ohne 3D. Dazu kommen die eigenen Ebenen
   (Route, Stau, Feldweg-Abschnitte, Abbiegepfeil). Reine Funktion ohne Karte, damit sie sich prüfen lässt. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NaviStyle = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const EMPTY = { type: 'FeatureCollection', features: [] };

  const SRC = {
    // Luftbild der Schweiz (swisstopo, frei nutzbar mit Quellenangabe, «fair use»)
    satCh: 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg',
    // Weltweites Satellitenbild (Sentinel-2 cloudless von EOX, frei für nicht kommerzielle Nutzung)
    satWorld: 'https://tiles.maps.eox.at/wmts/1.0.0/s2cloudless-2024_3857/default/g/{z}/{y}/{x}.jpg',
    // Höhenmodell (Mapterhorn, offene Daten) für Relief und 3D-Gelände
    dem: 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp',
  };
  const CREDIT = {
    satCh: '© <a href="https://www.swisstopo.admin.ch/" target="_blank" rel="noopener">swisstopo</a>',
    satWorld: '<a href="https://s2maps.eu" target="_blank" rel="noopener">Sentinel-2 cloudless – s2maps.eu</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024)',
    dem: '<a href="https://mapterhorn.com/attribution" target="_blank" rel="noopener">© Mapterhorn</a>',
  };

  /* Farben je Ansicht. Gelb/Braun steht in der ganzen App für Feldwege. */
  const PAL = {
    light: {
      land: '#F3F2EE', residential: '#ECEAE5', wood: '#D3E6C6', grass: '#E0EDD5', park: '#D7E9CA', ice: '#F2F7FA', sand: '#F1E9CF', wetland: '#DCEBE3',
      water: '#A9CBEF', aeroway: '#E6E4E0',
      motorway: '#F7D08A', motorwayCase: '#D9A95B', primary: '#FBEAB5', primaryCase: '#DCC27E',
      secondary: '#FFFFFF', secondaryCase: '#C9C6BF', minor: '#FFFFFF', minorCase: '#D6D3CD',
      path: '#D8D2C6', track: '#9C7443', rail: '#BDBDBD', boundary: '#9A9AA8',
      building: '#E2DFD9', buildingLine: '#D2CEC7', building3d: '#DDDAD4', b3dOpacity: 0.9,
      place: '#18212B', roadName: '#5A6470', waterName: '#4A77A8', halo: '#FFFFFF', haloWidth: 1.3,
      hillShadow: '#6B5D45', hillLight: '#FFFFFF', hillAmount: 0.3,
      sky: { 'sky-color': '#8FC2F6', 'horizon-color': '#DDEBF8', 'fog-color': '#EEF1F3', 'sky-horizon-blend': 0.7, 'horizon-fog-blend': 0.8, 'fog-ground-blend': 0.6, 'atmosphere-blend': 0 },
      routeCase: '#0B3AA6', route: '#2F7BFF', altCase: '#56657C', alt: '#B4C2D8',
    },
    dark: {
      land: '#12181F', residential: '#151C24', wood: '#14241D', grass: '#16261E', park: '#15261D', ice: '#1C2630', sand: '#1E2026', wetland: '#13232A',
      water: '#0D2A44', aeroway: '#1A222B',
      motorway: '#8A7646', motorwayCase: '#3E3520', primary: '#5B6472', primaryCase: '#222A33',
      secondary: '#3B4654', secondaryCase: '#1C232B', minor: '#2D3743', minorCase: '#1A2129',
      path: '#2A323C', track: '#C4A26A', rail: '#3A4551', boundary: '#5A6675',
      building: '#1B232C', buildingLine: '#222B35', building3d: '#242E39', b3dOpacity: 0.92,
      place: '#DCE3EA', roadName: '#9AA6B3', waterName: '#6C9CCB', halo: '#0E141A', haloWidth: 1.3,
      hillShadow: '#000000', hillLight: '#44515F', hillAmount: 0.35,
      sky: { 'sky-color': '#0A1220', 'horizon-color': '#1A2636', 'fog-color': '#141B24', 'sky-horizon-blend': 0.7, 'horizon-fog-blend': 0.8, 'fog-ground-blend': 0.6, 'atmosphere-blend': 0 },
      routeCase: '#0A2F85', route: '#3D86FF', altCase: '#3A4658', alt: '#7C8BA3',
    },
    sat: {
      land: '#0B0F14',
      motorway: 'rgba(255,205,125,0.8)', primary: 'rgba(255,238,180,0.7)', secondary: 'rgba(255,255,255,0.6)', minor: 'rgba(255,255,255,0.45)',
      path: 'rgba(255,255,255,0.3)', track: '#FFE27A', rail: 'rgba(225,225,225,0.5)', boundary: 'rgba(255,255,255,0.75)',
      place: '#FFFFFF', roadName: '#F2F5F8', waterName: '#CFE6FF', halo: 'rgba(8,12,16,0.85)', haloWidth: 1.6,
      sky: { 'sky-color': '#7FB4EE', 'horizon-color': '#CFE0F2', 'fog-color': '#DDE6EE', 'sky-horizon-blend': 0.7, 'horizon-fog-blend': 0.7, 'fog-ground-blend': 0.5, 'atmosphere-blend': 0 },
      routeCase: '#062A7A', route: '#3D8BFF', altCase: '#1E2A3A', alt: '#DCE6F5',
      roadScale: 0.45,
    },
  };

  const widthBy = (extra) => ['interpolate', ['linear'], ['zoom'], 6, 3 + extra, 12, 6 + extra, 16, 10 + extra, 19, 18 + extra];

  /* Linienbreite eines Grundstil-Ausdrucks mit k malnehmen. */
  function scaleWidth(expr, k) {
    if (typeof expr === 'number') return expr * k;
    if (Array.isArray(expr) && expr[0] === 'interpolate') {
      const out = expr.slice(0, 3);
      for (let i = 3; i < expr.length; i += 2) out.push(expr[i], typeof expr[i + 1] === 'number' ? Math.round(expr[i + 1] * k * 100) / 100 : expr[i + 1]);
      return out;
    }
    return expr;
  }

  const ROAD = /^(tunnel|road|bridge)_(.+?)(_casing)?$/;
  function roadColorKey(rest) {
    if (/^motorway/.test(rest)) return 'motorway';
    if (rest === 'trunk_primary') return 'primary';
    if (rest === 'secondary_tertiary') return 'secondary';
    if (rest === 'minor' || rest === 'street' || rest === 'link' || rest === 'service_track') return 'minor';
    if (rest === 'path_pedestrian') return 'path';
    if (/rail/.test(rest)) return 'rail';
    return null;
  }

  // Ebenen des Grundstils, die für eine aufgeräumte Karte wegfallen (Symbole von Läden, Muster, US-Schilder …)
  const DROP = /^(poi_|road_area_pattern$|park_outline$|landuse_hospital$|landuse_school$|highway-shield-us-interstate$|road_shield_us$)/;

  /* Eine Ebene des Grundstils umfärben. Gibt false zurück, wenn sie in dieser Ansicht wegfällt. */
  function restyle(l, P, o) {
    const id = l.id, sat = o.sat;
    if (DROP.test(id)) return false;
    l.paint = l.paint || {};
    if (l.type === 'background') { l.paint['background-color'] = P.land; return true; }
    if (id === 'natural_earth') return o.theme === 'light' && !sat;
    if (l.type === 'fill') {
      if (sat) return false;
      const set = (c, op) => { l.paint['fill-color'] = c; if (op != null) l.paint['fill-opacity'] = op; delete l.paint['fill-outline-color']; };
      if (id === 'park') set(P.park, 1);
      else if (id === 'landuse_residential') set(P.residential, 1);
      else if (id === 'landcover_wood') set(P.wood, 1);
      else if (id === 'landcover_grass' || id === 'landuse_pitch' || id === 'landuse_track' || id === 'landuse_cemetery') set(P.grass, 1);
      else if (id === 'landcover_ice') set(P.ice, 1);
      else if (id === 'landcover_wetland') set(P.wetland, 1);
      else if (id === 'landcover_sand') set(P.sand, 1);
      else if (id === 'water') set(P.water);
      else if (id === 'aeroway_fill') set(P.aeroway, 1);
      else if (id === 'building') {
        l.paint['fill-color'] = P.building; l.paint['fill-outline-color'] = P.buildingLine;
        if (!o.map3d) delete l.maxzoom;                       // ohne 3D bleiben die Gebäude flach sichtbar
      }
      return true;
    }
    if (l.type === 'fill-extrusion') {
      if (sat || !o.map3d) return false;
      l.paint['fill-extrusion-color'] = P.building3d;
      l.paint['fill-extrusion-opacity'] = P.b3dOpacity;
      return true;
    }
    if (l.type === 'line') {
      const m = ROAD.exec(id);
      if (m) {
        const casing = !!m[3], key = roadColorKey(m[2]);
        if (/hatching$/.test(m[2])) return !sat && (l.paint['line-color'] = P.rail, true);
        if (sat) {
          if (casing) return false;
          if (key) l.paint['line-color'] = P[key];
          if (l.paint['line-width'] != null) l.paint['line-width'] = scaleWidth(l.paint['line-width'], P.roadScale);
          return true;
        }
        if (key) l.paint['line-color'] = casing ? (P[key + 'Case'] || P.minorCase) : P[key];
        return true;
      }
      if (/^waterway/.test(id)) { if (sat) return false; l.paint['line-color'] = P.water; return true; }
      if (/^aeroway/.test(id)) { if (sat) return false; l.paint['line-color'] = P.minor; return true; }
      if (/^boundary/.test(id)) { l.paint['line-color'] = P.boundary; return true; }
      return !sat;
    }
    if (l.type === 'symbol') {
      const hasText = l.layout && l.layout['text-field'];
      if (/one_way/.test(id)) return !sat;
      if (!hasText) return true;
      let color = null;
      if (/^label_/.test(id)) color = P.place;
      else if (/^highway-name/.test(id) || id === 'airport') color = P.roadName;
      else if (/water/.test(id)) color = P.waterName;
      if (color) {
        l.paint['text-color'] = color;
        l.paint['text-halo-color'] = P.halo;
        l.paint['text-halo-width'] = P.haloWidth;
      }
      return true;
    }
    if (l.type === 'raster') return !sat;
    return true;
  }

  /* Die eigenen Ebenen der App: andere Routen, Route, Stau, Feldweg-Abschnitte, Abbiegepfeil. */
  function appLayers(P) {
    const round = { 'line-join': 'round', 'line-cap': 'round' };
    const isLine = ['==', ['geometry-type'], 'LineString'], isPoint = ['==', ['geometry-type'], 'Point'];
    return [
      { id: 'alts-case', type: 'line', source: 'alts', layout: round, paint: { 'line-color': P.altCase, 'line-width': widthBy(3), 'line-opacity': 0.7 } },
      { id: 'alts-line', type: 'line', source: 'alts', layout: round, paint: { 'line-color': P.alt, 'line-width': widthBy(0) } },
      { id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': P.routeCase, 'line-width': widthBy(3) } },
      { id: 'route-line', type: 'line', source: 'route', layout: round, paint: { 'line-color': P.route, 'line-width': widthBy(0) } },
      { id: 'jams-line', type: 'line', source: 'jams', layout: round, paint: { 'line-color': ['match', ['get', 'mag'], 1, '#ffa31a', 2, '#f25c05', 3, '#c81e1e', 4, '#4d0d0d', '#ffa31a'], 'line-width': widthBy(0) } },
      // Feldweg-Abschnitte der Route: gelb gestrichelt auf der blauen Linie
      { id: 'tracks-line', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'butt' }, paint: { 'line-color': '#FFD23F', 'line-width': widthBy(-2), 'line-dasharray': [1.4, 1.1] } },
      // Abbiegepfeil an der nächsten Abzweigung
      { id: 'turn-case', type: 'line', source: 'turn', filter: isLine, layout: round, paint: { 'line-color': '#08204D', 'line-width': widthBy(1) } },
      { id: 'turn-line', type: 'line', source: 'turn', filter: isLine, layout: round, paint: { 'line-color': '#FFFFFF', 'line-width': widthBy(-3) } },
      {
        id: 'turn-head', type: 'symbol', source: 'turn', filter: isPoint,
        layout: {
          'icon-image': 'navi-turn-head', 'icon-rotate': ['get', 'bearing'], 'icon-rotation-alignment': 'map', 'icon-pitch-alignment': 'map',
          'icon-allow-overlap': true, 'icon-ignore-placement': true,
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12, 0.4, 16, 0.85, 19, 1.5],
        },
      },
    ];
  }

  /*
   * base: Grundstil (Liberty) oder eine Notlösung ohne Vektordaten.
   * o: { theme: 'light'|'dark', sat, satCh, map3d, terrain, flowTpl }
   */
  function build(base, o) {
    const s = JSON.parse(JSON.stringify(base));
    const P = PAL[o.sat ? 'sat' : o.theme === 'dark' ? 'dark' : 'light'];
    const hasVector = !!(s.sources && s.sources.openmaptiles);
    s.sources = s.sources || {};

    let layers = [];
    for (const l of s.layers || []) if (restyle(l, P, o)) layers.push(l);
    if (!layers.some((l) => l.type === 'background')) layers.unshift({ id: 'navi-bg', type: 'background', paint: { 'background-color': P.land } });

    const firstRoad = () => layers.findIndex((l) => l.type === 'line' && l['source-layer'] === 'transportation');
    const lastRoad = () => layers.reduce((a, l, i) => (l.type === 'line' && l['source-layer'] === 'transportation' ? i : a), -1);

    // Satellitenbild direkt über dem Hintergrund
    if (o.sat) {
      const at = layers.findIndex((l) => l.type === 'background') + 1;
      const sat = [];
      s.sources['sat-world'] = { type: 'raster', tiles: [SRC.satWorld], tileSize: 256, maxzoom: 14, attribution: CREDIT.satWorld };
      sat.push({ id: 'sat-world', type: 'raster', source: 'sat-world', paint: { 'raster-fade-duration': 0 } });
      if (o.satCh) {
        s.sources['sat-ch'] = { type: 'raster', tiles: [SRC.satCh], tileSize: 256, minzoom: 8, maxzoom: 20, bounds: [5.9, 45.75, 10.55, 47.85], attribution: CREDIT.satCh };
        sat.push({ id: 'sat-ch', type: 'raster', source: 'sat-ch', minzoom: 8, paint: { 'raster-fade-duration': 0 } });
      }
      layers.splice(at, 0, ...sat);
    }

    // Relief (nur Karte, nur mit 3D): unter den Strassen
    if (o.map3d && !o.sat && hasVector) {
      s.sources['navi-hills'] = { type: 'raster-dem', tiles: [SRC.dem], tileSize: 512, maxzoom: 12, encoding: 'terrarium', attribution: CREDIT.dem };
      const at = firstRoad();
      const hill = { id: 'navi-hills', type: 'hillshade', source: 'navi-hills', paint: { 'hillshade-shadow-color': P.hillShadow, 'hillshade-highlight-color': P.hillLight, 'hillshade-accent-color': P.hillShadow, 'hillshade-exaggeration': P.hillAmount } };
      if (at >= 0) layers.splice(at, 0, hill); else layers.push(hill);
    }

    // Feldwege deutlich zeigen: gestrichelt, schon ab Zoom 12
    if (hasVector) {
      const track = {
        id: 'navi-track', type: 'line', source: 'openmaptiles', 'source-layer': 'transportation', minzoom: 12,
        filter: ['==', ['get', 'class'], 'track'],
        layout: { 'line-cap': 'butt', 'line-join': 'round' },
        paint: { 'line-color': P.track, 'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 12, 0.7, 14, 1.3, 16, 2.2, 20, 6], 'line-dasharray': [2.4, 1.3] },
      };
      layers.splice(lastRoad() + 1, 0, track);
    }

    // Eigene Ebenen: über den Strassen, unter 3D-Gebäuden und Beschriftungen
    for (const id of ['alts', 'route', 'jams', 'tracks', 'turn']) s.sources[id] = { type: 'geojson', data: EMPTY };
    let at = layers.findIndex((l) => l.type === 'fill-extrusion');
    if (at < 0) { const lr = lastRoad(); at = layers.findIndex((l, i) => i > lr && l.type === 'symbol' && l.layout && l.layout['text-field']); }
    if (at < 0) at = layers.length;
    const own = appLayers(P);
    if (o.flowTpl) {
      s.sources.flow = { type: 'raster', tiles: [o.flowTpl], tileSize: 512, minzoom: 5, maxzoom: 15, attribution: 'Verkehr © TomTom' };
      own.unshift({ id: 'flow', type: 'raster', source: 'flow', paint: { 'raster-opacity': 0.85 } });
    }
    layers.splice(at, 0, ...own);

    // 3D-Gelände (Satellit während der Fahrt)
    if (o.terrain) {
      s.sources['navi-dem'] = { type: 'raster-dem', tiles: [SRC.dem], tileSize: 512, maxzoom: 12, encoding: 'terrarium', attribution: CREDIT.dem };
      s.terrain = { source: 'navi-dem', exaggeration: 1.15 };
    } else {
      delete s.terrain;
    }

    s.sky = P.sky;
    s.light = { anchor: 'viewport', intensity: 0.3 };
    s.layers = layers;
    return s;
  }

  /* Kachel (z/x/y) an einem Ort, um zu prüfen, ob das Schweizer Luftbild dort etwas zeigt. */
  function tileAt(lon, lat, z) {
    const n = 2 ** z, r = (lat * Math.PI) / 180;
    return { z, x: Math.floor(((lon + 180) / 360) * n), y: Math.floor(((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2) * n) };
  }
  const tileUrl = (tpl, t) => tpl.replace('{z}', t.z).replace('{x}', t.x).replace('{y}', t.y);

  return { build, SRC, PAL, tileAt, tileUrl, scaleWidth };
});
