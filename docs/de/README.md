# ioBroker.anycubic-cloud

[English documentation](../../README.md)

## Beschreibung

Liest den Zustand von Anycubic-3D-Druckern und der Filamentbox ACE Pro aus der Anycubic-Cloud: Druckauftrag,
Temperaturen, Lüfter, ACE-Slots und den Filamentverbrauch je Slot. Der Adapter liest nur und schickt keine
Befehle an den Drucker.

Getestet mit [Kobra S1](https://www.anycubic.com/products/kobra-s1-combo) und ACE 2 Pro, Hersteller: [Anycubic](https://www.anycubic.com). Andere Modelle, die mit der Anycubic-App laufen, sollten ebenfalls
funktionieren; Rückmeldungen sind willkommen.

> [!WARNING]
> Inoffiziell. Anycubic hat keine offene Schnittstelle. Der Adapter nutzt dieselben Cloud-Aufrufe wie
> Anycubic Slicer Next und lädt die App-Kennungen und Zertifikate zur Laufzeit aus dem Open-Source-Projekt
> [anycubic-cloud-api](https://pypi.org/project/anycubic-cloud-api/). Ändert Anycubic die Cloud, kann der
> Adapter ausfallen.

Der Drucker muss mit der Anycubic-Cloud verbunden sein. Im reinen LAN-Modus ist er nicht erreichbar.

## Installation

Der Adapter ist noch nicht im ioBroker-Repository. Installation von npm:

```bash
iobroker url iobroker.anycubic-cloud
```

Voraussetzungen: Node.js ab 22.19, js-controller ab 6.0.11, Admin ab 7.6.20.

## Konfiguration

| Einstellung | Bedeutung |
| --- | --- |
| Slicer-Token | Zugangs-Token von Anycubic Slicer Next, siehe unten |
| REST-Abgleich | Abstand des vollständigen Abgleichs über REST in Minuten (Standard 10) |
| Token-Warnung | Tage vor Ablauf, ab denen `info.tokenExpiring` gesetzt wird (Standard 14) |

### Token ermitteln

Anycubic bietet keine Anmeldung mit Benutzername und Passwort über die API. Der Adapter nutzt den
Zugangs-Token, den Anycubic Slicer Next nach der Anmeldung speichert. Er gilt etwa 90 Tage.

Unter Windows erledigt das Skript [`tools/get-token.ps1`](https://github.com/hwiedermann/ioBroker.anycubic-cloud/blob/main/tools/get-token.ps1)
die Arbeit. Es ist nicht Teil des npm-Pakets, also von GitHub herunterladen. Auf einem deutschen Windows
spricht es Deutsch, sonst Englisch.

1. Anycubic Slicer Next starten und anmelden (der Drucker muss dort zu sehen sein).
2. `powershell -ExecutionPolicy Bypass -File .\get-token.ps1` ausführen (oder Rechtsklick, „Mit PowerShell ausführen“).
3. Das Skript führt durch drei Schritte und fragt, wenn es etwas braucht:
   - **Token suchen:** Es liest die Slicer-Konfiguration. Neuere Slicer-Versionen verschlüsseln sie; dann
     erklärt das Skript, wie man eine Abbilddatei erstellt (Task-Manager, Reiter „Details“, Rechtsklick auf
     `AnycubicSlicerNext.exe`, „Abbilddatei erstellen“), und wartet darauf. Es findet die Datei in `%TEMP%`
     und zeigt ihr Alter: nur eine Abbilddatei verwenden, die nach der letzten Anmeldung im Slicer erstellt
     wurde.
   - **Online prüfen (optional, Enter = ja):** Das Skript meldet sich einmal bei der Anycubic-Cloud an, so
     wie der Adapter bei jedem Start. Damit ist sofort klar, ob der Token funktioniert. Dafür lädt es die
     App-Zugangsdaten des Slicers aus dem PyPI-Paket `anycubic-cloud-api`, genau wie der Adapter. Der Token
     geht dabei nur an Anycubic. Sind PyPI oder die Cloud nicht erreichbar, sagt das Skript das deutlich und
     fragt, ob der Token ungeprüft kopiert werden soll.
   - **Kopieren:** Der Token liegt in der Zwischenablage. In die Instanz-Einstellungen einfügen.
4. Die Abbilddatei danach löschen, sie enthält die Anmeldung des Slicers.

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

## Datenpunkte

Ein Gerät je Drucker, benannt nach seiner Cloud-ID.

| Datenpunkt | Bedeutung |
| --- | --- |
| `status` | idle, downloading, checking, leveling, heating, printing, paused, resuming, finished, stopping, stopped, error |
| `online`, `busy`, `model`, `firmware`, `firmwareUpdate` | Druckerdaten |
| `light`, `lightBrightness` | Innenbeleuchtung |
| `job.*` | Datei, Fortschritt, Rest- und Laufzeit, Schichten, Filament (mm, g, geplant), Start, Ende, Pause-Grund |
| `temperature.*` | Düse und Bett, Ist und Soll |
| `fan.*` | Bauteil-, Hilfs- und ACE-Lüfter |
| `ace.*` | Temperatur, Feuchte, aktiver Slot, Trocknen |
| `ace.slotN.*` | Farbe, Material, SKU, Restmenge in %. `manual` ist true bei Rollen, die am Drucker von Hand eingetragen wurden (ohne RFID); sie haben keinen Restwert. |
| `usage.last`, `usage.history` | Filamentverbrauch je Slot für den letzten Druck und die letzten 30 Drucke (JSON) |
| `event.finished` | true, wenn ein Druck fertig ist, false beim nächsten Start |
| `message.*` | Letzte Fehler- oder Hinweismeldung des Druckers |
| `info.tokenExpiry`, `info.tokenDaysLeft`, `info.tokenExpiring` | Ablauf des Tokens |

Temperaturen schickt der Drucker oft nur, solange App oder Slicer geöffnet sind; sonst aktualisiert sie der
REST-Abgleich.

### Nicht unterstützt

- Steuern des Druckers (Pause, Abbruch, Licht, Trocknen). Über die Cloud möglich, aber noch nicht umgesetzt.
- Kamerabilder. Die Cloud liefert nur einen Livestream, keine Standbilder.

### Umstieg von 0.2.x

Ab 0.3.0 sind alle Datenpunkte und Werte englisch, zum Beispiel `zustand` → `status`, `druckt` → `printing`,
`temp.duese` → `temperature.nozzle`. Beim ersten Start löscht der Adapter die alten Objekte und übernimmt den
Filamentverbrauch. Aufzeichnungen von History, SQL oder InfluxDB bleiben an den alten Datenpunkten. Skripte
und Visualisierungen müssen angepasst werden.
