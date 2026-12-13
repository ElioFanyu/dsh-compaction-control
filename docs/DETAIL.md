# Compaction control

DeepSeek Harness ships an automatic context-compression engine
(`@deepseek-ai/dsh-compaction-basic`). It works well, but it is deliberately
fixed: one trigger ratio, one retained tail, and always a model call to write
the summary. Four separate community plugins each loosen one of those
constraints. This bundle puts all four behind one set of switches, so a single
install covers them.

Open **Settings** and pick **Compaction** in the left navigation. Sliders and
switches save as you move them; no restart is involved.

> Why Settings and not Plugins: the Plugins page gives each bundle a single
> enable switch, and a row-level configuration page appears only when the
> bundle registers one into `plugins.row.config`. The Settings page's
> `settings.section` slot is open to any plugin, so the panel lives there.

## What each control does

**Trigger threshold (17%–90%).** The share of the routed model's context window
at which automatic compression starts. The shipped default is 80%. Lower it to
compress earlier and keep more headroom; raise it to keep a whole turn in
context for longer.

**Tail kept (1%–89%).** This is **how much survives**, not how much is removed.
When compaction runs, the engine walks backwards from the end of the
conversation accumulating tokens and stops once it has kept this share; only the
older part is summarized. Larger therefore means *less* compression — it is
always a retained fraction.

The exact arithmetic (`messageBudget = window − output reservation`):

```
trigger    = min(window × thresholdRatio, messageBudget + 1e6)
retained   = messageBudget × retainRatio
summarized = trigger − retained
```

`retainRatio` scales `messageBudget` (window minus the output reservation), not
the whole window and not the trigger point. A measured example — 1M window, 40%
threshold, 10% retained:

```
window 1M            → triggers at 400K
kept verbatim 100K   ← 10% × 1M
summarized 300K      ← 400K − 100K
```

The panel shows these numbers directly, so you never have to compute them.

**Automatic compression.** Off means no pressure-driven compression at all.
Manual compression still works, so this is a way to keep a long session intact
while you decide.

**Model scheduling.** Registers a `compact_now` tool. The model can call it when
it judges that the earlier conversation is no longer needed — when it changes
topic, or when the window is nearly full. It never summarises on speculation:
each call is an explicit decision by the model.

**Idle handoff.** A `compact_now` request made mid-turn is parked and replayed
once the agent is idle, so compression never interrupts work in progress. When
this is off, a request still waits for the between-turn boundary; the difference
is that a request made while busy starts immediately at that boundary instead of
being held until the next idle period.

**Deterministic compression.** Replaces the summarisation model call with code.
The shadowed span is rendered into one bounded line per message, keeping paths,
commands, identifiers and error strings verbatim instead of re-narrating them.
The same span always produces byte-identical output, and no tokens are spent.

## Why it can change the engine at all

The engine is mounted inside an agent preset's `isolate` group, not as a
profile row, so a profile patch cannot reach its `thresholdRatio` without
restating the entire preset. Two properties make a live override safe instead:
the engine re-reads `this.config` on every decision, and `resolveConfig`
returns a frozen snapshot, so replacing the reference on the live instance
takes effect on the next check.

Two things the plugin sets beyond the percentages:

- `headroomTokens` is pushed far below zero. The shipped pressure formula caps
  the threshold at `messageBudget - headroomTokens` (the message budget is the
  window minus the routed output reservation),
  and a route declaring a large `maxTokens` (128 000 is common) would otherwise
  pin that cap well under the slider, leaving the upper half inert. A negative
  headroom cancels the reservation so the percentage is the only deciding term.
  The summariser's own output cap is restated separately, so it is unaffected.
  DSH 0.3 refuses a *declared* negative headroom (`min(0)` in the schema plus an
  `assertNonNegativeInteger` in `resolveConfig`). That does not apply here: the
  value is written into the engine's already-resolved snapshot, where it is only
  ever used as arithmetic, never validated again.
- `retainTokens` is cleared, because it would otherwise win over the retained
  percentage in the resolver.

## Saving

There is a real **Save** button. Dragging a slider or flipping a switch only
edits the form — nothing is sent. Pressing Save writes every pending change in
one request, and it takes effect immediately. Revert discards the edit set, and
while changes are pending the button highlights and the page says so.

