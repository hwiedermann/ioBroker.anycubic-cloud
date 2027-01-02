# ioBroker.anycubic-cloud

[English documentation](../../README.md)

## Beschreibung

Liest den Zustand von Anycubic-3D-Druckern und der Filamentbox ACE Pro / ACE 2 Pro aus der Anycubic-Cloud:
Druckauftrag, Temperaturen, Lüfter, ACE-Slots und den Filamentverbrauch je Slot; beim Kobra X auch die Kanäle im
Druckkopf. Der Adapter liest nur und schickt keine Befehle an den Drucker.

Außerdem kann er

- **Telegram-Nachrichten** schicken (Druck fertig, abgebrochen, Fehler, pausiert, Token-Probleme, Token läuft
  bald ab, Verbindung im Druck verloren),
- rechtzeitig vor dem **Ablauf des Slicer-Tokens** warnen (Log, `info.tokenExpiring`, Telegram) und die
  Resttage in den Einstellungen anzeigen,
- die **Rohdaten der Cloud** zur Fehlersuche mitschneiden und als anonymisiertes ZIP herunterladen.

Getestet mit [Kobra S1](https://www.anycubic.com/products/kobra-s1-combo) und ACE 2 Pro, Hersteller: [Anycubic](https://www.anycubic.com). Von Nutzern bestätigt:
Kobra S1 mit ACE Pro, Kobra 3 V2 mit ACE Pro, Kobra X mit ACE 2 Pro oder mit den Kanälen im Druckkopf.
Andere Modelle, die mit der Anycubic-App laufen, sollten ebenfalls funktionieren; Rückmeldungen zu anderen Druckern und ACE-Kombinationen sind willkommen.

> [!WARNING]
> Inoffiziell. Anycubic hat keine offene Schnittstelle. Der Adapter nutzt dieselben Cloud-Aufrufe wie
> Anycubic Slicer Next und lädt die App-Kennungen und Zertifikate zur Laufzeit aus dem Open-Source-Projekt
> [anycubic-cloud-api](https://pypi.org/project/anycubic-cloud-api/). Ändert Anycubic die Cloud, kann der
> Adapter ausfallen.

Der Drucker muss mit der Anycubic-Cloud verbunden sein. Im reinen LAN-Modus ist er nicht erreichbar.

## Installation

Der Adapter ist im ioBroker-Repository **Stable**. Im Admin unter „Adapter“ nach „anycubic“ suchen und
installieren. Neue Versionen erscheinen zuerst im Repository **Latest**.

Voraussetzungen: Node.js ab 22.19, js-controller ab 6.0.11, Admin ab 7.6.20.

## Konfiguration

Die Instanz-Einstellungen haben drei Reiter: **Allgemein** (Token und Abstände), **Benachrichtigungen**
(Telegram) und **Rohdaten** (Mitschnitt zur Fehlersuche). Aufteilung und Texte funktionieren am Desktop und am
Handy.

### Allgemein

Der Reiter beginnt mit kurzen Hinweisen (nur lesend, Cloud-Verbindung nötig, Token nötig) und darunter einem
Knopf zur Token-Anleitung.

| Einstellung | Bedeutung |
| --- | --- |
| Slicer-Token | Zugangs-Token von Anycubic Slicer Next, siehe unten |
| REST-Abgleich | Abstand des vollständigen Abgleichs über REST in Minuten (Standard 10) |
| Token-Warnung | Tage vor Ablauf (1–90, Standard 14), ab denen `info.tokenExpiring` gesetzt, eine Warnung geloggt und, falls aktiviert, eine Telegram-Nachricht gesendet wird; im Betrieb stündlich geprüft. Außerhalb des Warnzeitraums steht die Restlaufzeit beim Start als Info im Log. Darunter steht, wie viele Tage der Token noch gültig ist (`info.tokenDaysLeft`) |

### Benachrichtigungen

Der Reiter „Benachrichtigungen“ verschickt Nachrichten über eine Telegram-Instanz. Solange keine
Telegram-Instanz gewählt ist, wird nichts gesendet; bis dahin sind die Schalter ausgegraut, zeigen aber schon
ihre Standardwerte. Jedes Ereignis hat einen eigenen Schalter und wird einmal gemeldet; die Texte folgen der
Systemsprache von ioBroker.

| Ereignis | Standard |
| --- | --- |
| Druck fertig (Datei, Dauer, Filamentverbrauch) | an |
| Druck abgebrochen (Datei, Fortschritt) | an |
| Druckfehler (Datei, Meldung des Druckers) | an |
| Druck pausiert, nicht durch den Benutzer (Datei, Grund) | aus |
| Token-Problem (keine Verbindung zur Cloud), mit Entwarnung, sobald die Verbindung wieder steht | an |
| Token läuft bald ab: einmal zu Beginn des Warnzeitraums (siehe „Token-Warnung“) und noch einmal 3 Tage vorher, mit Ablaufdatum | an |
| Verbindung zum Drucker während des Drucks verloren, mit Entwarnung, sobald er wieder erreichbar ist; Ausschalten im Leerlauf meldet nichts | aus |

### Rohdaten-Mitschnitt

Im Reiter „Rohdaten“ lässt sich jede Meldung der Anycubic-Cloud unverändert mitschneiden. Das
hilft, Fehler zu untersuchen und Druckermodelle zu unterstützen, die der Adapter noch nicht gut kennt (zum
Beispiel einen Kobra 3 Max oder eine zweite ACE).

- Eine Datei pro Tag im Datenordner der Instanz (`iobroker-data/anycubic-cloud.0/raw/`); die neuesten 7 Tage
  bleiben, ältere werden gelöscht. Eine Tagesdatei ist auf 5 MB begrenzt.
- Der Mitschnitt schaltet sich genau 7 Tage nach dem Einschalten selbst aus; das Aufgezeichnete bleibt erhalten.
  Mit „Fortlaufend mitschreiben“ läuft er weiter, die 7 Tage rotieren.
- Die Meldungen werden im Speicher gesammelt und einmal pro Minute geschrieben; der Mitschnitt verursacht daher
  wenige Schreibzugriffe, auch auf einem Raspberry Pi mit SD-Karte.
- **Was aufgezeichnet wird:** Druckerstatus und Fehlercodes, Temperaturen, Lüfter, Licht, ACE-Slots (Material,
  Farbe, Restmenge), Druckfortschritt, Schichten und Zeiten, Firmware- und Slicer-Versionen, WLAN-Signalstärke;
  außerdem Seriennummer, Druckerschlüssel, Netzwerkadressen und die Namen deiner Druckdateien und Modelle.
- **Rohdaten anonymisiert herunterladen** packt die Tage in ein ZIP mit Datum und Uhrzeit im Namen und entfernt
  alles Persönliche: Seriennummer, Druckerschlüssel, Druckername, Netzwerkadressen, Kontodaten und Links werden
  gelöscht, Datei- und Modellnamen werden zu neutralen Platzhaltern (`file1.gcode`, `model1`), Vorschaubilder
  fallen weg, Drucker werden durchnummeriert (`printer1` …). Was der Drucker tut, bleibt – das braucht die Auswertung.
- **Rohdaten komplett herunterladen** ist nur dafür gedacht, die eigenen Daten anzusehen. Die Datei enthält
  Seriennummer, Druckerschlüssel, Netzwerkadressen und die Namen deiner Dateien und Modelle: bitte niemals
  veröffentlichen.

Zum Helfen: Mitschnitt einschalten, den Fehler abwarten oder einen Druck laufen lassen, dann die anonymisierte
Datei herunterladen und im [Test-Thread im ioBroker-Forum](https://forum.iobroker.net/topic/85723/) hochladen
oder mit einer kurzen Beschreibung an ein
[GitHub-Issue](https://github.com/hwiedermann/ioBroker.anycubic-cloud/issues/new) anhängen.

### Token ermitteln

Anycubic bietet keine Anmeldung mit Benutzername und Passwort über die API. Der Adapter nutzt den
Zugangs-Token, den Anycubic Slicer Next nach der Anmeldung speichert. Er gilt etwa 90 Tage.

> [!TIP]
> **Seit Dezember 2026 deutlich einfacher:** Aktuelle Slicer-Versionen (geprüft mit 2.0.0.7) schreiben den Token
> in ihre Debug-Logs. Das aktuelle `get-token.ps1` liest ihn dort aus, **eine Abbilddatei ist meist nicht mehr
> nötig**: Slicer starten, anmelden, Skript ausführen, Token einfügen. Die Abbilddatei ist nur noch die Notlösung.

Unter Windows erledigt das Skript [`tools/get-token.ps1`](https://github.com/hwiedermann/ioBroker.anycubic-cloud/blob/main/tools/get-token.ps1)
die Arbeit. Es ist nicht Teil des npm-Pakets, also von GitHub herunterladen. Auf einem deutschen Windows
spricht es Deutsch, sonst Englisch.

1. Anycubic Slicer Next starten und anmelden (der Drucker muss dort zu sehen sein).
2. `powershell -ExecutionPolicy Bypass -File .\get-token.ps1` ausführen (oder Rechtsklick, „Mit PowerShell ausführen“).
3. Das Skript führt durch drei Schritte und fragt, wenn es etwas braucht:
   - **Token suchen:** Es liest zuerst die Slicer-Konfiguration, dann die Debug-Logs des Slicers
     (`%APPDATA%\AnycubicSlicerNext\log\debug_*.log`): Aktuelle Slicer-Versionen (geprüft mit 2.0.0.7)
     schreiben den Token dort im Klartext hinein, das Skript nimmt den jüngsten noch gültigen. Nur wenn
     beides nichts liefert, erklärt das Skript, wie man eine Abbilddatei erstellt (Task-Manager, Reiter
     „Details“, Rechtsklick auf `AnycubicSlicerNext.exe`, „Abbilddatei erstellen“), und wartet darauf. Es
     findet die Datei in `%TEMP%` und zeigt ihr Alter: nur eine Abbilddatei verwenden, die nach der letzten
     Anmeldung im Slicer erstellt wurde.
   - **Online prüfen (optional, Enter = ja):** Das Skript meldet sich einmal bei der Anycubic-Cloud an, so
     wie der Adapter bei jedem Start. Damit ist sofort klar, ob der Token funktioniert. Dafür lädt es die
     App-Zugangsdaten des Slicers aus dem PyPI-Paket `anycubic-cloud-api`, genau wie der Adapter. Der Token
     geht dabei nur an Anycubic. Sind PyPI oder die Cloud nicht erreichbar, sagt das Skript das deutlich und
     fragt, ob der Token ungeprüft kopiert werden soll.
   - **Kopieren:** Der Token liegt in der Zwischenablage. In die Instanz-Einstellungen einfügen.
4. Falls eine Abbilddatei erstellt wurde, diese danach löschen, sie enthält die Anmeldung des Slicers.

Das Skript ist nicht signiert, Windows fragt deshalb eventuell nach (`Unblock-File .\get-token.ps1` oder
„Weitere Informationen, Trotzdem ausführen“). Große Abbilddateien (mehrere GB) liest es blockweise.

Ohne Skript: Ältere Slicer-Versionen speichern den Token im Klartext in
`%APPDATA%\AnycubicSlicerNext\AnycubicSlicerNext.conf` (`anycubic_cloud.access_token`). In einer
Abbilddatei ist der Token eine lange Zeichenkette, die mit `eyJ` beginnt und zwei Punkte enthält. Eine
Abbilddatei enthält den Token oft mehrfach, teils abgeschnitten oder mit weiteren Zeichen dahinter;
vollständig ist nur eine Kopie, deren letzter Teil (die Signatur) genau 342, 512 oder 683 Zeichen lang ist.

### Token abgelehnt

Im Log steht dann `token exchange rejected`, `info.status` ist `token rejected`, und `info.tokenExpiring`
wird gesetzt. Wie oben einen frischen Token holen und dabei die Online-Prüfung des Skripts nutzen.

Im Dezember 2026 wurde das mit Slicer 2.0.0.7 gemeldet, obwohl der Token noch nicht abgelaufen war (#49).
Ursache war das bisherige Token-Skript: Aus einer Abbilddatei dieser Slicer-Version konnte es eine Kopie
mit zusätzlichen Zeichen am Ende greifen. Das aktuelle `tools/get-token.ps1` herunterladen und erneut
ausführen.

Die Cloud kann auch einen Token ablehnen, der noch nicht abgelaufen ist (gesehen im Dezember 2026); auch
dann hilft ein frischer Token. `info.tokenCertificate` zeigt das Zertifikat, mit dem der Token signiert ist.
Solange der Token abgelehnt wird oder die Verbindung weg bleibt, wiederholt der Adapter die Warnung im Log
einmal pro Stunde.

## Datenpunkte

Ein Gerät je Drucker, benannt nach seiner Cloud-ID.

| Datenpunkt | Bedeutung |
| --- | --- |
| `status` | idle, downloading, checking, leveling, heating, printing, paused, resuming, finished, stopping, stopped, error |
| `online`, `busy`, `model`, `firmware`, `firmwareUpdate` | Druckerdaten |
| `unreachable` | Umkehrung von `online` (Rolle `indicator.maintenance.unreach`), damit vis und iot den Online-Zustand erkennen |
| `light`, `lightBrightness` | Innenbeleuchtung (das Hauptlicht; ein zweites Licht vom Typ 3, die Kamera-LED des Kobra 3 V2, wird ignoriert) |
| `job.*` | Datei, Fortschritt, Rest- und Laufzeit, Schichten, Filament (mm, g, geplant), Start, Ende, Pause-Grund |
| `temperature.*` | Düse und Bett, Ist und Soll |
| `fan.*` | Bauteil-, Hilfs- und ACE-Lüfter |
| `ace.*` | Temperatur, Feuchte, aktiver Slot, Trocknen |
| `ace.slotN.*` | Farbe, Material, SKU, Restmenge in %. `manual` ist true bei Rollen, die am Drucker von Hand eingetragen wurden (ohne RFID); sie haben keinen Restwert. Das gilt auch für Drucker, die für jede RFID-Rolle 0 % melden (Kobra 3 V2). Der Prozentwert ist eine Schätzung des Druckers, kein Gewicht. |
| `head.*`, `head.slotN.*` | Nur Kobra X: die vier Kanäle im Druckkopf, mit aktivem Slot und denselben Slot-Werten wie bei der ACE. Mit angeschlossener ACE ist Kanal 4 die ACE-Zuführung. Wird nur angelegt, wenn der Drucker sie meldet. |
| `usage.last`, `usage.history` | Filamentverbrauch je Slot für den letzten Druck und die letzten 30 Drucke (JSON) |
| `event.finished` | true, wenn ein Druck fertig ist, false beim nächsten Start |
| `message.*` | Letzte Fehler- oder Hinweismeldung des Druckers |
| `ai.*` | KI-Überwachung des Druckers (aktiv, Empfindlichkeit), falls der Drucker sie hat |
| `statistics.*`, `storage.usedPercent` | Gesamtwerte des Druckers (Drucke, Druckzeit, Material) und belegter Speicher |
| `info.connection`, `info.status`, `info.lastMessage` | Verbindung zur Cloud, Zustand des Adapters (z. B. `connected`, `token rejected`), Zeitpunkt der letzten MQTT-Meldung |
| `info.messageCounts` | Anzahl der MQTT-Meldungen je Art seit dem Start (JSON), hilft bei der Fehlersuche |
| `info.tokenExpiry`, `info.tokenDaysLeft`, `info.tokenExpiring` | Ablauf des Tokens |
| `info.rawRecording`, `info.rawSince` | Zustand des Rohdaten-Mitschnitts (aus / bis … / fortlaufend) und sein Start |
| `info.tokenCertificate` | Zertifikat (kid), mit dem der Token signiert ist |

Temperaturen schickt der Drucker oft nur, solange App oder Slicer geöffnet sind; sonst aktualisiert sie der
REST-Abgleich.
Endet ein Druck, während der Adapter offline ist oder neu startet, holt er das Ende beim nächsten Abgleich
aus der Projektliste der Cloud nach; `status`, `event.finished` und der Verbrauch werden nachgetragen.
Beim Kobra X folgt der aktive Slot den Farbwechseln, die der Drucker während des Drucks meldet; der eigene
Wert der Cloud veraltet während eines Drucks und gilt nur, bis der Drucker einen gemeldet hat. Weitere
ACE-Einheiten nach der ersten werden noch nicht ausgelesen.

### Nicht unterstützt

- Steuern des Druckers (Pause, Abbruch, Licht, Trocknen). Über die Cloud möglich, aber noch nicht umgesetzt.
- Kamerabilder. Die Cloud liefert nur einen Livestream, keine Standbilder.

### Umstieg von 0.2.x

Ab 0.3.0 sind alle Datenpunkte und Werte englisch, zum Beispiel `zustand` → `status`, `druckt` → `printing`,
`temp.duese` → `temperature.nozzle`. Beim ersten Start löscht der Adapter die alten Objekte und übernimmt den
Filamentverbrauch. Aufzeichnungen von History, SQL oder InfluxDB bleiben an den alten Datenpunkten. Skripte
und Visualisierungen müssen angepasst werden.
