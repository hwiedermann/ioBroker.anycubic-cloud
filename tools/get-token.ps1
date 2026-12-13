<#
  Gets the access token for the ioBroker adapter "anycubic-cloud" (Windows, PowerShell).
  The script talks German on a German Windows, English otherwise.

  In short:
    1. Start Anycubic Slicer Next and log in with your account (the printer must show up there).
    2. Run this script:
         right-click the file  ->  "Run with PowerShell"
       or in a PowerShell window:
         powershell -ExecutionPolicy Bypass -File .\get-token.ps1
    3. Follow the script. At the end the token is on the clipboard. Paste it into the "Slicer token"
       field of the anycubic-cloud instance in ioBroker and save.

  What the script does (it shows each step and asks when it needs you):
    Step 1 - find the token
      Older slicer versions store it in plain text in their configuration file. Newer versions encrypt
      that file but write the token to their debug log (%APPDATA%\AnycubicSlicerNext\log\debug_*.log),
      which the script reads automatically. Only if no complete token is in the logs (e.g. logging off
      or logs cleared) is a dump file of the slicer needed as a fallback, which the script explains:
         Task Manager  ->  "Details" tab  ->  "AnycubicSlicerNext.exe"  ->  right-click  ->  "Create dump file"
      Only files are read; no running process is touched.
    Step 2 - optional online check
      The script asks whether it should check the token with the Anycubic cloud (Enter = yes). It then
      logs in once, the same login the adapter does at every start. For this it loads the slicer app
      credentials from the PyPI package anycubic-cloud-api, exactly like the adapter. The token is only
      sent to Anycubic. If PyPI or the cloud cannot be reached, the script says so clearly.
    Step 3 - copy the token to the clipboard

  The token is never displayed, only its expiry date. It is valid for about 90 days; after that, log in
  to the slicer again and run this script again.

  For special cases (not needed normally):
    -Dump <path>      use a specific dump file instead of searching for one
    -OutFile <path>   additionally write the token to a text file (e.g. to transfer it via SSH)

  This file is saved as UTF-8 with BOM, so Windows PowerShell 5.1 shows the German umlauts correctly.
#>
param(
    [string]$Dump,
    [string]$OutFile
)

$ErrorActionPreference = "Stop"

# Same package and version as the adapter (src/lib/credentials.ts) - keep both in step.
$PackageName = "anycubic-cloud-api"
$PackageVersion = "0.4.33"
$ApiRoot = "https://cloud-universe.anycubic.com/p/p/workbench/api"

# An RS256 signature always has the same length: 342 (RSA-2048), 512 (RSA-3072) or 683 (RSA-4096)
# base64url characters. A dump also holds copies that are cut off or that run on into the bytes behind
# them (seen with Slicer 2.0.0.7: 683, but also 684-686 characters). Only exact lengths are complete.
$SignatureLengths = @(342, 512, 683)

# ====================================================================================================
# language: German on a German Windows, English otherwise
# ====================================================================================================

$German = (Get-UICulture).TwoLetterISOLanguageName -eq "de"
function T([string]$en, [string]$de) { if ($German) { $de } else { $en } }

# ====================================================================================================
# helpers: screen output and input
# ====================================================================================================

function Write-Step([int]$n, [string]$title) {
    Write-Host ""
    Write-Host ("=" * 70) -ForegroundColor Cyan
    Write-Host (" " + (T "Step $n of 3: " "Schritt $n von 3: ") + $title) -ForegroundColor Cyan
    Write-Host ("=" * 70) -ForegroundColor Cyan
}

function Write-Box([string[]]$lines, [string]$color) {
    $width = ($lines | Measure-Object -Property Length -Maximum).Maximum + 4
    Write-Host ""
    Write-Host ("#" * $width) -ForegroundColor $color
    foreach ($l in $lines) { Write-Host ("# " + $l.PadRight($width - 4) + " #") -ForegroundColor $color }
    Write-Host ("#" * $width) -ForegroundColor $color
}

# Yes/no question, Enter = yes
function Read-Yes([string]$question) {
    try { $a = Read-Host ($question + (T " [Y/n]" " [J/n]")) } catch { return $true }   # no console -> yes
    return ("$a".Trim() -notmatch "^(n|no|nein)$")
}

