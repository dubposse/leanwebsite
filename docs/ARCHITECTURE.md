# Architektur von LeanWebsite Studio

Technische Dokumentation zu Aufbau, Datenfluss und Sicherheitsmechanismen. Einen Überblick über das Projekt gibt die [README](../README.md). Produktiv erreichbar ist die Anwendung unter <https://leanwebsite-studio.matthiasbrehm.de>.

## Inhalt

- [Projektstruktur](#projektstruktur)
- [Frontend](#frontend)
- [Social Audio](#social-audio)
- [Backend](#backend)
- [Gemeinsame Templates und HTML-Generierung](#gemeinsame-templates-und-html-generierung)
- [Datenhaltung: Neon PostgreSQL und Cloudflare R2](#datenhaltung-neon-postgresql-und-cloudflare-r2)
- [Entwurfsverwaltung und Token-Sicherheit](#entwurfsverwaltung-und-token-sicherheit)
- [Stripe Checkout, Snapshots und Idempotenz](#stripe-checkout-snapshots-und-idempotenz)
- [Webhook-Verarbeitung](#webhook-verarbeitung)
- [Geschützte Downloads](#geschützte-downloads)
- [Vertragsbestätigung und Widerruf](#vertragsbestätigung-und-widerruf)
- [Sicherheitsmechanismen](#sicherheitsmechanismen)
- [Umgebungsvariablen und Deployment](#umgebungsvariablen-und-deployment)
- [Bekannte Einschränkungen](#bekannte-einschränkungen)

## Projektstruktur

```text
api/                  Vercel Functions
  _lib/               Fachlogik: Entwürfe, Checkout, Webhook-Events, Downloads, Speicher, PDF, Diagnose
  drafts/             Entwurf anlegen (index.js), laden und speichern ([id].js)
  orders/             Status, Download, Vertragsbestätigung
  checkout.js         Stripe-Checkout-Session erzeugen
  stripe-webhook.js   Zahlungsbestätigung von Stripe
  withdrawals.js      Elektronischer Widerruf
  health.js           Health-Check
  health-db.js        Health-Check inkl. Datenbank
db/migrations/        Versionierte SQL-Migrationen
scripts/migrate.js    Migrationsläufer
shared/               Code für Browser und Server (Templates, Pakete, Texte)
src/                  Frontend (Landingpage, Builder, Bestellabschluss, rechtliche Seiten)
tests/                Offline-Tests (Hilfsfunktionen und Fakes in tests/helpers/)
public/               Statische Assets
  social-audio/       Social-Audio-Oberfläche und 102 WAV-Samples
_reference/           Referenzmaterial, nicht Teil der Anwendung
vercel.json           Rewrites und Indexierungsausschlüsse
```

## Frontend


- Vite mit Vanilla JavaScript (ES-Module) und CSS, keine UI-Frameworks.
- Das Routing erfolgt clientseitig in `src/main.js` anhand von `window.location.pathname`. Beim Build erzeugt `scripts/build-seo.js` aus der Vite-HTML-Hülle die Landingpage, seitenspezifische HTML-Varianten und die Sitemap anhand von `shared/seo.js`. `vercel.json` leitet die öffentlichen URLs auf die jeweiligen Varianten um; die Landingpage enthält ihre Builder-Links bereits im initialen HTML.
- Bestellabschluss, technische SEO-Ausgabepfade, die direkt aufrufbare Social-Audio-Vorlage und Hosts außerhalb der Produktionsdomain erhalten `X-Robots-Tag: noindex`. Preview-Builds enthalten zusätzlich ein `noindex`-Meta-Tag. Die SEO-Varianten liefern Metadaten statisch aus; die Builder- und Rechtsseiten selbst werden weiterhin clientseitig gerendert.
- Drei Builder: Artist & Band, Business und Social Audio. Die beiden Website-Builder haben eigene Mobil-Ansichten (Umschalter Formular/Vorschau); Social Audio ist ein eigenständiges responsives Studio.
- Social Audio übernimmt Oberfläche und Audio-Engine aus `_reference/social-audio/`; die produktiv ausgelieferten Dateien liegen ausschließlich unter `public/social-audio/`.
- Die Live-Vorschau läuft in einem `iframe` mit `sandbox`-Attribut (Artist & Band: `sandbox=""`, Business: `allow-scripts allow-popups`).
- Die Entwurfsreferenz (ID und Token) liegt im `localStorage`. Die Bestellabschlussseite (`src/order-complete.js`) liest sie von dort und fragt den Zahlungsstatus per POST ab (alle 4 Sekunden, maximal 45 Abfragen, solange der Webhook aussteht).

## Social Audio

- Der Builder ist unter `/builder/social-audio` erreichbar; Oberfläche und Audio-Engine basieren auf dem Prototyp. Die Fonts verwenden lokale System-Fallbacks, es werden keine externen CDNs eingebunden.
- Der WAV-Vorhörplayer (`public/social-audio/app.js`, Objekt `wavPreview`, Markup in `index.html`) ist ein eigener Player ohne `<audio>`-Element. Er kopiert das 16-Bit-PCM des bereits gerenderten WAV 1:1 in einen `AudioBuffer` (`wavToAudioBuffer`, bewusst ohne `decodeAudioData`, um kein Resampling vor der Wiedergabe zu erzeugen) und spielt ihn über einen `AudioBufferSourceNode` mit `loop`, `loopStart = 0`, `loopEnd = duration` und einem reinen Gain-Knoten (Lautstärke). Es gibt keine Crossfades oder Effekte; WAV-Rendering und -Encoding sind unverändert. Pause und Seek stoppen den Node und starten einen neuen mit Offset (ein Node ist nur einmal startbar); ein Generationszähler verhindert, dass `onended` veralteter Nodes den Zustand überschreibt. Der Loop-Schalter (Standard: an, `aria-pressed`) setzt `player.loop` live und rebased die Position. Die Wellenform-Position wird aus `audioContext.currentTime` berechnet; die Wellenform ist per Tastatur (Pfeile, Pos1, Ende) bedienbar. Hauptplayer und Vorhör schließen sich gegenseitig aus. Es gibt keine Blob-URL und keine sichtbare Download-Funktion im Vorhörplayer; das ist eine UI-Maßnahme, kein Kopierschutz.
- Ursache der hörbaren Loop-Unregelmäßigkeit (wahrscheinlich, nicht gemessen): `<audio loop>` wiederholt über die Medienpipeline des Browsers (Dekoder, Puffer, interner Seek) und garantiert keinen samplegenauen Übergang; je nach Browser entsteht dabei eine kurze Lücke oder ein Aussetzer. Der Loop-Generator nutzt bereits `AudioBufferSourceNode.loop` und blieb deshalb sauber. Der Vorhörplayer verwendet nun denselben Mechanismus. Testgrenzen: Die automatisierten Tests prüfen Quelltextstruktur und die PCM-Kopie logisch, nicht das Hörergebnis. Ein Browser-Smoke-Test (Chromium) prüfte Bedienung, Zeitanzeige, Seek, Loop-Toggle und mobiles Layout; Nahtlosigkeit am Übergang ist nicht messtechnisch verifiziert und muss manuell gehört werden. Läuft der `AudioContext` mit einer Rate ungleich 44,1 kHz, resampelt der Browser bei der Ausgabe (wie beim Loop-Generator).
- Die 102 WAV-Samples bleiben nach Kategorien unter `public/social-audio/drum-supply/` und werden als statische Vite/Vercel-Dateien bereitgestellt. Sie werden weder in R2 noch in der Datenbank gespeichert.
- Die bestehende Engine lädt benötigte Samples bedarfsgerecht und parallel über `Promise.all()`. Promise-/AudioBuffer-Cache, `AudioContext`, `OfflineAudioContext`, Loop-/WAV-Cache, Crossfade und Browser-Encoding bleiben lokal im Browser erhalten.
- Entwürfe enthalten die vollständig validierten Audio-Einstellungen einschließlich Rhythmus, Kit, Melodie-Sound, Sliderwerten und Zufalls-Seed. Audiodaten selbst werden nicht gespeichert.
- `shared/packages.js` definiert `social-audio` als EUR-Produkt für 990 Cent. Der Checkout erstellt einen unveränderlichen JSON-Snapshot der normalisierten Konfiguration; die Webhook-Verarbeitung bestätigt weiterhin ausschließlich serverseitig bezahlte Bestellungen.
- `POST /api/orders/social-audio-download` prüft Entwurfs-Token, Zahlungsstatus, Produktkennung und Snapshot-Integrität. Erst danach erhält der Browser die gesicherte Konfiguration und rendert daraus die Stereo-WAV-Datei. Der allgemeine HTML-Download lehnt Social-Audio-Snapshots ab.
- Die geprüfte Bestell-UUID dient zugleich als Loop-ID: Die Dateinamen lauten `social-audio-[Bestell-UUID].wav` und `social-audio-[Bestell-UUID]-license.pdf` und bleiben bei wiederholten Downloads derselben Bestellung gleich.
- Die Social-Audio-Downloadfrist endet exakt 24 Stunden nach `orders.paid_at`, dem vom Webhook beim ersten Übergang auf bezahlt gesetzten Datenbankzeitpunkt. PostgreSQL prüft die Frist serverseitig; bis zum Ablauf sind beliebig viele Downloads möglich, danach verweigert der Endpunkt sie. Auch bereits bezahlte Bestellungen verwenden ihren ursprünglichen Zahlungszeitpunkt; eine automatische Wiederfreischaltung gibt es nicht. Die Bestellseite zeigt das Ablaufdatum in der lokalen Browserzeitzone, überwacht den Status erneut und leitet nach bestätigtem Ablauf zur Landingpage weiter. Die WAV-Datei muss selbst dauerhaft gesichert werden; erworbene Musiknutzungsrechte gelten zeitlich unbegrenzt.
- Die WAV-Vorschau bleibt vor dem Kauf kostenlos und hat dieselbe Qualität wie der spätere Render. Der WAV-Download ist 44,1 kHz, 16 Bit, Stereo, vier Takte, acht Sekunden und 120 BPM.
- Die additive Migration `0007_social_audio_builder.sql` registriert Social Audio in `builders`. Für Lizenzbestellungen ergänzt `0008_social_audio_licenses.sql` eine 1:1-Tabelle für Zustimmung und PDF-Verarbeitung. Migration 0008 wurde nicht ausgeführt oder mit PostgreSQL getestet.
- Die Lizenzfassung `shared/music-licenses/1.0.md` wird auf `/musiknutzungsrechte` angezeigt. Ihre SHA-256 bezieht sich auf die unveränderten UTF-8-Dateibytes mit LF-Zeilenenden und abschließendem LF. Der Checkout prüft die aktive Zustimmung und Version serverseitig und legt eine neue Social-Audio-Bestellung und ihre Zustimmung in einer gemeinsamen nicht interaktiven Neon-Transaktion an. Version, Hash und Zustimmungszeitpunkt werden nur für neue Bestellungen gespeichert; alte Bestellungen erhalten keine nachträgliche Zustimmung. Stripe und R2 werden nicht innerhalb der Transaktion aufgerufen. Ein bestehender offener Social-Audio-Auftrag wird nur bei unverändertem Status, Session-Verweis und Snapshot verworfen; gebundene Sessions müssen zuvor nachweislich abgelaufen sein.
- `api/_lib/social-audio-license-pdf.js` verwendet `pdf-lib` mit lokaler Noto-Sans-Schrift unter `api/assets/social-audio/` und prüft die archivierte Lizenzfassung. `social-audio-license-customer.js` ruft Namen aus der zur bezahlten Bestellung gehörenden Stripe-Session ab und prüft Bestellreferenz, Betrag, Währung und Zahlungsstatus. Fehlende oder nicht zuverlässig darstellbare Namen verlangen eine manuelle Prüfung.
- Nach bestätigter Social-Audio-Zahlung versucht der Webhook die Ausstellung. Eine erneute Zustellung eines verifizierten und zur bezahlten Bestellung passenden Zahlungsereignisses kann den idempotenten Dienst erneut anstoßen; sie ändert `paid_at` nicht. `social-audio-license-store.js` verwendet eine Datenbank-Lease, mindestens 30 Sekunden Abstand und atomar höchstens zehn Claims einschließlich nach harten Abbrüchen. Nach Ablauf einer zehnten unterbrochenen Lease wird der Zustand bei einem weiteren zulässigen Aufruf auf `needs_review` gesetzt. Der Ausstellungsversuch erhält ein Abbruchsignal nach 20 Sekunden für Datenbank und R2; der Stripe-Abruf verwendet ein eigenes Timeout von zehn Sekunden ohne Netzwerk-Retries. Diese Optionen müssen beim Stripe-SDK 23.1.0 als **drittes** Argument von `checkout.sessions.retrieve(id, params, options)` übergeben werden; als zweites Argument würden sie als API-Abfrageparameter gesendet und von Stripe mit `parameter_unknown` abgelehnt (so in der Sandbox beobachtet). `tests/social-audio-license-diagnostics.test.js` prüft das gegen die echte SDK-Ressource mit ersetztem Netzwerkpfad (kein Stripe-Aufruf). Bei jedem abgefangenen Ausstellungsfehler schreibt `social-audio-license-store.js` zusätzlich eine Diagnosezeile `social audio license diagnostic: step=<Schritt> category=<Kategorie>` (`social-audio-license-diagnostics.js`). Schritte (`r2_read`, `stripe_session_retrieve`, `license_file_read`, `font_read`, `pdf_render`, `db_reserve`, `r2_write`, `r2_verify`, `db_complete`, `unknown`) und Kategorien (`timeout`, `network`, `authentication`, `permission`, `not_found`, `invalid_request`, `database_constraint`, `validation`, `unknown`) sind feste Allowlists; Fehlermeldungen, Stacktraces, IDs, Namen und Pfade werden nie ausgegeben. Der Schritt eines Fehlers aus einem zusammengesetzten Teil kann `unknown` sein, wenn er nicht gekennzeichnet wurde; `pdf_render` überdeckt nicht gesondert gekennzeichnete Fehler der PDF-Erzeugung. Die Kundenmeldungen und Statuscodes sind unverändert. Die Fehlerstatus-Aktualisierung erhält zusätzlich höchstens fünf Sekunden. CPU-Arbeit und externe Laufzeitgrenzen müssen vor einer Freigabe in Vercel geprüft werden. Vor dem bedingten R2-Schreiben werden Prüfsumme und Größe reserviert. Ein nach Abbruch vorhandenes Objekt wird nur übernommen, wenn es mit diesen Daten übereinstimmt; Abweichungen verlangen manuelle Prüfung. Zahlungsbestätigung und WAV bleiben unabhängig vom PDF-Ergebnis.
- Die Bestellseite kann die Ausstellung über `POST /api/orders/social-audio-license-status` innerhalb der Frist erneut anstoßen. Eine Nachholung erfolgt nur bei einem geeigneten Webhook oder autorisierten Aufruf, nicht zeitgesteuert. `POST /api/orders/social-audio-license` prüft Entwurfstoken, Builder, Produkt, Zahlungsstatus, Frist, den abgeleiteten R2-Schlüssel, MIME-Typ, Größe und SHA-256; Bestellung und Frist werden nach dem Lesen erneut geprüft.
- Die PDF-Objekte liegen unter `social-audio/licenses/<Bestell-UUID>/license.pdf` und werden ohne Überschreiben geschrieben. Die SHA-256 des Loop-Snapshots schützt nur die gespeicherten Einstellungen, nicht die im Browser erzeugte WAV-Datei; deren Reproduzierbarkeit hängt auch von Engine und Samples ab.
- Die automatisierte Bereinigung und die vorgesehenen Fristen von 30 Tagen für ungekaufte Entwürfe, zwölf Monaten für gekaufte Einstellungen und zehn Jahren für Lizenznachweise sind nicht implementiert. Die zehnjährige Frist, Rechtsgrundlagen und die Bereitstellung der Vertragsbestätigung auf dauerhaftem Datenträger bedürfen rechtlicher Prüfung. Dieser Entwicklungsstand ist vor Freigabe mit einer isolierten Datenbank und Stripe-Testmodus durchgängig zu prüfen.
- Der allgemeine Endpunkt für Website-Vertragsbestätigungen lehnt Social-Audio-Bestellungen ab, statt ein inhaltlich falsches Website-PDF zu erzeugen.
- Widerrufe und Rückabwicklungen werden nicht automatisch mit Bestellungen verknüpft. Solange eine Social-Audio-Bestellung auf `paid` steht, bleibt ihr Download innerhalb der 24-Stunden-Frist möglich; dies ist fachlich bewusst akzeptiert. Nach manueller Prüfung einer bereits erfolgten Rückabwicklung kann ein berechtigter Betreiber mit `SOCIAL_AUDIO_REVERSAL_ENABLED=true node --env-file=.env.local scripts/reverse-social-audio.js` die Bestellung sperren. Der Befehl verlangt ein interaktives Terminal und die erneute Eingabe der Bestell-UUID. Er setzt nur bezahlte Bestellungen des Pakets und Builders `social-audio` auf `refunded`; weder Zahlungen noch Widerrufserklärungen werden verändert. Zugriffsschutz beruht auf den Datenbankberechtigungen und dem Schutz der Zugangsdaten und des Betreiberrechners, nicht auf der Freigabevariable allein. Vor dem Aufruf Datenbankziel und Bestell-ID unabhängig prüfen; die gemeinsam verwendete Datenbank kann produktive Daten enthalten. Bereits an den Browser ausgelieferte Dateien oder Einstellungen können nicht zurückgerufen werden.
- Ein manueller Ende-zu-Ende-Test vor Einführung der Downloadfrist bestätigte Entwurfsspeicherung und Wiederherstellung, eine Stripe-Testmodus-Zahlung über 9,90 EUR, die Webhook-Verarbeitung über das bestehende Vercel-Preview-Deployment sowie Zahlungsbestätigung und WAV-Download. Der heruntergeladene Loop entsprach klanglich der erstellten Version. Die neue Downloadfrist wurde dabei nicht geprüft.
- Der vorhandene Vercel-Webhook kann ohne lokalen Stripe-CLI-Listener funktionieren, wenn Stripe ihn im Testmodus erreicht, der Vercel-Zugriffsschutz die Zustellung nicht blockiert und Webhook sowie lokale Anwendung dieselbe Datenbank verwenden. Für einen Test der lokalen Webhook-Funktion selbst ist eine Weiterleitung an diese nötig.
- Vor einer Freigabe bleiben die responsive Bedienung, das Sample-Laden und das Audio-Rendering in den unterstützten Browsern und auf Mobilgeräten zu prüfen.

## Backend

Vercel Functions (Node.js, ES-Module) unter `api/`; die Endpunkte sind dünn, Fachlogik liegt in `api/_lib/`.

| Endpunkt | Zweck |
| --- | --- |
| `POST /api/drafts` | Entwurf anlegen, Token ausliefern |
| `GET`/`PUT /api/drafts/:id` | Entwurf laden bzw. speichern (`Authorization`-Header) |
| `POST /api/checkout` | Bestellung anlegen, Stripe-Checkout-URL liefern |
| `POST /api/stripe-webhook` | Stripe-Ereignisse verarbeiten |
| `POST /api/orders/status` | Zahlungsstatus abfragen |
| `POST /api/orders/download` | HTML-Datei herunterladen (nur bezahlt) |
| `POST /api/orders/social-audio-download` | Bezahlte Social-Audio-Konfiguration für den WAV-Render im Browser freigeben |
| `POST /api/orders/confirmation` | Vertragsbestätigung als PDF (nur bezahlt) |
| `POST /api/withdrawals` | Elektronischen Widerruf einreichen |
| `GET /api/health`, `GET /api/health-db` | Statusprüfung |

## Gemeinsame Templates und HTML-Generierung

- `shared/` enthält Code, der im Browser und auf dem Server läuft: Templates (`artist-band-template.js`, `business-template.js`), Pakete (`packages.js`), Social-Audio-Konfigurationsvalidierung, Rechts- und Hinweistexte, Checkout-Prüfansicht.
- Das Frontend nutzt die Templates für die Live-Vorschau, der Server für die kaufbare HTML-Datei. Vorschau und Ergebnis stammen so aus denselben Templates; `tests/shared-boundary.test.js` sichert die Grenze von `shared/` ab.
- Serverseitig hat jeder Builder einen eigenen Validator und Generator (`api/_lib/artist-band.js`, `api/_lib/business.js`, gebündelt in `api/_lib/generators.js`).
- Die gekaufte Datei (`website.html`) entsteht ausschließlich auf dem Server aus validierten Daten; vom Browser gelieferter HTML-Code wird nie verwendet.

### Validierung

- Feste Feldlisten, Längen- und Formatgrenzen; unbekannte Felder werden abgelehnt.
- Artist & Band: Cover als JPEG, geprüft auf Größe, Auflösung und Dekodierbarkeit (`jpeg-js`); bis zu 20 Tracks und 20 Gigs.
- Business: Bilder als JPEG- oder WebP-Data-URL (max. 1,5 MB je Bild, max. 4 MB je Anfrage); bis zu 8 Leistungen, 4 Kennzahlen und 3 Galeriebilder.
- Preise, Währung und Paket stammen nur aus `shared/packages.js`. Vor dem Checkout werden zusätzlich die Angaben zu Impressum und Datenschutz geprüft.
- Social Audio erlaubt ausschließlich bekannte Rhythmus-, Kit- und Melodie-IDs sowie begrenzte numerische Einstellungen. Der Zufalls-Seed ist Bestandteil der Konfiguration, damit gespeicherte und gekaufte Loops reproduzierbar bleiben.

## Datenhaltung: Neon PostgreSQL und Cloudflare R2

- **Neon PostgreSQL** (`@neondatabase/serverless`) speichert Entwürfe (inkl. Token-Hash und Sperrstatus), Bestellungen, Stripe-Ereignisse (`stripe_events`), Auftragsdaten für „Rundum sorglos“ (`order_fulfillment`) und Widerrufe (`withdrawals`).
- **Cloudflare R2** (privater, S3-kompatibler Bucket, `@aws-sdk/client-s3`) speichert den Arbeitsstand als JSON (`drafts/<id>/…`) und den Bestell-Snapshot (`orders/<id>/snapshot`). Es gibt keine öffentlichen Speicher-URLs; Schlüssel werden serverseitig aus UUIDs gebildet und gegen ein festes Muster geprüft (`api/_lib/storage.js`).
- **Migrationen:** `pnpm db:migrate` (`scripts/migrate.js`) liest `.env.local`, bricht ab, wenn die Datenbank nicht `leanwebsite` heißt, führt jede noch nicht angewendete Migration aus `db/migrations/` in einer Transaktion aus und vermerkt sie in `leanwebsite_schema_migrations`.

## Entwurfsverwaltung und Token-Sicherheit

- Es gibt kein Benutzerkonto. Beim Anlegen eines Entwurfs wird ein zufälliges 256-Bit-Token erzeugt und einmalig ausgeliefert.
- In der Datenbank liegt nur der SHA-256-Hash des Tokens (eindeutiger Index); die Prüfung erfolgt zeitkonstant.
- Unbekannter Entwurf und falsches Token liefern dieselbe 404-Antwort.
- Das Token wird im `Authorization`-Header (Entwurfs-API) bzw. im POST-Body (Bestell-API) übertragen, nie in der URL.
- Jede Speicherung erzeugt ein neues, unveränderliches Objekt in R2; ein statusgeschütztes Datenbank-Update setzt den Verweis.
- Bezahlte (gesperrte) Entwürfe lassen sich nicht mehr ändern; Datenbank-Trigger (`drafts_enforce_lock`, `drafts_prevent_locked_delete`) erzwingen das auch auf Datenbankebene.

## Stripe Checkout, Snapshots und Idempotenz

1. `POST /api/checkout` validiert den Entwurf. Website-Builder erzeugen HTML serverseitig; Social Audio speichert die normalisierte Loop-Konfiguration als Bestell-Snapshot.
2. Pro Entwurf ist höchstens eine offene Bestellung erlaubt (partieller Unique-Index `orders_one_pending_per_draft_idx`).
3. Vor der Session-Erzeugung kopiert der Server den Inhalt in einen eigenen Snapshot (`orders/<id>/snapshot`, bedingter Schreibzugriff ohne Überschreiben) und speichert Schlüssel, SHA-256, Größe und Content-Type in der Bestellung.
4. Die Bestell-ID dient als Idempotency-Key der Stripe-Session (`leanwebsite-checkout-<id>`); Wiederholungen, etwa nach einem Absturz, liefern dieselbe Session.
5. Hat sich der Entwurf geändert, wird eine veraltete offene Session beendet und eine neue Bestellung angelegt.
6. Datenbank-Constraints und der Trigger `orders_protect_immutable_fields` schützen den Snapshot vor Änderungen.
7. Die Weiterleitungs-URLs basieren auf der konfigurierten `SITE_URL`, nie auf Request-Headern.

Bei „Rundum sorglos“ erfasst der Checkout zusätzlich Rechnungs-, Domain- und Domaininhaber-Angaben samt Einwilligung zur Hostinger-Einrichtung (Tabelle `order_fulfillment`). Die Anwendung speichert diese Auftragsdaten; die Einrichtung selbst ist nicht automatisiert. Die verbindliche Quelle für Pakete und Preise ist `shared/packages.js`. Es wird keine Umsatzsteuer berechnet (Hinweis auf § 19 UStG im Checkout).

## Webhook-Verarbeitung

- `POST /api/stripe-webhook` prüft die Signatur über den unveränderten Raw-Body.
- Verarbeitet werden nur `checkout.session.completed` und `checkout.session.async_payment_succeeded`.
- Eine Bestellung wird nur auf `paid` gesetzt, wenn die Zahlung bestätigt ist, Betrag, Währung und Bestell-Referenz passen und ein Snapshot existiert.
- Bestellung, Sperre des Entwurfs und Ereignisprotokoll (`stripe_events`) werden in einem einzigen SQL-Statement geschrieben; wiederholte Events sind idempotent.
- Abweichungen werden mit einem Prüfgrund (`review_reason`) festgehalten. Bei Infrastrukturfehlern antwortet die Funktion mit 5xx, damit Stripe erneut zustellt.

## Geschützte Downloads

- `POST /api/orders/download` liefert die Datei nur für eine bezahlte Bestellung und nach erfolgreicher Prüfung der Entwurfs-Zugangsdaten.
- Der Speicherschlüssel wird aus der Bestell-ID abgeleitet, nie vom Client übernommen; vor der Auslieferung werden Größe und SHA-256 gegen die Bestelldaten verifiziert.
- Die Antwort enthält `Content-Disposition: attachment` (Dateiname `website.html`), `nosniff` und eine restriktive `Content-Security-Policy` (`sandbox; default-src 'none'; …`).

## Vertragsbestätigung und Widerruf

- **Vertragsbestätigung:** `POST /api/orders/confirmation` erzeugt das PDF (`pdf-lib`) erst nach Prüfung der Zugangsdaten und erneuter Prüfung der Stripe-Session; die Antwort wird ebenfalls mit `attachment` und restriktiver CSP ausgeliefert.
- **Elektronischer Widerruf:** Die Seite `/widerruf` sendet an `POST /api/withdrawals`. Erklärungen werden in der Tabelle `withdrawals` gespeichert. Schutz: feste Feldliste, Same-Origin-Prüfung (Origin-Header gegen Host), Honeypot-Feld (`website`) und Body-Limit von 8 KB.

## Sicherheitsmechanismen

- Der Server vertraut keinen Browserdaten (Validierung, serverseitige HTML-Erzeugung, Preise nur aus `shared/packages.js`).
- Token nur als Hash gespeichert, zeitkonstanter Vergleich, einheitliche 404-Antworten.
- Private Speicherung ohne öffentliche URLs, Integritätsprüfung (SHA-256) vor Auslieferung.
- Webhook-Signaturprüfung, Betrags-/Währungs-/Referenzprüfung, idempotente Verarbeitung.
- Request-Bodys werden manuell gelesen und in der Größe begrenzt; Entwurfs-, Checkout- und Bestell-Endpunkte antworten mit `Cache-Control: no-store`.
- **Diagnose-Logging:** `api/_lib/diagnostics.js` (`logError`, `describeError`) schreibt Fehler nur ins Server-Log, nie an den Browser. Meldungen werden bereinigt (URLs, Auth-Header, Schlüssel, E-Mail-Adressen und lange Zeichenfolgen maskiert) und gekürzt; Ursachenketten werden ausgegeben, ein kurzer Stacktrace nur außerhalb von Production. Das Modul wird von den API-Endpunkten verwendet und durch `tests/diagnostics.test.js` abgedeckt.
- Health-Endpunkte liefern nur einen Statuswert ohne Zugangsdaten.
- Die Anwendung implementiert selbst kein Rate Limiting.

## Umgebungsvariablen und Deployment

Alle Variablen stehen in `.env.example`; echte Werte gehören nie ins Repository (`.env*` ist per `.gitignore` ausgeschlossen).

| Variable | Zweck |
| --- | --- |
| `DATABASE_URL` | Neon-PostgreSQL-Verbindung |
| `STRIPE_SECRET_KEY` | Stripe-API (serverseitig) |
| `STRIPE_WEBHOOK_SECRET` | Signaturprüfung des Webhooks |
| `SITE_URL` | Öffentliche Basis-URL für Stripe-Weiterleitungen (https; lokal ist `http://localhost` erlaubt), produktiv `https://leanwebsite-studio.matthiasbrehm.de` |
| `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET_NAME` | Privater Cloudflare-R2-Bucket |

**Deployment auf Vercel**

1. Repository mit einem Vercel-Projekt verbinden; Vite-Frontend und Funktionen unter `api/` werden erkannt, `vercel.json` enthält die Rewrites.
2. Alle Variablen für die Umgebung **Production** setzen; nach Änderungen ist ein neues Deployment nötig.
3. Migrationen gegen die Produktionsdatenbank ausführen (`pnpm db:migrate`).
4. In Stripe einen Webhook auf `https://leanwebsite-studio.matthiasbrehm.de/api/stripe-webhook` für `checkout.session.completed` und `checkout.session.async_payment_succeeded` einrichten und das Signing-Secret als `STRIPE_WEBHOOK_SECRET` hinterlegen.
5. Für `/api/checkout` wird ein Rate Limit über die Vercel Firewall empfohlen.

## Bekannte Einschränkungen

- Download und Vertragsbestätigung sind über die Entwurfsreferenz im Browser erreichbar (kein E-Mail-Link); die Zahl der Downloads ist nicht begrenzt. Für Social Audio gilt jedoch eine Downloadfrist von 24 Stunden nach Zahlungsbestätigung.
- Die Einrichtung von Hosting und Domain im Paket „Rundum sorglos“ ist nicht automatisiert.
- Verwaiste Entwurfsversionen und Snapshots abgebrochener Bestellungen werden nicht automatisch aufgeräumt.
