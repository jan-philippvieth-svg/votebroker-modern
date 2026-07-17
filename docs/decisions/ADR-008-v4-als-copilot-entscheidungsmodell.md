# ADR-008: v4 als CoPilot-Entscheidungsmodell (Shadow-Gate-Wechsel v3 → v4)

**Datum:** 2026-07-17
**Status:** Aktiv — umgesetzt
**Betrifft:** `config.ts` (`copilotConfig`), `copilotShadowJob.ts`, `admin/routes.ts` (Shadow-Outcomes-Queries)

---

## Kontext

v4 lief seit 2026-06-19 als reines Shadow-Modell neben v3. Der Matched-Cohort-Vergleich
(DevLog 2026-07-14, n = 3.457 resolved Rows, beide Modelle auf identischen Kandidaten):

| | v3 | v4 |
|---|---|---|
| Precision | 79,3 % | **88,1 %** (+8,8 pp) |
| Recall | 89,3 % | **92,1 %** (+2,8 pp) |
| F1 | 84,0 % | **90,0 %** |
| Trennschärfe (Meridian Vote ÷ Skip) | 0,1× | **9,6×** |

v4 dominiert über alle Schwellen 0,5–5 SBD. Wo nur v4 votet (n = 281), sind 100 % der
Posts gut (Median 82,9 SBD). v3s hoher Recall ist fast trivial (Vote-Rate 96,9 %).
Die Datenlage ist entscheidungsreif — der am 2026-07-14 bewusst offen gelassene
Modellwechsel-Entscheid wird hiermit getroffen.

## Entscheidung

1. **v4 gated die operative CoPilot-Entscheidung** (`decision`-Spalte in
   `vb_copilot_shadow_runs`). Konfiguriert über `COPILOT_DECISION_MODEL`
   (Default `v4`); `=v3` ist der sofortige Rollback ohne Code-Änderung.
2. **Kandidaten-Auswahl bleibt v3s Ranking** (bester Post eines Autors). Die
   Matched-Cohort-Evidenz validiert v4s Verdicts auf genau diesen geloggten
   Kandidaten — nicht v4s eigene Picks. Pick-Divergenz bleibt Analyse-Feld
   (`independentBest` in `v4_components`), bis dafür eigene Evidenz vorliegt.
3. **Budget- und Pipeline-Gates bleiben modellunabhängig** (skip_budget,
   skip_no_posts, skip_already_voted) — sie gehören zur Ausführung, nicht zum Modell.

## Konsequenzen für die Datensemantik

- **`vb_model_predictions` (v3):** zeichnet ab jetzt v3s *eigenes* Gate-Verdict auf
  (`would_vote`/`skip_score`), nicht mehr die operative Entscheidung. Sonst würde
  v4s Entscheidung als v3-Prognose gewertet und die Modell-Arena verfälscht.
  Nebenwirkung: `skip_budget` erscheint in v3-Prediction-Rows nicht mehr —
  Modell-Rows tragen reine Verdicts, symmetrisch zu v4/v5 (dort war das schon immer so).
- **Arena-Queries lesen v3 aus `vb_model_predictions`:** Matched Cohort und
  v3-Confusion-Matrix joinen auf `mp.model='v3'` mit
  `COALESCE(mp.decision_type, r.decision)` — für Rows vor dem Phase-2-Dual-Write
  sind beide identisch, der Fallback ist verlustfrei.
- **`signals_json`** trägt neu `decision_model`, damit jede Row ihr Gate-Modell
  dokumentiert (wichtig für spätere Zeitreihen-Analysen über den Wechselzeitpunkt).
- Meridian-KPIs, Timing-Analyse, Author-Trust und Research-Timeline messen
  weiterhin die *operative* Entscheidung — das ist nach dem Wechsel semantisch
  korrekt (sie beschreiben, was der CoPilot tut, nicht was ein Modell meint).

## Rollback

`COPILOT_DECISION_MODEL=v3` im API-Container setzen und neu starten. Die
Prediction-Semantik (v3 = eigenes Verdict) bleibt auch dann korrekt.