# Waits for Enter; Q quits
function Read-Continue([string]$prompt) {
    try { $a = Read-Host ($prompt + (T " (Q = quit)" " (Q = beenden)")) } catch { exit 1 }
    if ("$a".Trim() -match "^(q|quit|beenden)$") { exit 1 }
}

# The window stays open until Enter is pressed ("Run with PowerShell" would close it at once).
function Stop-Script([int]$code) {
    Write-Host ""
    try { Read-Host (T "Press Enter to close" "Enter drücken zum Schließen") | Out-Null } catch { }
    exit $code
}

# ====================================================================================================
# helpers: token
# ====================================================================================================

# --- read the JWT payload (middle part) without verifying the signature ------------------------------
function Get-Payload([string]$jwt) {
    $parts = $jwt.Split(".")
    if ($parts.Count -ne 3) { return $null }
    $b = $parts[1].Replace("-", "+").Replace("_", "/")
    switch ($b.Length % 4) { 2 { $b += "==" } 3 { $b += "=" } 1 { return $null } }
    try { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($b)) | ConvertFrom-Json }
    catch { return $null }
}

# --- is this a complete, unexpired slicer token? -----------------------------------------------------
function Test-SlicerToken([string]$jwt) {
    $p = Get-Payload $jwt
    if (-not $p) { return $null }
    if ("$($p.iss)" -notmatch "makeronline") { return $null }      # issued by the Anycubic login
    if ($p.tokenType -and "$($p.tokenType)" -ne "access-token") { return $null }
    if ($SignatureLengths -notcontains $jwt.Split(".")[2].Length) { return $null }   # cut off or run on
    if (-not $p.exp) { return $null }
    $expiry = [DateTimeOffset]::FromUnixTimeSeconds([long]$p.exp).LocalDateTime
    if ($expiry -lt (Get-Date)) { return $null }
    return [pscustomobject]@{ Token = $jwt; Expiry = $expiry }
}

# --- extract all token candidates from a text and validate them -----------------------------------
function Get-TokenFromText([string]$text) {
    $hits = [regex]::Matches($text, "eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+")
    foreach ($m in $hits) { Test-SlicerToken $m.Value }
}

# --- distinct candidates, the one that expires last first ------------------------------------------
function Get-Candidates($list) {
    $list | Where-Object { $_ } | Sort-Object Token -Unique |
        Sort-Object @{ Expression = { $_.Expiry }; Descending = $true } |
        Select-Object -First 4
}

# --- newest dump file of the slicer in the usual places -------------------------------------------
function Find-Dump {
    $places = @($env:TEMP, [Environment]::GetFolderPath("Desktop"), "$env:USERPROFILE\Downloads")
    Get-ChildItem -Path $places -Filter "AnycubicSlicerNext*.DMP" -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending | Select-Object -First 1
}

# --- read a dump file block by block and collect the token candidates ------------------------------
# The dump file can be several GB, so it is read in blocks instead of all at once. The blocks overlap,
# so a token that crosses a block border is still found completely.
function Read-Dump([string]$path) {
    $blockSize = 64MB
    $overlap = 64KB
    $latin1Enc = [Text.Encoding]::GetEncoding(28591)   # 1 byte = 1 character
    $found = New-Object System.Collections.Generic.List[object]
    $activity = T "Searching dump file" "Durchsuche Abbilddatei"
    $stream = [IO.File]::OpenRead($path)
    try {
        $buffer = New-Object byte[] ($blockSize + $overlap)
        $carry = 0
        $total = $stream.Length
        $done = [long]0
        while ($true) {
            $read = $stream.Read($buffer, $carry, $blockSize)
            if ($read -le 0) { break }
            $length = $carry + $read
            $text = $latin1Enc.GetString($buffer, 0, $length)
            # tokens stored as ASCII
            foreach ($c in (Get-TokenFromText $text)) { $found.Add($c) }
            # tokens stored as UTF-16 (null bytes between the characters)
            foreach ($c in (Get-TokenFromText ($text -replace "`0", ""))) { $found.Add($c) }
            $done += $read
            Write-Progress -Activity $activity -PercentComplete ([int](100.0 * $done / [math]::Max([long]1, $total)))   # [long]: dumps exceed 2 GB
            # keep the end of this block as the start of the next one
            $carry = [math]::Min($overlap, $length)
            [Array]::Copy($buffer, $length - $carry, $buffer, 0, $carry)
        }
    } finally {
        $stream.Dispose()
        Write-Progress -Activity $activity -Completed
    }
    return $found
}

