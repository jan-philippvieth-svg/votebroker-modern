# Umsetzungsplan: v4 aus dem Shadow, CoPilot Live, v5 zuletzt

*Stand: 2026-07-18 · Status: Phase A komplett, Phase B live (Executor
broadcastet autonom für Opt-in-User). Abweichungen vom Plan: kein
Confirm-Mode (User-Entscheidung — direkt autonom), kein festes
Max-Votes/Tag-Limit (ersetzt durch VP-Hysterese 80 % Floor / 83 % Resume,
siehe DevLog 2026-07-18). Offen: B3 Weight-Optimizer, B5 CoPilot-Tab.*

## Ausgangslage (verifiziert)

- **v4** läuft seit 2026-06-19 im Shadow. Matched-Cohort-Vergleich (n=3.457,
  DevLog 2026-07-14): Precision 88,1 % (+8,8 pp vs. v3), Recall 92,1 %
  (+2,8 pp), F1 90,0 %, Trennschärfe 9,6× — v4 dominiert v3 über alle
  Schwellen 0,5–5 SBD. Die Datengrundlage für einen Modellwechsel ist da.
- **CoPilot-Shadow-Job** (`copilotShadowJob.ts`) läuft alle 30 Minuten,
  bewertet Kandidaten mit v3/v4/v5, schreibt `vb_copilot_shadow_runs` —
  broadcastet nie. Die Entscheidungslogik existiert also schon; es fehlt
  die letzte Meile (Guardrails + echter Broadcast).
- **Broadcast-Infrastruktur existiert**: `/api/votes/execute` kann
  server-seitig über Posting Authority (`postingWif`) voten — die
  technische Basis für autonome Votes ohne Live-Session des Nutzers.
- **v5** (Expected-Curation-Value-Modell): Phasen 0–3 sind gebaut.
  Phase 3 (Weekly Model Comparison Report) ist committet (`a29695d`),
  aber **noch nicht deployed**. v5 votet nie und refittet sich täglich
  selbst nach dem Shadow-Resolver.

## Phase A — v4 wird Entscheidungsmodell

*Aufwand: klein (1 Session). Kein Live-Vote — nur die Shadow-Entscheidung
wechselt das Modell.*

1. **A0 · Phase-3-Rest ausrollen**: Build, `docker cp`, API-Restart,
   `GET /api/admin/model-reports` end-to-end verifizieren, DevLog.
2. **A1 · ADR-008 „v4 als CoPilot-Entscheidungsbasis"**: Begründung aus
   dem Matched-Cohort-Vergleich; v3 läuft als Referenzmodell weiter,
   damit die Modell-Arena vergleichbar bleibt.
3. **A2 · Modellwechsel per Flag**: `COPILOT_DECISION_MODEL` (Default
   `v4`), gelesen vom `copilotShadowJob` — `decision` kommt aus dem
   v4-Verdict statt dem v3-Gate. Rollback = Flag zurückstellen.
4. **A3 · Research Lab**: Banner „v4 ist Entscheidungsmodell seit …";
   Ground-Truth-Semantik (Grün/Orange) unverändert.

## Phase B — CoPilot Live: echte VP, echte Votes

*Aufwand: 3–4 Sessions. Prinzip: gleiche Pipeline wie der Shadow-Job,
plus Guardrails und Broadcast — keine zweite Entscheidungslogik.*

1. **B1 · Guardrails** (vor jedem Broadcast hart geprüft):
   - VP-Floor (konfigurierbar, z. B. nie unter 80 %), Max-Votes/Tag,
     Max-Weight pro Vote, Tagesbudget über `dynamicBudgetPct`
   - Kill-Switch: DB-Flag + Admin-UI, wirkt beim nächsten Lauf sofort
   - Dedup gegen bereits gevotete Permlinks, Blacklist-/Selbstvote-Schutz
   - Consent: `auto_vote`-Scope explizit auf „autonome Broadcasts"
     schärfen (CONSENT_MODEL.md erweitern) — bestehender Consent reicht
     nicht stillschweigend für echte Votes.
2. **B2 · Executor-Job**: liest `would_vote`-Entscheidungen, broadcastet
   über die bestehende Server-Broadcast-Logik (Posting Authority),
   schreibt `vb_copilot_executions` + Audit-Events
   (`vote_broadcast_*` mit `source=copilot`). Über
   `recordVoteAtBroadcast` landen die Votes automatisch in der
   Outcomes-Pipeline — die realized Precision des Live-Betriebs wird
   damit ohne Zusatzaufwand messbar.
3. **B3 · Vote-Weight-Optimizer** (Roadmap Stufe 3): monotones
   Score→Weight-Mapping aus dem v4-Score statt flacher Gewichte;
   datengetriebene Kalibrierung später aus realized Outcomes.
4. **B4 · Staged Rollout** (nur Account `jan-philippvieth`):
   - **Stufe 1 — Confirm-Mode (3–7 Tage)**: CoPilot legt Vorschläge vor,
     Ausführung per 1-Klick. Validiert den Executor-Pfad ohne
     Autonomie-Risiko.
   - **Stufe 2 — Autonom mit engen Caps**: z. B. max. 5 Votes/Tag,
     max. 25 % Weight.
   - **Stufe 3 — Caps öffnen** nach 1–2 Wochen sauberem Audit-Log.
5. **B5 · CoPilot-Tab (UI)**: heutige Votes mit Begründungen, VP-Verlauf,
   Caps-Einstellungen, Kill-Switch. Kommunikation gemäß Philosophie:
   der Nutzer setzt den Rahmen (Ziel-VP, Caps, Ausschlüsse), der CoPilot
   handelt darin — kein „Reward-Maximierer"-Framing.

## Phase C — v5 zuletzt: erst beweisen, dann aktivieren

*v5 bleibt reiner Shadow, während v4 live arbeitet. Keine neuen
v5-Feature-Phasen, bis die Beweislage steht.*

1. **Passiv weiterlaufen lassen**: tägliches Refit (`v5Training`),
   wöchentlicher Vergleichsreport (Phase 3) baut die Zeitreihe auf.
2. **Promotionskriterien vorab festschreiben** (ADR, nicht ad hoc):
   z. B. Rangkorrelation ≥ v4 **und** budget-matched Top-K-Yield ≥ v4
   in 4 aufeinanderfolgenden Weekly Reports im 28-Tage-Fenster, MAE
   stabil. Erst wenn erfüllt → Entscheidung.
3. **Aktivierung ist dann trivial**: v5 wird ein weiterer Wert desselben
   Flags aus A2 (`COPILOT_DECISION_MODEL=v5`) — die gesamte
   Live-Infrastruktur aus Phase B wird unverändert weiterverwendet.

## Risiken & Gegenmaßnahmen

- **Broadcasts sind irreversibel** → Confirm-Mode zuerst, enge Caps,
  Kill-Switch, vollständiges Audit-Log.
- **Shadow ≠ Live**: v4 wurde auf Shadow-Kandidaten evaluiert; eigene
  Votes verändern Payouts (Feedback-Schleife) → realized Precision nach
  Go-Live im Research Lab beobachten, bevor Caps geöffnet werden.
- **VP-Konflikt CoPilot vs. Vote-Plan**: zwei bewusst getrennte Systeme
  (ADR-006) → Budget-Trennung definieren (CoPilot erhält einen festen
  VP-Anteil), keine Vermischung der Scoring-Logiken.
