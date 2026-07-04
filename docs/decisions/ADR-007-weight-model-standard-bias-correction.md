# ADR-007: Weight-Modell als Standard-Curation-Estimator + empirische Bias-Korrektur

**Datum:** 2026-07-04
**Status:** Aktiv — umgesetzt
**Betrifft:** `steemPendingCuration.ts`, `globalVoteOutcomes.ts` (Doku), `user_settings.curation_model`

---

## Kontext

Seit ADR-005/006 lief die Frage offen, ob Curation-Estimates auf **weight** (Anteil an
`sum(active_votes.weight)`) oder **rshares** (Anteil an `sum(active_votes.rshares)`)
basieren sollen. Festgelegte Entscheidungsregel: kein Wechsel vor 200–500 realized
votes. `vb_global_vote_outcomes` enthält inzwischen **1.060 Votes mit beiden
Estimates UND realisierter Curation-SP** — die Datenlage ist entscheidungsreif.

## Messung (Prod-DB, 2026-07-04, n = 1.060)

| Modell | MAE | RMSE | median APE | median(est/real) |
|---|---|---|---|---|
| **weight** | **0.0068** | **0.0230** | **18,8 %** | **1.123** |
| rshares | 0.0138 | 0.0272 | 67,5 % | 1.579 |

Bias nach Vote-Delay-Band (median est/real):

| Delay | weight | rshares |
|---|---|---|
| 0–15 min | 1.079 | 1.106 |
| 15–60 min | 1.106 | 1.545 |
| 1–6 h | 1.091 | 1.415 |
| > 6 h | 1.195 | 1.814 |

**Interpretation:** Das weight-Modell ist in jeder Metrik deutlich besser. Sein
+12%-Bias ist **konstant über alle Delay-Bänder** → ein einzelner multiplikativer
Faktor korrigiert ihn sauber. Der rshares-Bias **wächst mit dem Delay** (die nach
uns eintreffenden Votes werden falsch gewichtet) — kein konstanter Faktor passt,
das Modell ist strukturell unterlegen. Das deckt sich mit der Chain-Mechanik:
die Curation-Verteilung nutzt `weight`, nicht `rshares`.

## Entscheidung

1. **Weight bleibt/ist offiziell Standard** (`DEFAULT_CURATION_MODEL = "weight"`,
   bereits seit Commit 516e0f5). Die rshares-Option bleibt als Vergleichsansicht
   erhalten (SteemWorld-Kompatibilität), wird aber nicht mehr als offene Frage geführt.
2. **Bias-Korrektur ×0.89** (`WEIGHT_BIAS_CORRECTION`, 1/1.123) im
   **user-facing Forecast-Pfad** (`steemPendingCuration.ts`): angezeigte Pending-SP/USD
   treffen damit im Median die realisierten Outcomes.
3. **Gespeicherte Validierungs-Estimates bleiben roh.**
   `vb_global_vote_outcomes.estimated_sp_*` wird NICHT korrigiert, damit
   Fehlermetriken (MAE/RMSE/MAPE) und künftige Bias-Messungen eine saubere,
   unveränderte Baseline behalten. Korrektur ist reine Display-Kalibrierung.
4. **rshares bleibt unkorrigiert** — Vergleichszweck, delay-abhängiger Bias.

## Konsequenzen

- Dashboard-Forecasts (orange/pending) werden ~11 % konservativer und treffen den
  Median der realisierten Werte — konsistent mit der Farbsemantik (pending = Prognose,
  nicht Versprechen).
- Der Faktor ist eine **Punkt-Kalibrierung** auf den Datenstand 2026-07-04
  (1 Voter dominiert die Stichprobe). Re-Kalibrierung fällig, wenn
  `getModelComparisonMetrics` einen driftenden median(est/real) zeigt —
  Kandidat für den geplanten wöchentlichen Modell-Report (Phase 3 des v5-Plans).
- Offene Frage geschlossen: Memory/Docs, die „weight vs. rshares ungeklärt" führen,
  sind hiermit überholt.