# --- token from the slicer debug logs --------------------------------------------------------------
# Newer slicer versions encrypt the config but write the token to their debug log in clear text
# (as "...&id_token=<jwt>"); verified with Slicer 2.0.0.7. All logs are read, Get-Candidates then
# keeps the newest still-valid one, so a stale log (e.g. a second slicer that started logged out)
# does not win over a fresh login. Logs are small, so no block reading is needed.
function Read-DebugLogs {
    $dir = Join-Path $env:APPDATA "AnycubicSlicerNext\log"
    $found = New-Object System.Collections.Generic.List[object]
    if (-not (Test-Path $dir)) { return $found }
    $latin1Enc = [Text.Encoding]::GetEncoding(28591)   # 1 byte = 1 character, JWTs are ASCII
    Get-ChildItem -Path $dir -Filter "debug_*.log" -ErrorAction SilentlyContinue | ForEach-Object {
        try { $text = [IO.File]::ReadAllText($_.FullName, $latin1Enc) } catch { return }
        foreach ($c in (Get-TokenFromText $text)) { $found.Add($c) }
    }
    return $found
}

# ====================================================================================================
# helpers: online check
# ====================================================================================================

# --- app credentials from the PyPI package (as the adapter does) -------------------------------------
# Returns the credentials or throws with a readable reason. Nothing of it is shown or stored.
function Get-AppCredentials {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    try {
        $meta = Invoke-RestMethod -Uri "https://pypi.org/pypi/$PackageName/$PackageVersion/json" -TimeoutSec 30
    } catch {
        throw ((T "PyPI (pypi.org) cannot be reached: " "PyPI (pypi.org) nicht erreichbar: ") + $_.Exception.Message)
    }
    $wheel = $meta.urls | Where-Object { $_.packagetype -eq "bdist_wheel" } | Select-Object -First 1
    if (-not $wheel) { throw (T "PyPI lists no package file for $PackageName $PackageVersion" "PyPI hat keine Paketdatei zu $PackageName $PackageVersion") }
    try {
        $bytes = [byte[]](Invoke-WebRequest -Uri $wheel.url -UseBasicParsing -TimeoutSec 30).Content
    } catch {
        throw ((T "the package could not be downloaded from PyPI: " "Paket konnte nicht von PyPI geladen werden: ") + $_.Exception.Message)
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    $hash = -join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString("x2") })
    if ($hash -ne $wheel.digests.sha256) { throw (T "checksum of the package from PyPI does not match" "Prüfsumme des Pakets von PyPI stimmt nicht") }

    Add-Type -AssemblyName System.IO.Compression
    $zip = New-Object IO.Compression.ZipArchive((New-Object IO.MemoryStream(, $bytes)), [IO.Compression.ZipArchiveMode]::Read)
    try {
        $entry = $zip.Entries | Where-Object { $_.FullName -like "*anycubic_cloud_api/const/const.py" } | Select-Object -First 1
        if (-not $entry) { throw (T "const/const.py missing in the PyPI package" "const/const.py fehlt im PyPI-Paket") }
        $reader = New-Object IO.StreamReader($entry.Open())
        $text = $reader.ReadToEnd()
        $reader.Dispose()
    } finally {
        $zip.Dispose()
    }
    $value = {
        param($name)
        $m = [regex]::Match($text, "(?m)^$name = [""']([^""']+)[""']")
        if (-not $m.Success) { throw (T "$name not found in the PyPI package" "$name nicht im PyPI-Paket gefunden") }
        $m.Groups[1].Value
    }
    return @{ AppId = (& $value "AC_KNOWN_AID"); Secret = (& $value "AC_KNOWN_SEC"); Version = (& $value "AC_KNOWN_VID_SLICER_NEXT") }
}

