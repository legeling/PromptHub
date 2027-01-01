<div align="center">
  <img src="./imgs/icon.png" alt="PromptHub Logo" width="128" height="128" />

# PromptHub

Ein Local-First-Arbeitsbereich für Prompts, Skills und KI-Coding-Assets.

  <br/>

[![GitHub Stars](https://img.shields.io/github/stars/legeling/PromptHub?style=for-the-badge&logo=github&color=yellow)](https://github.com/legeling/PromptHub/stargazers)
[![Downloads](https://img.shields.io/github/downloads/legeling/PromptHub/total?style=for-the-badge&logo=github&color=blue)](https://github.com/legeling/PromptHub/releases)
[![Version](https://img.shields.io/badge/release-v0.7.5_stable-22C55E?style=for-the-badge)](https://github.com/legeling/PromptHub/releases/latest)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue?style=for-the-badge)](../LICENSE)
[![Entwicklung](https://img.shields.io/badge/development-main-8B5CF6?style=for-the-badge)](../CHANGELOG.md#unreleased)

Die aktuelle stabile Version ist `0.7.5`, veröffentlicht am 2027-01-01.

  <br/>

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-47848F?style=flat-square&logo=electron&logoColor=white)
![React](https://img.shields.io/badge/React-61DAFB?style=flat-square&logo=react&logoColor=black)
![TailwindCSS](https://img.shields.io/badge/Tailwind-38B2AC?style=flat-square&logo=tailwind-css&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-003B57?style=flat-square&logo=sqlite&logoColor=white)

  <br/>

![macOS](https://img.shields.io/badge/macOS-000000?style=flat-square&logo=apple&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-0078D6?style=flat-square&logo=windows&logoColor=white)
![Linux](https://img.shields.io/badge/Linux-FCC624?style=flat-square&logo=linux&logoColor=black)

  <br/>

[简体中文](../README.md) · [繁體中文](./README.zh-TW.md) · [English](./README.en.md) · [日本語](./README.ja.md) · [Deutsch](./README.de.md) · [Español](./README.es.md) · [Français](./README.fr.md)

  <br/>

  <a href="https://github.com/legeling/PromptHub/releases/latest">
    <img src="https://img.shields.io/badge/📥_Herunterladen-Releases-blue?style=for-the-badge&logo=github" alt="Download"/>
  </a>
</div>

<br/>

PromptHub bündelt deine Prompts, SKILL.md-Dateien und projektbezogenen KI-Coding-Assets in einem lokalen Arbeitsbereich. Es installiert dasselbe Skill in Claude Code, Cursor, Codex, Windsurf, Antigravity und einem Dutzend weiterer Werkzeuge, bietet Versionsverlauf und Multi-Modell-Tests für Prompts, synchronisiert per WebDAV und speichert vollständige Snapshots in selbst gehostetem Web.

Deine Daten bleiben auf deiner Maschine.

---

## Inhalt

- [Download](#install)
- [Screenshots](#screenshots)
- [Funktionen](#features)
- [Erste Schritte](#quick-start)
- [Selbst gehostetes Web](#self-hosted-web)
- [CLI](#cli)
- [Änderungsprotokoll](#changelog)
- [Roadmap](#roadmap)
- [Aus Quellcode](#dev)
- [Repository-Struktur](#project-structure)
- [Mitwirken & Docs](#contributing)
- [Lizenz / Credits / Community](#meta)

---

**模型服务合作伙伴**

| APIMart | infistar.cc |
| :---: | :---: |
| <a href="https://go.apimart.ai/gh-prompthub"><img src="./imgs/sponsors/apimart-banner-en.png" alt="APIMart — günstige API-Plattform für die KI-Bild- und Videogenerierung" width="280" /></a> | <a href="https://infistar.cc/register?aff=RX9CVLVQ&ref_source=link"><img src="./imgs/sponsors/infistar-banner.png" alt="Infistar.cc 一站式全球大模型 API 服务平台" width="280" /></a> |

<details>
<summary>Mehr über unsere Partner</summary>

**Vielen Dank an APIMart für das Sponsoring dieses Projekts!**

APIMart ist eine günstige API-Plattform für die KI-Bild- und Videogenerierung — GPT-Image-2 ab **0,006 USD pro Bild**, **160+ Bilder pro US-Dollar**.

Eine gemeinsame asynchrone API für Bilder und Videos: Aufgabe einreichen, ID erhalten und Ergebnisse per Polling oder Callback abrufen. Zehntausende Bilder ohne Timeouts im Batch verarbeiten und Modelle ohne Codeänderungen wechseln.

Nutzungsabhängige Abrechnung ohne monatliche Gebühr — [hier registrieren](https://go.apimart.ai/gh-prompthub) und direkt loslegen.

---

**PromptHub × infistar.cc 无限星河｜全模型 API · 高效管理与测试 AI 资产**

感谢 Infistar.ai 无限星河 赞助并为 PromptHub 提供模型服务支持！

⚡ 稳定支持多模型测试：提供企业级高并发通道与多节点冗余，价格低至官方渠道 1 折，满足 Prompt 测试、AI生成、翻译润色及多模型并行对比等场景。

🧠 一个 API Key 接入主流模型：全面支持 ChatGPT、Claude、Gemini、Kimi、GLM、DeepSeek 等模型，兼容 OpenAI 标准接口，可在 PromptHub 中快速完成Provider与模型配置。

🛠️ 赋能Prompt与Skill工作流：适用于Prompt优化、Skill生成、图片Prompt反推及不同模型效果对比，帮助用户更高效地管理和复用AI编程资产。

🎁 PromptHub用户专属福利：通过 [专属推广链接](https://infistar.cc/register?aff=RX9CVLVQ&ref_source=link) 注册并完成首次调用，即可领取 [5美元等值测试额度 / 首充专属优惠]！

</details>

---

<div id="install"></div>

## 📥 Download

Aktuelle Stable: **v0.7.5**. Direkte Links zeigen auf die GitHub-Latest-Assets der Stable; nach dem Mirror-Sync wechseln sie wieder auf feste CDN-Dateinamen:

Erstelle vor dem Update ein vollständiges Backup und aktualisiere selbst gehostete Webserver ebenfalls auf `0.7.5`.

- **Direkter Download** — zeigt auf die GitHub-Latest-Assets der Stable, damit Nutzer keinen leeren CDN-Mirror treffen; nach dem Mirror-Sync wechseln die Links zurück auf feste CDN-Dateinamen.
- **GitHub Releases** — offizielle Release-Seite mit Versionsarchiv, Signaturen und vollständigen Release Notes.

| Plattform | Direkt-Download                                                                                                                                                                                                                                                                                                                                                                                                                         | GitHub Releases                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows   | [![Windows x64](https://img.shields.io/badge/Windows_x64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-Setup-0.7.5-x64.exe) [![Windows arm64](https://img.shields.io/badge/Windows_arm64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-Setup-0.7.5-arm64.exe) | [![Windows x64](https://img.shields.io/badge/Windows_x64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-Setup-0.7.5-x64.exe) [![Windows arm64](https://img.shields.io/badge/Windows_arm64-0078D6?style=for-the-badge&logo=windows&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-Setup-0.7.5-arm64.exe) |
| macOS     | [![macOS Apple Silicon](https://img.shields.io/badge/macOS_Apple_Silicon-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-arm64.dmg) [![macOS Intel](https://img.shields.io/badge/macOS_Intel-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-x64.dmg)     | [![macOS Apple Silicon](https://img.shields.io/badge/macOS_Apple_Silicon-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-arm64.dmg) [![macOS Intel](https://img.shields.io/badge/macOS_Intel-000000?style=for-the-badge&logo=apple&logoColor=white)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-x64.dmg)     |
| Linux     | [![Linux AppImage](https://img.shields.io/badge/Linux_AppImage-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-x64.AppImage) [![Linux deb](https://img.shields.io/badge/Linux_deb-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-amd64.deb)              | [![Linux AppImage](https://img.shields.io/badge/Linux_AppImage-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-x64.AppImage) [![Linux deb](https://img.shields.io/badge/Linux_deb-FCC624?style=for-the-badge&logo=linux&logoColor=black)](https://github.com/legeling/PromptHub/releases/latest/download/PromptHub-0.7.5-amd64.deb)              |

> **Apple Silicon oder Intel?** M1/M2/M3/M4 → `arm64`. Intel-Macs → `x64`.
> **Windows arch?** Die meisten Geräte → `x64`. Nur ARM-Geräte der Klasse Surface Pro X → `arm64`.

### macOS via Homebrew

```bash
brew tap legeling/tap
brew install --cask prompthub
```

Für Updates `brew upgrade --cask prompthub` verwenden. Mische Homebrew nicht mit dem In-App-Updater, sonst weicht die von Homebrew erfasste Version vom tatsächlich installierten Stand ab.

### macOS-Sicherheitsprüfung

Die macOS-Pakete werden mit Developer ID signiert und von Apple notarisiert. Installiere PromptHub über GitHub Releases, den offiziellen Spiegel oder Homebrew. Wenn macOS die App weiterhin nicht verifizieren kann, lade die aktuelle Release-DMG erneut herunter und installiere sie neu.

Frühe `0.5.9`-Preview-Builds und ältere historische Builds sind möglicherweise noch nicht signiert und notarisiert. Wenn du bewusst eine solche historische Version heruntergeladen hast und macOS „PromptHub ist beschädigt" oder „Entwickler kann nicht überprüft werden" meldet, führe aus:

```bash
sudo xattr -rd com.apple.quarantine /Applications/PromptHub.app
```

Danach erneut öffnen. Pfad anpassen, wenn die App an einem anderen Ort installiert ist.

<div align="center">
  <img src="./imgs/install.png" width="60%" alt="macOS-Installationswarnung"/>
</div>

### Vorschau-Kanal

Der Vorschaukanal lässt sich unter _Einstellungen → Über_ aktivieren. PromptHub prüft stabile und Vorabversionen und bietet die neueste an, etwa `0.6.0` für `0.6.0-beta.2`. Nach dem Deaktivieren werden nur stabile Versionen angeboten, niemals automatische Downgrades. Erkennt eine ältere installierte Vorschau `0.6.0` nicht, deaktivieren Sie den Vorschaukanal und prüfen Sie erneut.

<div id="screenshots"></div>

## Screenshots

> Diese historischen Screenshots aus 0.5.9 zeigen Prompt, Skill, MCP, Plugin und Rules. Die Oberfläche wurde in 0.6.0 weiterentwickelt.

<div align="center">
  <p><strong>Zwei-Spalten-Home</strong></p>
  <img src="./imgs/1-index.png" width="80%" alt="Hauptansicht"/>
  <br/><br/>
  <p><strong>Skill Store</strong></p>
  <img src="./imgs/10-skill-store.png" width="80%" alt="Skill Store"/>
  <br/><br/>
  <p><strong>Skill-Detail mit Ein-Klick-Installation auf Plattformen</strong></p>
  <img src="./imgs/11-skill-platform-install.png" width="80%" alt="Skill-Plattforminstallation"/>
  <br/><br/>
  <p><strong>MCP-Workspace</strong></p>
  <img src="./imgs/18-mcp-workspace.png" width="80%" alt="MCP-Workspace"/>
  <br/><br/>
  <p><strong>Plugin-Workspace</strong></p>
  <img src="./imgs/19-plugin-workspace.png" width="80%" alt="Plugin-Workspace"/>
  <br/><br/>
  <p><strong>Rules-Workspace</strong></p>
  <img src="./imgs/13-rules-workspace.png" width="80%" alt="Rules-Workspace"/>
  <br/><br/>
  <p><strong>Projekt-Skill-Workspace</strong></p>
  <img src="./imgs/14-skill-projects.png" width="80%" alt="Projekt-Skill-Workspace"/>
  <br/><br/>
  <p><strong>Quick Add (manuell / Analyse / KI-Generierung)</strong></p>
  <img src="./imgs/15-quick-add-ai.png" width="80%" alt="Quick Add"/>
  <br/><br/>
  <p><strong>Aussehen und Motion-Einstellungen</strong></p>
  <img src="./imgs/17-appearance-motion.png" width="80%" alt="Erscheinungseinstellungen"/>
</div>

<div id="features"></div>

## Funktionen

### 📝 Prompt-Verwaltung

- Ordner, Tags, Favoriten mit Drag-Sortierung; volle CRUD-Abdeckung
- Templating mit `{{variable}}`; Kopieren / Testen / Verteilen öffnet ein Formular für die Werte
- Volltextsuche (FTS5), Markdown-Rendering mit Code-Highlighting, Anhänge und Medienvorschau
- Kartenansicht im Desktop unterstützt Doppelklick-Inline-Bearbeitung von User- und System-Prompt

### 🧩 Skill Store und Ein-Klick-Verteilung

- **Skill Store** mit 20+ kuratierten Skills (Anthropic, OpenAI usw.) plus stapelbaren benutzerdefinierten Quellen (GitHub-Repo / skills.sh / lokaler Ordner)
- **Ein-Klick-Installation** für Claude Code, Cursor, Windsurf, Codex, Antigravity, Kiro, Kilo Code, Qoder, QoderWork, CodeBuddy, Trae, OpenCode und 15+ weitere; Gemini bleibt nur als Enterprise- und Paid-API-Kompatibilitätsziel erhalten
- **Lokaler Scan** erkennt vorhandene SKILL.md-Dateien, sodass du nicht mehr zwischen Werkzeugverzeichnissen kopieren musst
- **Symlink- / Copy-Modi** — Symlink für gemeinsame Bearbeitung, Copy für unabhängige Plattformkopien
- **Plattformbezogenes Skill-Verzeichnis-Override** hält Scan und Installation auf demselben Pfad
- **KI-Übersetzung & Politur** auf vollem SKILL.md-Niveau mit Sidecar-Speicherung, Side-by-Side- und Volltextübersetzung
- **Sicherheitsrichtlinie** steuert Inhalts- und KI-Scans bei Installation/Aktualisierung global, je Kanal oder je Store; Pfad-, Archiv-, Symlink-, Größen-, Pflichtdatei- und Fingerprint-Prüfungen bleiben immer aktiv
- **GitHub-Token** für Store- und Repo-Imports reduziert anonymes Rate-Limiting
- **Tag-Filter** für installierte Skills und beim Browsen im Store

### 📐 Rules (KI-Coding-Regeln)

- Ein Ort für `.cursor/rules`, `.claude/CLAUDE.md`, AGENTS.md und Verwandte
- Manuell hinzugefügte Projektregeln nach Verzeichnis gruppiert
- Verbunden mit ZIP-Export, WebDAV, selbst gehosteter Sicherung/Wiederherstellung sowie Web-Import/-Export

### 🤖 Projekt- und Agent-Asset-Workspace

- Scannt typische Projektorte: `.claude/skills`, `.agents/skills`, `skills`, `.gemini` usw.
- Projektbezogene Skill-Workspaces halten den Projektkontext getrennt von der globalen Bibliothek
- Persönliche Bibliothek, lokales Repo und Projekt-Assets in einem Umschalter — kein Hin und Her zwischen Werkzeugverzeichnissen mehr
- Globale Prompt-Tag-Verwaltung: Suchen, Umbenennen, Zusammenführen, Löschen mit Synchronisation zwischen Datenbank und Workspace-Dateien

### 🧪 KI-Test und Generierung

- Eingebauter KI-Test mit den großen globalen und chinesischen Anbietern (OpenAI, Anthropic, Gemini, Azure, eigene Endpoints)
- Gleicher Prompt parallel an mehrere Modelle, Text- und Bildmodelle
- KI-Skill-Generierung, KI-Politur, Quick Add erzeugt jetzt direkt strukturierte Prompt-Entwürfe
- Einheitliche Endpoint-Verwaltung und Verbindungstests; präzise Fehlermeldungen für 504 / Timeout / nicht konfiguriert

### 🕒 Versionierung und Verlauf

- Jede Speicherung eines Prompts erzeugt automatisch eine Version mit Diff-Hervorhebung und Ein-Klick-Rollback
- Skills besitzen einen eigenen Versionsverlauf mit benannten Versionen, Versions-Diff und versionsgenauem Rollback
- Rules-Snapshots können vorab angesehen und in einen Entwurf zurückgesetzt werden
- Vom Store installierte Skills tracken einen Inhalt-Hash, sodass entfernte SKILL.md-Änderungen erkannt und lokale Bearbeitungen vor Konflikten geschützt werden

### 💾 Daten, Sync und Backup

- Local-First: deine Daten liegen standardmäßig auf deiner Maschine
- Vollständige Sicherung / Wiederherstellung im komprimierten `.phub.gz`-Format
- WebDAV-Sync (Jianguoyun, Nextcloud usw.)
- WebDAV- / S3-Live-Sync verwendet genau eine ausgewählte Quelle, um Multi-Writer-Konflikte zu vermeiden
- Selbst gehostetes PromptHub Web speichert unabhängig unveränderliche Snapshots; Start- und Zeitplan-Jobs laden nur hoch und ziehen oder überschreiben nie lokale Daten
- Desktop- und Web-Version müssen für Backups exakt übereinstimmen; Wiederherstellung erfolgt ausdrücklich und erstellt zuerst einen lokalen Sicherheitssnapshot

### 🔐 Datenschutz und Sicherheit

- Das Master-Passwort entsperrt private Inhalte in der App
- Private Ordner verbergen Inhalte in der App; lokale Dateien werden nicht verschlüsselt
- Plattformübergreifend offline nutzbar: macOS / Windows / Linux
- 7 Oberflächensprachen: 简体中文, 繁體中文, English, 日本語, Deutsch, Español, Français

<div id="quick-start"></div>

## Erste Schritte

1. **Ersten Prompt anlegen.** Auf **+ Neu** klicken, Titel, Beschreibung, System- und User-Prompt eintragen. `{{name}}` wird zur Variable; beim Kopieren oder Testen erscheint ein Formular.

2. **Skills hinzufügen.** Skills-Tab öffnen. Aus dem Store auswählen oder _Lokal scannen_ anklicken, um vorhandene SKILL.md-Dateien zu finden.

3. **In KI-Werkzeuge installieren.** Auf der Skill-Detailseite die Zielplattform wählen. PromptHub installiert die SKILL.md ins erwartete Verzeichnis der Plattform — als Symlink (Live-Bearbeitung) oder als unabhängige Kopie.

4. **Sync oder Backup (optional).** _Einstellungen → Daten_ konfiguriert WebDAV / S3 für Live-Sync oder eine selbst gehostete PromptHub-Web-Instanz für unabhängige Wiederherstellungs-Snapshots.

<div id="self-hosted-web"></div>

## Selbst gehostetes Web

PromptHub Web ist ein leichtgewichtiger Browser-Begleiter, den du per Docker auf einem NAS, VPS oder LAN-Rechner betreiben kannst. Es ist **kein** Managed-Cloud-Service. Einsatzfälle:

- Auf PromptHub-Daten via Browser zugreifen
- Unveränderliche Desktop-Wiederherstellungs-Snapshots speichern, ohne den aktiven Web-Workspace zu verändern
- Daten innerhalb des eigenen Netzwerks halten

```bash
cd apps/web
cp .env.example .env
docker compose up -d --build
```

In `.env` mindestens setzen:

- `JWT_SECRET`: ≥ 32 zufällige Zeichen
- `ALLOW_REGISTRATION=false`: nach Anlage des ersten Admins ausgeschaltet lassen
- `DATA_ROOT`: Datenwurzel; darunter werden `data/`, `config/`, `logs/`, `backups/` erstellt

Standard: `http://localhost:3871`. Der erste Aufruf landet auf `/setup`; der erste Nutzer wird Administrator.

Desktop verbinden: _Einstellungen → Daten → Self-Hosted PromptHub_. Version und Backup-Fähigkeit prüfen, Remote-Snapshot erstellen, den neuesten Snapshot ausdrücklich wiederherstellen oder reine Upload-Backups beim Start / nach Zeitplan aktivieren. Automatische Jobs ziehen, mergen oder ersetzen keine lokalen Daten.

Detaillierte Deployment- / Upgrade- / Backup- / GHCR-Image- / Dev-Hinweise in [`web-self-hosted.md`](./web-self-hosted.md).

In 0.6.2 nutzen Desktop und CLI gemeinsame Core-Abläufe für Skills, MCP und Plugins. Self-Hosted Web und Cloudflare unterstützen Speicherung, Bearbeitung, Versionen, Import/Export vollständiger Pakete und Synchronisierung. Agent-Verteilung, Scans von Serververzeichnissen und SSH-Installation sind dort nicht verfügbar. Die CLI wird separat gepackt und installiert.

<div id="cli"></div>

## CLI

Die CLI ist für Scripting, Massen-Import/-Export und Automatisierung gedacht. Die Desktop-App installiert **kein** `prompthub`-Shell-Kommando automatisch; pack und installiere es aus dem Repo:

```bash
pnpm pack:cli
pnpm add -g ./apps/cli/prompthub-cli-*.tgz
prompthub --help
```

Oder ohne Installation aus dem Quellcode laufen lassen:

```bash
pnpm --filter prompthub-cli dev -- prompt list
pnpm --filter prompthub-cli dev -- skill scan
```

Ressourcen-Kommandos (jedes akzeptiert `--help`):

```text
prompt    list / get / create / update / delete / duplicate / search
          versions / create-version / delete-version / diff / rollback
          use / copy
          list-tags / rename-tag / delete-tag

folder    list / get / create / update / delete / reorder

agent     list / get / enable / disable
          add / update / configure / reset / delete
          config list|read (schreibgeschuetzt, mit Maskierung geheimer Werte)
          identity get|set

rules     list / scan / read / save / rewrite
          versions / version-read / version-restore / version-delete
          add-project / remove-project
          export / import

skill     list / get / import (Alias: install) / delete / remove
          versions / create-version / rollback / delete-version
          export / scan / scan-safety / sync-from-repo
          platforms / platform-status / distribute / redistribute / undistribute
          (Aliase: install-md / uninstall-md)
          repo-files / repo-read / repo-write / repo-delete / repo-mkdir / repo-rename

ai        providers / provider-add / provider-delete
          models / model-add / model-delete
          routes / route-set / route-clear

workspace export / import

doctor    database-lock [--recover]
```

Skill-Import, Versions-Snapshots und Verteilung verwenden gemeinsam die eingebauten Ausschlussregeln sowie eine `.prompthubignore` im Paketstamm. Verdächtige private Schlüssel, Zugriffstoken und Passwörter werden vor dem Schreiben blockiert. Erfolgreiche Ausgaben sind standardmäßig begrenzte Zusammenfassungen; vollständige Skill-Inhalte und Datei-Snapshots werden nur mit `--full` ausgegeben.

Häufige globale Flags:

- `--output json|table` — Ausgabeformat
- `--summary` — begrenzte Zusammenfassung ausgeben (Standard)
- `--full` — vollständigen Ressourceninhalt ausgeben
- `--quiet` — stdout bei Erfolg unterdrücken, stderr-Fehler beibehalten
- `--data-dir <path>` — überschreibt das `userData`-Verzeichnis
- `--app-data-dir <path>` — überschreibt die App-Datenwurzel
- `--version|-v` — gibt die CLI-Version aus

<div id="changelog"></div>

## Änderungsprotokoll

Vollständiges Changelog: **[CHANGELOG.md](../CHANGELOG.md)**

### v0.7.5 (2027-01-01, stabil)

[PromptHub 0.7.5](../CHANGELOG.md#075---2027-01-01)

### v0.7.4 (2026-12-31, stabil)

[PromptHub 0.7.4](../CHANGELOG.md#074---2026-12-31)

### v0.7.3 (2026-12-24, stabil)

[PromptHub 0.7.3](../CHANGELOG.md#073---2026-12-24)

### v0.7.2 (2026-12-23, stabil)

[PromptHub 0.7.2](../CHANGELOG.md#072---2026-12-23)

### v0.7.1 (2026-12-17, stabil)

[PromptHub 0.7.1](../CHANGELOG.md#071---2026-12-17)

### v0.7.0 (2026-12-14, stabil)

[PromptHub 0.7.0](../CHANGELOG.md#070---2026-12-14)

### v0.6.9 (2026-12-12, stabil)

[PromptHub 0.6.9](../CHANGELOG.md#069---2026-12-12)

### v0.6.8 (2026-12-11, stabil)

[PromptHub 0.6.8](../CHANGELOG.md#068---2026-12-11)

### v0.6.7 (2026-12-11, stabil)

[PromptHub 0.6.7](../CHANGELOG.md#067---2026-12-11)

### v0.6.6 (2026-12-10, stabil)

[PromptHub 0.6.6](../CHANGELOG.md#066---2026-12-10)

### v0.6.5 (2026-12-10, stabil)

[PromptHub 0.6.5](../CHANGELOG.md#065---2026-12-10)

### v0.6.4 (2026-12-07, stabil)

[PromptHub 0.6.4](../CHANGELOG.md#064---2026-12-07)

### v0.6.3 (2026-11-21, stabil)

[PromptHub 0.6.3](../CHANGELOG.md#063---2026-11-21)

### v0.6.2 (2026-10-27, stabil)

Arbeitsbereiche lassen sich mit geschützten Entwürfen aktualisieren und Tags neu ordnen. Vollständige Backups und Remote-Wiederherstellung sind vereinheitlicht; CLI-Erkennung und Agent-Anbieter sind korrigiert. Antigravity Desktop und CLI werden getrennt erkannt.

### v0.6.1 (2026-10-21, Stable)

Neue Plugin-Marktplatzquellen, native Codex-Plugin-Verwaltung und plattformübergreifende Ressourcenverwaltung. Verbesserte Installationsrückmeldungen, Update-Dialoge und Skill-Dateiaktualisierung; behobene Startprobleme bei der Migration älterer Zugangsdaten und kopierbare Startfehlerprotokolle.

### v0.6.0 (2026-10-18, Stable)

`0.6.0` wurde am 2026-10-18 mit Paketen für Windows, macOS, Linux und die eigenständige CLI veröffentlicht.

- **Speicherung, Synchronisierung und Upgrades**: SQLite verwaltet strukturierte Daten; vollständige Pakete und Historien bleiben wiederherstellbar. Automatische WebDAV/S3-Synchronisierung erhält gemeinsame Ausgangsstände und Konfliktprüfung; die Startmigration älterer Daten wurde korrigiert.

- Tags direkt im Kontextmenü, Stapel-Tags sowie Nutzungszahlen, Sortierung und Sprünge zum Tag-Filter
- Stapelaktionen für Favoriten, Verschieben, Löschen und Tags in Tabellen-, Karten- und Galerieansichten, Startordner-Wiederherstellung und Ctrl+F / Cmd+F-Suche
- Einklappbare Quellen/Notizen, leichter zugängliche Referenzmedien, Filter-Reset bei leeren Ergebnissen und lokalisierte Sicherheitsfehler
- AND-Volltextsuche mit mehreren Begriffen, Root-Erstellung über die obere Leiste, konsistente Ordner beim Verschieben von Teilbäumen und auswahlgesteuerte Baumexpansion
- Fensterweite Backup-Importvorschau, Migrationshinweise und Web-Ordnersichtbarkeit mit unveränderten Berechtigungsprüfungen

### v0.6.0-beta.2 (2026-09-03, Preview)

- Der Bild-Workspace bietet Ganzbildbearbeitung, Weiterarbeit mit Ergebnissen, GPT-Image-Edits und ein nicht überlagerndes Detailpanel
- Öffentliche Skills von GitHub, GitLab.com und kompatiblen Gitea-Instanzen können ohne Git über begrenzte HTTPS-Archive geladen werden
- Rules-Wiederherstellung bewahrt externe Änderungen und Historie; Upgrade-Sicherungspunkte, Aufbewahrung und gemischte Prompt-Layouts wurden gehärtet
- Der Updater unterstützt automatische, offizielle und Mirror-Quellen, Release Notes, Übertragungswerte und den macOS-Menüleistenstatus
- Doubao Work Skill-Unterstützung sowie Korrekturen für gespeicherte Schließaktionen und globale OpenCode-Sitzungen
- Zum Zeitpunkt dieser Preview war `v0.5.9` die stabile Version

### v0.6.0-beta.1 (2026-08-20, Ersatz-Preview)

- Der einheitliche Agent-Workspace verwaltet Skills, MCP, Plugins, Rules, Provider/Modelle, Konfigurationsdateien, Kontingente und Verläufe an einem Ort
- File-first canonical authority, Wiederherstellungskandidaten, Self-Heal und ein paketierter Windows-`0.5.9`-Upgrade-Gate mit zwei Starts schützen Preview-Daten
- Begrenzte SQLite-Temporärpfade beheben den zweiten Start nach einer Überschreibinstallation; die betroffene Preview wird unter demselben Beta-Tag ersetzt
- Bereits installierte alte `v0.6.0-beta.1`-Pakete müssen manuell heruntergeladen und überschrieben werden, da ein Ersatz mit derselben Version kein Auto-Update auslöst
- Zum Zeitpunkt dieser Preview war `v0.5.9` die stabile Version

### v0.5.9 (2026-07-09, Stable)

- Plugin-Management stabilisiert: My Plugins / Plugin Store / Agent Plugin folgen jetzt dem Skill-Stil für Installation, Details, Versions-Snapshots, Source-Update-Prüfung, Batch-Aktionen, Agent-Verteilung und Child Skill / MCP Import
- MCP-Management und Sync erweitert: MCP-Workspace, offizieller Template-Store, Agent-Zielverteilung, Health Checks, selektiver .env-Import, CLI-MCP-Befehle und One-Click-Resync-Design sind konsolidiert
- Vollständiger Agent-Asset-Sync umfasst nun My Skills, My MCP, My Plugins, Rules und zugehörige Daten in Self-hosted Sync und Backup/Restore
- Skill-Source-Updates nutzen SHA-256-Package-Fingerprints und Drei-Wege-Abgleich, inklusive Fixes für Registry-Fingerprints, content-url Baselines und URL-Credential-Redaction
- Plugin-Source-Updates und Store-Batch-Updates zeigen nun Diffs und verlangen Bestätigung, bevor lokale Packages ersetzt werden
- Prompts unterstützen benutzerdefinierte Ausgabeformat-Sequenzen mit Sortierung, Persistenz und Backup
- macOS-Releases sind mit Developer-ID-Signatur, Notarisierung, DMG/ZIP-Verifikation und Gatekeeper-Prüfung gehärtet

### v0.5.9-beta.1 (2026-06-14, Preview)

- MCP-Management-Workspace als Preview: lokale MCP-Bibliothek, offizieller Template-Store, Agent-Zielverteilung, Health Checks, selektiver .env-Import und CLI-MCP-Befehle
- Prompt-Beziehungsbaum und semantische Beziehungen: Drag-to-group für Eltern/Kinder, Auf-/Zuklappen, Elternlabels, Kinderzähler und Beziehungsnavigation in der Detailansicht
- Git-Skill-Import korrigiert: SSH-GitHub-Scans klonen lokal, URL-Änderungen können neu gescannt werden, HTTPS-Rate-Limits empfehlen SSH
- Skill-Bildvorschau unterstützt Mausrad-Zoom, Greifen/Schieben, feste Steuerelemente unten rechts und Vollbildvorschau
- Skill-Versionen starten sichtbar bei v1, und ein Klick auf den Detailtitel kopiert den Skill-Namen

### v0.5.8 (2026-06-04)

- Dedizierter Image-Reverse-Prompt-Workflow mit Vision-Modellen, Vorschau/Kopieren vor dem Speichern und optionalem Referenzbild
- KI-Modellkonfiguration nach Anbietern, Modellfähigkeiten und Business-Routen neu strukturiert
- ClawHub und skill.sh Stores mit Remote-Suche, Kategorien, Paging/Laden, Cache und vollständiger Skill-Paketinstallation ergänzt
- Skill-Lifecycle über My Skills, Project Skills, Agent Skills, Plattformen, copy / symlink, eingebaute Skills und externe Symlinks gehärtet
- Update-Prüfungen für GitHub, Gitea und self-hosted Git sind genauer und ignorieren übliche Cache-Dateien

### v0.5.8-beta.3 (2026-06-02, Vorschau)

- Skill-Dateiansichten nutzen jetzt einen leichten Code-Editor mit Syntax-Highlighting, Zeilennummern, Zeilenumbruch und genaueren Datei-Icons
- Aus GitHub importierte My Skills können jetzt direkt auf der Detailseite Quell-Updates prüfen und vor dem Anwenden einen Versions-Snapshot erstellen
- Cherry Studio, Agent Skills, Project Skills, copy / symlink, built-in Skills und externe Symlink-Zustände wurden weiter gehärtet
- Prompt- / Skill-Versionshistorien nutzen jetzt eine besser durchsuchbare Tabellenansicht

### v0.5.7 (2026-05-29)

- Prompt AI Quick Rewrite ist jetzt als gemeinsamer Dialog in Detailseite, Detailmodal und Kontextmenü verfügbar
- Gleichnamige Skill-Varianten werden jetzt als eigenständige Varianten mit gemeinsamer Identity- und Containerlogik unterstützt
- Backup-Restore, Remote-Git-Scanning und persistente Verifizierungsanzeige im AI Workbench wurden weiter gehärtet

### v0.5.7-beta.2 (2026-05-28, Vorschau)

- Git-Store-Quellen unterstützen jetzt `branch / directory`, Remote-Branch-Vorschläge sowie GitHub / SSH / selbst gehostete Git-Repositories
- Der Import von Projekt-Skills unterstützt jetzt erweiterte `copy / symlink`-Modi mit projektbezogener Präferenzspeicherung
- Agent-Verwaltung und Skill-Plattform-Installation bringen jetzt eingebaute `Kilo Code`-Unterstützung statt `Roo Code`

### v0.5.7-beta.1 (2026-05-26, Vorschau)

- Vereinheitlichtes vollständiges Agent-Konfigurationsmodell für built-in und custom agents mit direkten Overrides für `root / skills / rules / agents / commands / config`
- Neue built-in Presets `Cline` und `Trae CN`; der Rules-Workspace aktualisiert sich sofort nach Agent-Änderungen
- Direkte projektlokale Skill-Verteilung in Agent-Ordner, standardmäßig `.agents/skills`, mit Multi-Target-Auswahl
- Wenn Symlink-Installationen auf Copy zurückfallen, zeigt PromptHub jetzt explizite Warnungen statt einen normalen Erfolg vorzutäuschen
- Das Inline-Editing im Prompt-Detail öffnet jetzt exakt das doppelt angeklickte Feld und bleibt näher am normalen Detail-Layout

### v0.5.6 (2026-05-12)

**Funktionen**

- 🧭 **Rules-Workspace.** Eine eigenständige Rules-Seite im Desktop, die globale Regeln und manuell hinzugefügte Projektregeln verwaltet — Suche, Snapshot-Vorschau, Restore-to-Draft, ZIP-Export / WebDAV / selbst gehostete Sicherung-Wiederherstellung / Web-Import-Export.
- 📁 **Projekt-Skill-Workspace.** Skill-Workspaces je Projekt, scannt automatisch die üblichen Orte und erlaubt Vorschau / Import / Verteilung im Projektkontext.
- 🤖 **Quick Add erzeugt Prompts per KI.** Zusätzlich zur Analyse vorhandener Prompts kann Quick Add nun aus Zielen und Constraints einen strukturierten Prompt-Entwurf erzeugen.
- 🏷️ **Globale Prompt-Tag-Verwaltung.** Zentrales Suchen / Umbenennen / Zusammenführen / Löschen im Tag-Bereich der Sidebar, synchron mit Datenbank und Workspace-Dateien.
- 🔐 **GitHub-Token für den Skill Store.** Authentifiziertes GitHub-Kontingent reduziert anonyme Rate-Limit-Fehler beim Store- und Repo-Import.

**Korrekturen**

- ✍️ Karten-Detail unterstützt Doppelklick-Bearbeitung für User- und System-Prompts
- 🪟 Flackern des Update-Dialogs, instabiler Download-Button und `minimizeOnLaunch`, das Login-Autostart nicht respektierte
- ↔️ Drei-Spalten-Resize, Doppelklick-Reset, Titel-Umbruch und Store-Suche der Skills wieder geradegerückt
- 🔁 Konsistenz von Rules / Skill-Extras / verwalteten Kopien zwischen ZIP-Export, WebDAV, selbst gehosteter Sicherung-Wiederherstellung und Web-Import/-Export
- 🖼️ Self-hosted Web-Login nutzt jetzt einmalige Bild-CAPTCHAs

**Verbesserungen**

- 🏠 Zwei-Spalten-Home unterstützt stabil Modulsichtbarkeit, Drag-Sortierung und einen unabhängigen Hintergrund-Toggle
- ☁️ Nur eine aktive Sync-Quelle steuert die automatische Synchronisierung, vermeidet Multi-Provider-Schreibkonflikte
- ✨ Vollständiges Motion-System im Desktop-Renderer (duration / easing / scale-Tokens, vier Intent-Komponenten `<Reveal>` `<Collapsible>` `<ViewTransition>` `<Pressable>`, drei Nutzerstufen). framer-motion wurde durch `tailwindcss-animate` ersetzt; der `ui-vendor`-Chunk ging von 54 KB auf 16 KB gzip.
- 🪶 Lange Listen (Skill-Liste / Prompt-Galerie / Kanban / Inline-Prompt-Liste) nutzen jetzt `@tanstack/react-virtual`, der handgebaute `setTimeout`-Chunk-Renderer entfällt.

<div id="roadmap"></div>

## Roadmap

### v0.7.5 ← Stable

[PromptHub 0.7.5](../CHANGELOG.md#075---2027-01-01)

### v0.7.4

[PromptHub 0.7.4](../CHANGELOG.md#074---2026-12-31)

### v0.7.3

[PromptHub 0.7.3](../CHANGELOG.md#073---2026-12-24)

### v0.7.2

[PromptHub 0.7.2](../CHANGELOG.md#072---2026-12-23)

### v0.7.1

[PromptHub 0.7.1](../CHANGELOG.md#071---2026-12-17)

### v0.7.0

[PromptHub 0.7.0](../CHANGELOG.md#070---2026-12-14)

### v0.6.9

[PromptHub 0.6.9](../CHANGELOG.md#069---2026-12-12)

### v0.6.8

[PromptHub 0.6.8](../CHANGELOG.md#068---2026-12-11)

### v0.6.7

[PromptHub 0.6.7](../CHANGELOG.md#067---2026-12-11)

### v0.6.6

[PromptHub 0.6.6](../CHANGELOG.md#066---2026-12-10)

### v0.6.5

[PromptHub 0.6.5](../CHANGELOG.md#065---2026-12-10)

### v0.6.4

[PromptHub 0.6.4](../CHANGELOG.md#064---2026-12-07)

### v0.6.3

[PromptHub 0.6.3](../CHANGELOG.md#063---2026-11-21)

### v0.6.2

Arbeitsbereiche lassen sich mit geschützten Entwürfen aktualisieren und Tags neu ordnen. Vollständige Backups und Remote-Wiederherstellung sind vereinheitlicht; CLI-Erkennung und Agent-Anbieter sind korrigiert. Antigravity Desktop und CLI werden getrennt erkannt.

### v0.6.1

Neue Plugin-Marktplatzquellen, native Codex-Plugin-Verwaltung und plattformübergreifende Ressourcenverwaltung. Verbesserte Installationsrückmeldungen, Update-Dialoge und Skill-Dateiaktualisierung; behobene Startprobleme bei der Migration älterer Zugangsdaten und kopierbare Startfehlerprotokolle.

### v0.5.9

- Plugin / MCP Management folgt jetzt der Skill-Erfahrung über Stores, Agent-Verteilung, Details, Tag-Filter, Update-Prüfung und Safety Checks hinweg
- Agent-Asset-Sync, Netzwerkproxy, CLI-Projektinstallationen und Skill-Source-Update-Checks sind stabil
- Prompt-Beziehungsbäume, Windows-Agent-Pfade, Web-Captcha-Schalter, macOS-Signierung/Notarisierung und Release-Pipeline-Fixes erreichen Stable-Nutzer

### v0.5.8

- Image-Reverse-Prompts, Modellanbieter/Fähigkeiten/Routen und Bildtest-Flows sind stabil
- Skill-Lifecycle für Stores, Git, Agents, Projekte, Plattformen, copy / symlink und eingebaute Skills ist konsolidiert
- ClawHub / skill.sh Stores, Update-Prüfungen, Codeansicht, Dateiicons und Versionshistorie wurden verbessert

### v0.5.7

- Prompt AI Quick Edit, gleichnamige Skill-Varianten, Remote-Git-Scan und AI-Workbench-Verifizierung wurden gehärtet

### v0.5.6

Siehe Changelog oben.

### v0.5.5

- Skill-Store-Installation hält einen Inhalt-Hash; Erkennung entfernter SKILL.md-Änderungen mit Schutz vor lokalen Konflikten
- Vollständige Dokument-Übersetzung als Sidecar persistiert, mit Volltextübersetzung und immersivem Side-by-Side
- Daten-Pfadwechsel wirkt nun durch echten Relaunch
- Klarere KI-Test- / Übersetzungsfehler (504 / Timeout / nicht konfiguriert)
- Fix für Web/Docker-Medien-Upload; `local-image://` / `local-video://` werden automatisch aufgelöst
- Vorschau-Update-Linie gehärtet
- Issue-Formulare synchronisieren `version: x.y.z`-Labels automatisch

### v0.4.x

- KI-Workbench mit Modellverwaltung, Endpoint-Bearbeitung, Verbindungstests, Szenario-Defaults
- skills.sh-Community-Store mit Rankings, Installationszahlen und Stars
- skill-installer-Gott-Klasse aufgeteilt, SSRF-Schutz, URL-Protokoll-Validierung
- Skill-Ein-Klick-Installation auf ein Dutzend Plattformen (Claude Code, Cursor, Windsurf, Codex usw.)
- KI-Übersetzung, KI-Skill-Generierung, lokaler Batch-Scan

### Geplant / in Erwägung

- [ ] Browser-Erweiterung, die PromptHub innerhalb von ChatGPT / Claude anzapft
- [ ] Mobile-Begleiter: ansehen, suchen, leichtes Bearbeiten und Synchronisieren
- [ ] Plugin-Schicht für lokale Modelle (Ollama) und eigene KI-Anbieter
- [ ] Prompt Store: Wiederverwendung community-validierter Prompts
- [ ] Reichhaltigere Variablentypen: Auswahlboxen, dynamische Daten
- [ ] Von Nutzern hochgeladene Skills

<div id="dev"></div>

## Aus Quellcode

Erfordert Node.js ≥ 24 und pnpm 9.

```bash
git clone https://github.com/legeling/PromptHub.git
cd PromptHub
pnpm install

# Desktop-Dev
pnpm electron:dev

# Desktop-Build
pnpm build

# Self-hosted-Web-Build
pnpm build:web
```

`pnpm build` baut nur die Desktop-App. Das Web-Bundle erfordert `pnpm build:web`.

| Befehl                                           | Zweck                               |
| ------------------------------------------------ | ----------------------------------- |
| `pnpm electron:dev`                              | Vite + Electron Dev-Umgebung        |
| `pnpm dev:web`                                   | Web-Dev-Server                      |
| `pnpm lint` / `pnpm lint:web`                    | Lint                                |
| `pnpm typecheck` / `pnpm typecheck:web`          | TypeScript-Prüfung                  |
| `pnpm test -- --run`                             | Desktop Unit + Integration Tests    |
| `pnpm test:e2e`                                  | Playwright e2e                      |
| `pnpm verify:web`                                | Web lint + typecheck + test + build |
| `pnpm test:release`                              | Desktop-Pre-Release-Gate            |
| `pnpm --filter @prompthub/desktop bundle:budget` | Bundle-Budget-Prüfung Desktop       |

<div id="project-structure"></div>

## Repository-Struktur

```text
PromptHub/
├── apps/
│   ├── desktop/   # Electron-Desktop-App
│   ├── cli/       # eigenständige CLI (auf packages/core)
│   └── web/       # Self-hosted Web
├── packages/
│   ├── core/      # CLI- und Desktop-gemeinsame Kernlogik
│   ├── db/        # gemeinsame Datenebene (SQLite-Schema, Queries)
│   └── shared/    # gemeinsame Typen, IPC-Konstanten, Protokolldefinitionen
├── docs/          # Anleitungen, Subsystem-Referenzen, Standards & ADRs
├── release-channels.json
├── README.md
├── CONTRIBUTING.md
└── package.json
```

<div id="contributing"></div>

## Mitwirken & Docs

- Einstieg: [CONTRIBUTING.md](../CONTRIBUTING.md)
- Vollständige Anleitung: [`docs/contributing.md`](./contributing.md)
- Docs-Index: [`docs/README.md`](./README.md)
- Subsystem-Referenzen: [`docs/subsystems/README.md`](./subsystems/README.md)
- Code- & Test-Standards: [`docs/code-standards.md`](./code-standards.md) · [`docs/testing-standards.md`](./testing-standards.md)

Wenn eine Änderung Schnittstellen, Zustandsübergänge, Speicherstrukturen oder Fehlerverhalten betrifft, aktualisiere im selben PR die zugehörige [Subsystem-Referenz](./subsystems/README.md) und prüfe mit `pnpm docs:check`.

<div id="meta"></div>

## Lizenz

[AGPL-3.0](../LICENSE)

## Feedback

- Issues: [GitHub Issues](https://github.com/legeling/PromptHub/issues)
- Ideen: [GitHub Discussions](https://github.com/legeling/PromptHub/discussions)

## Gebaut mit

[Electron](https://www.electronjs.org/) · [React](https://react.dev/) · [TailwindCSS](https://tailwindcss.com/) · [Zustand](https://zustand-demo.pmnd.rs/) · [Lucide](https://lucide.dev/) · [@tanstack/react-virtual](https://tanstack.com/virtual) · [tailwindcss-animate](https://github.com/jamiebuilds/tailwindcss-animate)

## Mitwirkende

Danke an alle, die zu PromptHub beigetragen haben.

<a href="https://github.com/legeling/PromptHub/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=legeling/PromptHub" alt="Contributors" />
</a>

## Star-Verlauf

<a href="https://star-history.dera.page/#legeling/PromptHub&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://star-history.dera.page/svg?repos=legeling/PromptHub&type=Date&theme=dark" />
    <img alt="Star-Verlauf" src="https://star-history.dera.page/svg?repos=legeling/PromptHub&type=Date" />
  </picture>
</a>

## Community

Tritt der PromptHub-Community für Support, Feedback, Release-News und frühe Vorschauen bei.

<div align="center">
  <a href="https://discord.gg/zmfWguWFB">
    <img src="https://img.shields.io/badge/Discord-Join%20PromptHub%20Community-5865F2?style=for-the-badge&logo=discord&logoColor=white" alt="Join PromptHub Discord Community" />
  </a>
  <p><strong>Discord ist der empfohlene Kanal: Ankündigungen, Support, Release-News.</strong></p>
</div>

<br/>

### QQ-Gruppe (Chinesisch)

Wer QQ bevorzugt, kann der PromptHub-QQ-Gruppe beitreten:

- Gruppen-ID: `704298939`

<div align="center">
  <img src="./imgs/qq-group.jpg" width="320" alt="PromptHub QQ-Gruppen-QR"/>
  <p><strong>QR scannen, um der PromptHub-QQ-Gruppe beizutreten</strong></p>
</div>

## Sponsern

Wenn PromptHub für deine Arbeit nützlich ist, lade den Autor gern auf einen Kaffee ein.

<div align="center">
  <table>
    <tr>
      <td align="center">
        <img src="./imgs/donate/wechat.png" width="200" alt="WeChat Pay"/>
        <br/>
        <b>WeChat Pay</b>
      </td>
      <td align="center">
        <img src="./imgs/donate/alipay.jpg" width="200" alt="Alipay"/>
        <br/>
        <b>Alipay</b>
      </td>
      <td align="center">
        <a href="https://www.buymeacoffee.com/legeling" target="_blank">
          <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee" height="50" />
        </a>
        <br/>
        <b>Buy Me A Coffee</b>
      </td>
    </tr>
  </table>
</div>

Kontakt: legeling567@gmail.com

Frühere Sponsoren sind in [`docs/sponsors.md`](./sponsors.md) archiviert.

---

<div align="center">
  <p>Wenn PromptHub dir nützlich ist, freut sich das Projekt über einen ⭐.</p>
</div>
