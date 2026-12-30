# Navi

Eigene Navigations-App fürs Handy (läuft im Browser, lässt sich zum Home-Bildschirm hinzufügen).

- Schleichweg (Standard): schnellste Strecke, Feldwege und Nebenstrassen nur, wenn sie Zeit sparen
- Routenarten Feldweg (möglichst viel Feldweg, meidet Dörfer) und Strasse (ohne Feldwege)
- Mit eigenem Gratis-Schlüssel von TomTom: Live-Verkehr, Umleitung bei Stau, Tempolimit, Verkehrsmeldungen.
  Ohne Schlüssel: Routen aus den Kartendaten bis 40 km Luftlinie, ohne Live-Verkehr
- Karte hell/dunkel, Satellitenbild, 3D-Ansicht mit Gebäuden und Gelände
- Lernt das eigene Tempo auf Feldwegen

Adresse: https://egglihd.github.io/navi/

Die App liegt direkt in diesem Ordner (`index.html`). GitHub Pages veröffentlicht den Branch `gh-pages`;
`main` hat denselben Inhalt. Aktualisieren: beide Branches pushen (`git push origin main main:gh-pages`).
Es ist kein Schlüssel und kein Passwort im Code: Der TomTom-Schlüssel wird nur im Browser des Geräts gespeichert.

Karte: OpenFreeMap / OpenStreetMap. Luftbild: swisstopo (Schweiz) und Sentinel-2 cloudless von EOX (übrige Welt, nur für
nicht-kommerzielle Nutzung frei). Gelände: Mapterhorn. Routen: TomTom und BRouter. Kartendarstellung: MapLibre GL JS.
Schrift: Barlow Semi Condensed (OFL).

Die vorherige Version (Stand 29.12.2026) liegt zum Vergleich unter `v1/`: https://egglihd.github.io/navi/v1/