# --- ask the cloud whether it accepts the token (the login the adapter does at start) -------------
# Returns "accepted" or the answer of the cloud; throws if the cloud cannot be reached.
function Test-CloudToken($cred, [string]$token) {
    $md5 = [Security.Cryptography.MD5]::Create()
    $chinese = -join [char[]](0x8BF7, 0x6C42, 0x8FC7, 0x4E8E, 0x9891, 0x7E41)   # "too frequent" in Chinese
    for ($attempt = 0; $attempt -lt 4; $attempt++) {
        $ts = [string][DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
        $nonce = [guid]::NewGuid().ToString()
        $plain = "$($cred.AppId)$ts$($cred.Version)$($cred.Secret)$nonce$($cred.AppId)"
        $sig = -join ($md5.ComputeHash([Text.Encoding]::UTF8.GetBytes($plain)) | ForEach-Object { $_.ToString("x2") })
        $headers = @{
            "Xx-Device-Type" = "pcf"; "Xx-Is-Cn" = "1"; "Xx-Nonce" = $nonce; "Xx-Signature" = $sig
            "Xx-Timestamp" = $ts; "Xx-Version" = $cred.Version; "XX-LANGUAGE" = "US"
        }
        $body = @{ device_type = "pcf"; access_token = $token } | ConvertTo-Json -Compress
        try {
            $r = Invoke-RestMethod -Method Post -Uri "$ApiRoot/v3/public/loginWithAccessToken" -Headers $headers `
                -Body $body -ContentType "application/json" -TimeoutSec 30
        } catch {
            throw ((T "the Anycubic cloud cannot be reached: " "Anycubic-Cloud nicht erreichbar: ") + $_.Exception.Message)
        }
        if ($r.data.token) { return "accepted" }
        $msg = "$($r.msg)"
        if ($msg.Contains("too frequent") -or $msg.Contains($chinese)) { Start-Sleep -Seconds 6; continue }   # a second login within ~3 s
        return "$msg (code $($r.code))"
    }
    return (T "rate limit persists, try again in a minute" "Anfragelimit hält an, in einer Minute erneut versuchen")
}

# ====================================================================================================
# step 3: copy the token and finish
# ====================================================================================================

function Complete($found, [bool]$checked) {
    Write-Step 3 (T "Copy the token" "Token kopieren")
    Set-Clipboard -Value $found.Token
    if ($checked) { Write-Host (T "The Anycubic cloud accepts the token." "Die Anycubic-Cloud nimmt den Token an.") -ForegroundColor Green }
    else { Write-Host (T "The token was NOT checked with the Anycubic cloud." "Der Token wurde NICHT bei der Anycubic-Cloud geprüft.") -ForegroundColor Yellow }
    $days = [int]($found.Expiry - (Get-Date)).TotalDays
    Write-Host ((T "Valid until {0:yyyy-MM-dd} ({1} days)." "Gültig bis {0:dd.MM.yyyy} ({1} Tage).") -f $found.Expiry, $days)
    if ($OutFile) {
        [IO.File]::WriteAllText($OutFile, $found.Token)
        Write-Host ((T "Also saved to: " "Zusätzlich gespeichert in: ") + $OutFile)
    }
    Write-Host ""
    Write-Host (T "The token is on the clipboard now." "Der Token liegt jetzt in der Zwischenablage.") -ForegroundColor Green
    Write-Host (T "  1. ioBroker admin -> instance anycubic-cloud -> field 'Slicer token' -> paste (Ctrl+V) -> save." `
                  "  1. ioBroker-Admin -> Instanz anycubic-cloud -> Feld 'Slicer token' -> einfügen (Strg+V) -> speichern.")
    Write-Host (T "  2. If you created a dump file, delete it afterwards, it contains your slicer login." `
                  "  2. Falls du eine Abbilddatei erstellt hast, lösche sie danach, sie enthält deine Slicer-Anmeldung.")
    Stop-Script 0
}

# ====================================================================================================
# step 2: optional online check
# ====================================================================================================

function Confirm-AndComplete($list) {
    $candidates = @(Get-Candidates $list)
    if ($candidates.Count -eq 0) { return }

    Write-Step 2 (T "Check the token with the Anycubic cloud (optional)" "Token bei der Anycubic-Cloud prüfen (optional)")
    if ($German) {
        Write-Host "Das Skript kann sich einmal bei der Anycubic-Cloud anmelden, so wie der Adapter bei jedem Start."
        Write-Host "Dann siehst du sofort, ob der Adapter den Token annehmen wird. Der Token geht dabei nur an Anycubic."
    } else {
        Write-Host "The script can log in to the Anycubic cloud once, like the adapter does at every start."
        Write-Host "This shows right away whether the adapter will accept the token. The token is only sent to Anycubic."
    }
    Write-Host ""
    if (-not (Read-Yes (T "Check the token online now?" "Token jetzt online prüfen?"))) { Complete $candidates[0] $false }

    Write-Host ""
    Write-Host (T "Loading the app credentials from PyPI ..." "Lade die App-Zugangsdaten von PyPI ...")
    $answers = @()
    try {
        $cred = Get-AppCredentials
        Write-Host (T "Asking the Anycubic cloud ..." "Frage die Anycubic-Cloud ...")
        foreach ($c in $candidates) {
            $answer = Test-CloudToken $cred $c.Token
            if ($answer -eq "accepted") { Complete $c $true }
            $answers += $answer
        }
    } catch {
        if ($German) {
            Write-Box @(
                "ONLINE-PRÜFUNG NICHT MÖGLICH - der Token wurde NICHT geprüft.",
                "Grund: $($_.Exception.Message)",
                "",
                "Bitte die Internetverbindung prüfen. Du kannst den Token ungeprüft",
                "kopieren; meldet der Adapter dann 'token rejected', das Skript erneut starten."
            ) "Yellow"
        } else {
            Write-Box @(
                "ONLINE CHECK NOT POSSIBLE - the token has NOT been checked.",
                "Reason: $($_.Exception.Message)",
                "",
                "Check the internet connection. You can copy the token unchecked;",
                "if the adapter then reports 'token rejected', run this script again."
            ) "Yellow"
        }
        Write-Host ""
        if (Read-Yes (T "Copy the token unchecked?" "Token ungeprüft kopieren?")) { Complete $candidates[0] $false }
        Stop-Script 1
    }

    if ($German) {
        Write-Box @(
            "DIE ANYCUBIC-CLOUD LEHNT DEN TOKEN AB - es wurde nichts kopiert.",
            "Antwort der Cloud: $($answers[0])",
            "",
            "1. Im Anycubic Slicer Next abmelden und wieder anmelden.",
            "2. Die alte Abbilddatei löschen und eine neue erstellen.",
            "3. Dieses Skript erneut starten."
        ) "Red"
    } else {
        Write-Box @(
            "THE ANYCUBIC CLOUD REJECTS THE TOKEN - nothing was copied.",
            "Answer of the cloud: $($answers[0])",
            "",
            "1. In Anycubic Slicer Next log out and log in again.",
            "2. Delete the old dump file and create a new one.",
            "3. Run this script again."
        ) "Red"
    }
    Stop-Script 1
}

# ====================================================================================================
# step 1: find the token
# ====================================================================================================

Write-Step 1 (T "Find the token" "Token suchen")

# 1a) readable slicer configuration (older slicer versions)
Write-Host (T "Reading the slicer configuration ..." "Lese die Slicer-Konfiguration ...")
$conf = Join-Path $env:APPDATA "AnycubicSlicerNext\AnycubicSlicerNext.conf"
$fromConf = $null
if (Test-Path $conf) {
    try {
        $j = Get-Content $conf -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($j.anycubic_cloud.access_token) { $fromConf = Test-SlicerToken ([string]$j.anycubic_cloud.access_token) }
    } catch { }   # encrypted or unreadable -> continue with the dump file
}
if ($fromConf) {
    Write-Host (T "Token found in the slicer configuration." "Token in der Slicer-Konfiguration gefunden.") -ForegroundColor Green
    Confirm-AndComplete @($fromConf)
}
Write-Host (T "  No readable token there (newer slicer versions encrypt it) -> trying the debug logs." `
              "  Dort kein lesbarer Token (neuere Slicer-Versionen verschlüsseln ihn) -> versuche die Debug-Logs.")

# 1b) slicer debug logs (newer versions encrypt the config but log the token in clear text, no dump needed)
Write-Host (T "Reading the slicer debug logs ..." "Lese die Slicer-Debug-Logs ...")
$fromLogs = Read-DebugLogs
if (@(Get-Candidates $fromLogs).Count -gt 0) {
    Write-Host (T "Token found in the slicer debug logs." "Token in den Slicer-Debug-Logs gefunden.") -ForegroundColor Green
    Confirm-AndComplete $fromLogs
}
Write-Host (T "  No complete token in the debug logs -> a dump file is needed." `
              "  Kein vollständiger Token in den Debug-Logs -> eine Abbilddatei wird gebraucht.")

# 1c) dump file of the slicer (fallback, e.g. logging disabled or logs cleared)
while ($true) {
    if ($Dump) {
        if (-not (Test-Path $Dump)) { Write-Host ((T "File not found: " "Datei nicht gefunden: ") + $Dump) -ForegroundColor Red; Stop-Script 1 }
        $file = Get-Item $Dump
    } else {
        $file = Find-Dump
        if ($file) {
            $age = (Get-Date) - $file.LastWriteTime
            $ageText = if ($age.TotalHours -lt 1) { (T "{0} minutes old" "{0} Minuten alt") -f [int]$age.TotalMinutes }
                       elseif ($age.TotalDays -lt 1) { (T "{0} hours old" "{0} Stunden alt") -f [int]$age.TotalHours }
                       else { (T "{0} days old" "{0} Tage alt") -f [int]$age.TotalDays }
            Write-Host ""
            Write-Host ((T "Dump file found: " "Abbilddatei gefunden: ") + $file.FullName)
            Write-Host ((T "  created {0:yyyy-MM-dd HH:mm} ({1}), {2:N0} MB" "  erstellt {0:dd.MM.yyyy HH:mm} ({1}), {2:N0} MB") -f $file.LastWriteTime, $ageText, ($file.Length / 1MB))
            Write-Host (T "  Only use it if it was created AFTER your last login in the slicer." `
                          "  Nur verwenden, wenn sie NACH deiner letzten Anmeldung im Slicer erstellt wurde.")
            if (-not (Read-Yes (T "Use this dump file?" "Diese Abbilddatei verwenden?"))) { $file = $null }
        }
    }

    if (-not $file) {
        Write-Host ""
        if ($German) {
            Write-Host "Bitte jetzt eine neue Abbilddatei erstellen (nur vom eigenen Slicer):" -ForegroundColor Yellow
            Write-Host "  1. Anycubic Slicer Next läuft und ist angemeldet (der Drucker ist dort zu sehen)."
            Write-Host "  2. Task-Manager öffnen (Strg+Umschalt+Esc)  ->  Reiter 'Details'."
            Write-Host "  3. 'AnycubicSlicerNext.exe'  ->  Rechtsklick  ->  'Abbilddatei erstellen'."
            Write-Host "  4. Warten, bis der Task-Manager den Pfad der Datei anzeigt."
        } else {
            Write-Host "Please create a new dump file now (only your own slicer):" -ForegroundColor Yellow
            Write-Host "  1. Anycubic Slicer Next is running and logged in (the printer shows up there)."
            Write-Host "  2. Open Task Manager (Ctrl+Shift+Esc)  ->  'Details' tab."
            Write-Host "  3. 'AnycubicSlicerNext.exe'  ->  right-click  ->  'Create dump file'."
            Write-Host "  4. Wait until Task Manager shows the path of the file."
        }
        Write-Host ""
        Read-Continue (T "Press Enter when the dump file is created" "Enter drücken, sobald die Abbilddatei erstellt ist")
        continue
    }

    Write-Host ""
    Write-Host (T "Reading the dump file, this can take a minute ..." "Lese die Abbilddatei, das kann eine Minute dauern ...")
    $candidates = Read-Dump $file.FullName
    if (@(Get-Candidates $candidates).Count -gt 0) {
        Write-Host (T "Token found in the dump file." "Token in der Abbilddatei gefunden.") -ForegroundColor Green
        Confirm-AndComplete $candidates
    }

    if ($German) {
        Write-Box @(
            "KEIN VOLLSTÄNDIGER TOKEN IN DIESER ABBILDDATEI.",
            "",
            "War der Slicer beim Erstellen der Abbilddatei angemeldet?",
            "Im Slicer anmelden (Drucker sichtbar) und eine neue Abbilddatei erstellen."
        ) "Red"
    } else {
        Write-Box @(
            "NO COMPLETE TOKEN FOUND IN THIS DUMP FILE.",
            "",
            "Was the slicer logged in when the dump file was created?",
            "Log in to the slicer (printer visible) and create a new dump file."
        ) "Red"
    }
    if ($Dump) { Stop-Script 1 }
    Write-Host ""
    Read-Continue (T "Press Enter when a new dump file is created" "Enter drücken, sobald eine neue Abbilddatei erstellt ist")
}
