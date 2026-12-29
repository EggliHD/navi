# Navi

Eigene Navigations-App fürs Handy (läuft im Browser, lässt sich zum Home-Bildschirm hinzufügen).

- Schnellste Route mit Live-Verkehr (TomTom, eigener Gratis-Schlüssel nötig)
- Feldweg-Abkürzungen und Feldweg-Modus (Feldwege und Nebenstrassen statt Dörfer, ohne Schlüssel nutzbar)
- Tempolimit-Anzeige mit Warnung, Verkehrsmeldungen mit Ursache
- Lernt das eigene Tempo auf Feldwegen

Adresse: https://egglihd.github.io/navi/

Die App liegt direkt in diesem Ordner (`index.html`). GitHub Pages veröffentlicht den Branch `gh-pages`;
`main` hat denselben Inhalt. Aktualisieren: beide Branches pushen (`git push origin main main:gh-pages`).
Es ist kein Schlüssel und kein Passwort im Code: Der TomTom-Schlüssel wird nur im Browser des Geräts gespeichert.

Karte: OpenFreeMap / OpenStreetMap. Routen: TomTom und BRouter. Kartendarstellung: MapLibre GL JS.
