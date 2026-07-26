# ADR-009: Author-Yield-Layer — realisierte Curation-Effizienz moduliert den Weight-Optimizer

**Datum:** 2026-07-26
**Status:** Aktiv — umgesetzt
**Betrifft:** `curation/authorYield.ts` (neu), `config.ts` (`copilotConfig.yield`), `copilotExecutor.ts` (`computeOptimizedWeightBps`), `copilotShadowJob.ts`

---

## Kontext

Nach 7–8 Tagen CoPilot-Live-Betrieb (Phase A+B, seit 2026-07-18) zeigt die Allokationsanalyse
(DevLog 2026-07-26): **61 % des VP-Budgets** der Woche flossen an Autoren mit historisch
schwachem Curation-Yield (< 0,10 SP pro Voll-Vote-Äquivalent), nur 18 % an starke (≥ 0,15).
Die Yield-Spanne zwischen den Autoren des Strategie-Pools ist ~5× (0,06–0,30 SP pro
Voll-Vote, n ≥ 5, `vb_global_vote_outcomes`). Der Autoren-Effekt dominiert dabei den
Timing-Effekt (starke Autoren bleiben auch bei späten Votes stark) — die Umverteilung ist
also kein Delay-Artefakt. VP-Nutzung selbst ist bereits optimal (voller Regen verbraucht,
VP-Gleichgewicht 82–88 %): der einzige große Hebel ist die **Allokation**.

Der Score-Gate greift fast nie (259 skip_score vs. 976 would_vote) — der CoPilot ist
angebotslimitiert, nicht selektionslimitiert. Ein härteres Gate würde VP verfallen lassen;
die Lösung ist Gewichtsverlagerung, nicht Vote-Verweigerung.

## Entscheidung

Ein **Yield-Layer** schätzt pro Autor die realisierte Curation-Effizienz und moduliert
damit ausschließlich den v4-Qualitäts-Headroom des Weight-Optimizers:

```
bisher:  w = g(vp) × (b + (maxW − b) × q)
neu:     w = g(vp) × (b + (maxW − b) × clamp01(q × m))
```

- `b` = Strategie-Basis (Band-Maximum der Regel) — **wird nie reduziert**: `w ≥ g×b`
  gilt für jeden Autor. Der User-Rahmen (Min/Max-Bänder) bleibt unangetastet.
- `m` = Yield-Multiplikator, `clamp(ŷ_Autor / ȳ_global, multiplierFloor, multiplierCeil)`.
- Gepinnte Regeln (`immer_voten`, `inflow_snipe`) sind vollständig ausgenommen.
- Ohne Daten (`n_eff < minEffectiveN`, Modell zu dünn, degenerierter Wert) ist `m = 1` —
  bitidentisch zum Verhalten vor dem Layer.

### Statistik: Empirical-Bayes Normal-Shrinkage über decay-gewichtete Daten

```
Beobachtung   y_i = realized_sp / (weight_share × vp_share)     [SP pro Voll-Vote]
Decay         d_i = 0.5^(AlterTage_i / halfLifeDays)
n_eff         = Σ d_i
Posterior     ŷ = (n_eff·ȳ_autor + k·ȳ_global) / (n_eff + k)
Posterior-Var σ̂² = σ²_global / (n_eff + k)
Confidence    c = n_eff / (n_eff + k)
```

**Warum nicht Wilson:** Wilson-Intervalle gelten für binomiale Anteile; der Yield ist
kontinuierlich. Das Normal-Normal-Modell ist das kontinuierliche Analogon und vereint
Confidence (Shrinkage-Gewicht), Stichprobengröße (n_eff) und Aktualität (Decay) in
*einem* Schätzer: wenige oder alte Votes schrumpfen automatisch Richtung globales Mittel —
Autoren mit wenigen außergewöhnlich guten Votes werden nicht überbewertet.

**Robustheit:** Winsorisierung einzelner Vote-Yields bei `winsorMultiple ×` decayed
**Median** (nicht Mittelwert — der Anker darf nicht von genau den Ausreißern kontaminiert
sein, die der Cap zähmen soll).

**Exploration-Floor:** `multiplierFloor` (Default 0,4) — auch nachweislich schwache
Autoren behalten diesen Anteil ihres Qualitäts-Boosts plus ihr volles Basisgewicht und
bleiben damit messbar (Bandit-Explorationsreserve).

**Erweiterbarkeit:** `postMean`/`postVar` pro Autor sind genau dafür exponiert, dass ein
späterer Contextual Bandit / Thompson Sampler `ŷ ~ N(postMean, postVar)` ziehen kann,
ohne den Multiplikator-Vertrag Richtung Executor zu ändern.

### Parameter — zentral, env-tunable, keine Autor-Hardcodierung

Alle in `copilotConfig.yield`: `halfLifeDays=60`, `priorStrengthK=8`, `minEffectiveN=3`,
`minGlobalObservations=30`, `multiplierFloor=0.4`, `multiplierCeil=1.3`, `winsorMultiple=5`
(`COPILOT_YIELD_*`-Env-Variablen).

## Validierung gegen Prod-Daten (2026-07-26)

1.625 realized Votes, 111 Autoren, globalMean 0,1185 SP/Voll-Vote: ruthjoe raw 0,29 →
post 0,22 (m = 1,3 Ceiling), happycapital post 0,076 → m = 0,64 (deutlich über Floor).
Shrinkage und Bounds wirken wie spezifiziert; 16 Unit-Tests auf den puren Funktionen,
5 neue Optimizer-Tests (Neutralität, Dämpfung, Beschleunigung, Cap, Degeneration).

## Konsequenzen

- Messbasis: KPI-Baseline (`/api/admin/copilot-kpi`) vor Aktivierung festgehalten —
  `spPerFullVoteEquiv` 0,1283 SP (30-Tage-Fenster, resolved only). Erwartung: +30–60 %
  über die kommenden Payout-Zyklen; Bewertung frühestens nach einem vollen Zyklus.
- `signals_json` jeder Kandidaten-Zeile trägt `authorYield` (multiplier, postMean,
  rawMean, nEff, confidence) — vollständige Nachvollziehbarkeit pro Entscheidung.
- Die Bänder selbst bleiben Nutzer-Hoheit: Umstufungen (z. B. ruthjoe „niedrig" trotz
  Top-Yield) erfolgen über den geplanten Yield-Report (Phase 2), nicht durch den Optimizer.