Writes go through the DSH `configEditor` into the profile's
`cordis.patch.yml`, so they **survive a restart**.

One detail worth knowing: when a written value equals the bundle default, the
`configEditor` prunes the row as redundant. That is why this plugin's row is
absent from the profile at defaults and appears once any value moves. Nothing
is lost — "not overridden" and "overridden to the same value" are correctly
treated as one.

## Does it survive a restart

**Yes** — and it stays in force until the plugin itself is upgraded.

The write path: Save → the plugin calls the DSH `configEditor.edit()` → that
takes a file lock, re-reads the profile's `cordis.patch.yml`, replaces this
plugin's row with the new values, and writes the file atomically.

At startup the layers compose in this order (`composeEntries`: bundle patches
first, then the profile patch):

```
layer 1  the bundle's own cordis.patch.yml   → thresholdPercent: 80
layer 2  the profile's cordis.patch.yml      → thresholdPercent: 65
         ↓ applyPatches: target.config = value (whole-row replacement)
effective                                     → thresholdPercent: 65
```

The profile layer always wins, so 65 stays 65 across restarts.

### When it can change back

Only when **the plugin is upgraded or reinstalled**. Defaults live in the
bundle's own patch, so if a new version changes the factory default and you
have no override row in the profile, your value follows the new default.

Note the pruning rule described above: when your value equals the factory
default, the `configEditor` deletes the profile row. So:

- set 65 → override row exists → permanent, upgrade-proof
- set 80 (the default) → no row → if a future default moves, so does yours

Pinning that case would need an explicit "pin current value" control writing a
full config through the official API; it is not implemented, because working
around the `configEditor`'s pruning would fight DSH's own write logic.

### Relation to a DSH upgrade

- **Upgrading DSH itself** does not touch your settings: they live in the
  profile, not the installation. It keeps loading as long as the plugin's
  `engines.dsh` range still matches. Versions up to 0.2.2-rc.5 and 0.3.0-rc.1
  are tested; the 0.3 step moved the idle claim inside `compactNow` and added
  `auto` to the resolved policy, both absorbed in 1.3.0.
- **The range must name a prerelease the runtime ships.** semver only lets
  `0.3.0-rc.1` satisfy a range whose prerelease comparator shares its
  `major.minor.patch`, so `^0.2.2-rc.2` rejects every 0.3 prerelease; the
  closed upper bound `<0.4.0-0` does not.
- **Upgrading this plugin** is the only case that can move a default.

## Which sessions a change affects

This is the easiest part to misread: **engine count is not session count**.

A compaction engine is mounted per **agent preset**, not per conversation.
Measured in this environment: 4 session files, 5 engines. "Controlling 5
compaction engines" means "the compaction backend of each of the 5 presets
loaded right now" — it says nothing about how many conversations exist.

| Case | Takes effect | When |
|---|---|---|
| The presets loaded now (those 5) | yes | immediately on Save |
| A conversation already running | yes | at its next `agent/pre-step` check |
| A preset you switch to later | yes | once its first agent appears |
| A brand-new conversation | yes | same reason — engines belong to presets, not sessions |

So setting 50% is **global**: you do not configure it per conversation. The
only delay is a preset that has not been loaded yet; the plugin catches it on
`agent/created` and on every `agent/pre-step`, so it is not missed.

Already-compressed history is untouched: the setting decides the **next**
trigger point and never rewrites an existing summary.

## Limitations

- It needs a mounted `@deepseek-ai/dsh-compaction-basic` engine. With another
  compaction backend, or with compaction disabled, the sliders report that no
  engine was found and the controls stay inert.
- The values reach the engines of presets that are currently mounted. A preset
  selected later is picked up within a moment of its first agent appearing.
- The compaction history the row page lists is kept in memory for the current
  process and is not written to the session log; the session log keeps its own
  authoritative record of every compression.
- The deterministic summariser is a code extraction, not a semantic summary. It
  preserves hard facts and the shape of the conversation, but it will not infer
  intent that was never written down. Leave it off when a model-written
  checkpoint matters more than the tokens it costs.
