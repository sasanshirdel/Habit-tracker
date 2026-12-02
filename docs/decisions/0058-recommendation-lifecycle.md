# ADR-0058: Recommendation lifecycle — a pure state machine, persisted recommendations with insight snapshots and feedback, an explicit sync with a cooldown

- **Status:** Accepted (P6-04)
- **Date:** 2026-12-02

## Context

Backlog P6-04 (#60). PRD §3.7 "Recommendations": support the lifecycle _detected → presented →
accepted or rejected → experiment started → experiment evaluated → archived_, and users must be
able to give feedback. The issue's acceptance criterion: invalid transitions are rejected, with
state-machine unit tests.

P6-03 (ADR-0057) computes insights on read (`GET /insights`, nothing stored), each with a stable
id `v<rules>:<type>:<subject kind>:<subject id or ->:<from>..<to>` and a key
`<type>:<subject kind>:<subject id or ->` meant for this item. The next item, P6-05 (#61), adds
improvement experiments (hypothesis, baseline, change, dates, metric, results, conclusion and a
deterministic evaluation). P4-10 (ADR-0048) "smart schedule suggestions" is a different thing — a
one-shot planner proposal confirmed before it is applied, never stored as a recommendation — so
nothing is shared with it.

## Decision

### 1. Pure state machine in `@habit/habit-engine`

`packages/habit-engine/src/recommendations.ts` holds the states (`RECOMMENDATION_STATUSES` in
`@habit/shared-types`): `detected`, `presented`, `accepted`, `rejected`, `experimenting`,
`evaluated`, `archived`, and the transition table `RECOMMENDATION_TRANSITIONS` — every allowed
move with the actors that may make it:

| From            | To              | Actor        |
| --------------- | --------------- | ------------ |
| `detected`      | `presented`     | system       |
| `detected`      | `archived`      | user, system |
| `presented`     | `accepted`      | user         |
| `presented`     | `rejected`      | user         |
| `presented`     | `archived`      | user         |
| `accepted`      | `experimenting` | user         |
| `accepted`      | `archived`      | user         |
| `experimenting` | `evaluated`     | user         |
| `experimenting` | `archived`      | user         |
| `evaluated`     | `archived`      | user         |
| `rejected`      | `archived`      | user, system |
| `archived`      | —               | (terminal)   |

`transitionRecommendation(from, {to, actor, feedback?, outcome?})` never throws: it answers
`{ok: true, to, stamp, feedback, outcome}` or `{ok: false, error: {code, from, to, allowed}}`
with `code` one of `invalid_transition` (no such edge), `actor_not_allowed` (the edge exists for
the other actor — e.g. the user cannot "present"), `feedback_required` / `feedback_not_allowed`
(a rejection needs a reason; feedback is taken only with `rejected` or a user's `archived`),
`outcome_required` / `outcome_not_allowed` (`evaluated` needs an outcome, nothing else takes
one). Moves back, skips, same-state moves and anything out of `archived` are refused. Unit tests
cover every from × to × actor pair (98 cases) plus the table itself.

Re-presenting: `archived` is terminal; an insight seen again after its cooldown becomes a **new**
recommendation (a new row), so each row's history stays as it happened.

### 2. Persistence: `recommendations`

Additive migration `20261213090000_recommendations`, one table:

- `id`, `user_id` (FK → `users`, cascade), `insight_id`, `insight_key`, `type`, `subject_kind`,
  `subject_id` (no FK — the habit may be deleted while the recommendation stays in the history);
- `status` TEXT with a CHECK on the seven states; `rules_version`; `insight` JSONB — a **snapshot**
  of the insight (evidence, params, range, message keys) taken when detected and refreshed when it
  is presented, so the text stays the same after the rules or the data change (the habit's name
  is not stored; it is joined on read and `null` once the habit is deleted);
- one time stamp per state (`detected_at` … `archived_at`); a CHECK requires each status's stamp,
  a reason with `rejected` and an outcome with `evaluated`;
- feedback: `feedback_reason` (`not_relevant`, `already_doing`, `too_hard`, `wrong_data`,
  `other`, CHECK) and `feedback_note` (1..500 characters, only with a reason); `outcome`
  (`helped`, `no_change`, `unclear`) — P6-05 will own the evaluation that sets it;
- `version` for optimistic concurrency (409 `VERSION_CONFLICT` with `details.currentVersion`);
- partial unique index `recommendations_one_open_key` on `(user_id, insight_key) WHERE status <>
'archived'` — at most one open recommendation per insight key (SQL only, like
  `focus_sessions_one_active_key`);
- a per-user cap of 500 rows (`RECOMMENDATION_LIMITS.maxRows`): the sync creates no more beyond it
  (`capped: true`).

The table is **included** in the data export (section `recommendations`: every row with its
snapshot, stamps, outcome and the user's feedback) — it is the user's own input. Account deletion
needs nothing: the rows cascade.

### 3. Sync: an explicit `POST /recommendations/sync`; GETs never write

The page calls `POST /recommendations/sync` once per visit. It detects insights exactly as
`GET /insights` (the analytics module's `InsightsService`, now exported), then — under a per-user
advisory lock — applies `planRecommendationSync` (pure, in the engine):

1. a queued (`detected`) row whose insight is no longer detected is archived (by the system);
2. an insight whose key has an open row is skipped (`suppressed`), except a queued row (kept, with
   the current insight) and a rejection older than the cooldown (archived, so the insight returns
   as a new row);
3. an insight whose key was rejected or archived within **28 days** (`cooldownDays`, counted from
   the rejection when there was one, else from the archive) is skipped;
4. the rest become new rows (up to the row cap);
5. at most **6** recommendations are `presented` at once (`maxPresented`); free slots go to queued
   and new rows in insight order (highest confidence first); the others wait as `detected`.

Presented rows are never withdrawn by the sync, even if their insight is no longer detected (the
user decides; the snapshot keeps the text). Repeating a sync is a no-op; concurrent syncs are
serialised by the advisory lock and the partial unique index (`createMany … skipDuplicates`), so
each key gets one row.

### 4. API (`/api/v1/recommendations`, per user only)

- `GET /recommendations?status=a,b&limit&cursor` — newest first (keyset cursor), `status`
  defaults to `presented`; `counts` per state and the profile `calendar`. Never writes.
- `POST /recommendations/sync` — the step above; answers `{rulesVersion, created, presented,
archived, suppressed, capped}`.
- `POST /recommendations/{id}/transition` `{to, expectedVersion, feedback?, outcome?}` — feedback
  is part of the transition (no separate endpoint). 400 `VALIDATION_FAILED` for a malformed body
  (unknown state, a rejection without a reason, a note over 500 characters, feedback or an outcome
  on the wrong move); 404 for another user's row; 409 `VERSION_CONFLICT`; 409 `CONFLICT` with
  `details.reason` `invalid_transition` / `actor_not_allowed`, `details.status` and
  `details.allowed` for a move the state machine refuses. No new error code (409 `CONFLICT` with a
  reason, as captures and planner do).

Zod rules in `@habit/shared-validation` (`recommendationTransitionSchema`,
`recommendationListQuerySchema`); OpenAPI tag `Recommendations`, components `Recommendation`,
`RecommendationList`, `RecommendationSync`, `RecommendationNotFoundError`,
`RecommendationConflictError`. A new `recommendations` module owns the table and imports the
analytics module for insights.

### 5. Web `/{locale}/insights`

The insights page now shows recommendations (the P6-03 card, unchanged, with a lifecycle line and
buttons): tabs **Active** (presented), **Accepted** (accepted / experimenting / evaluated) and
**Archived** (set aside / archived) with counts; on an active card **Accept**, **Not for me** (a
dialog: one reason as radio buttons, an optional note ≤ 500 characters) and **Dismiss** (archive);
on an accepted card **Start experiment** — only a state change, with a note that experiment
details (length, starting point, results) arrive in a later update — and **Archive**. Toasts for
every move; a refused or stale move shows a "changed in another window" toast and the lists are
read again. Focus returns to "Not for me" when the dialog is cancelled and moves to the tab panel
when a card leaves it. Tabs are an ARIA tablist with arrow keys mirrored in RTL. Empty states:
"Not enough data yet" (nothing at all), "Nothing new right now" (with the 28-day cooldown), and
per tab. fa RTL with Persian digits and Solar Hijri dates; 44 px targets; logical CSS. New strings
live under `insights.lifecycle`, so the P6-03 banned-word test covers them.

## Alternatives considered

- **`GET /insights` (or `GET /recommendations`) creating rows as a side effect** — fewer requests,
  but a GET that writes breaks caching / retry semantics and the CSRF model; rejected for an
  explicit POST.
- **Postgres enums** for status / reason / outcome — equally strict; TEXT + CHECK keeps adding a
  state or a reason a one-line constraint change and matches the issue's "status with a check".
- **Archived → presented** (revive the old row) instead of a new row — loses the old row's history
  and feedback; rejected.
- **A separate feedback endpoint** — feedback only makes sense with a rejection or an archive, so it
  rides on the transition.
- **No cooldown** (suppress forever, or show again at once) — forever hides a pattern that came
  back months later; at once ignores the user's "not for me".
- **Pruning old archived rows** at the cap — would delete the user's feedback silently; instead the
  cap stops new rows and is an owner decision.

## Consequences

- A recommendation's text no longer changes with later data; the evidence shown is the snapshot.
  A newer pattern for the same key appears only after the open row is archived (and its cooldown).
- The `/insights` page makes one POST per visit; `GET /insights` stays as the raw, stateless read.
- P6-05 builds experiments on the `accepted → experimenting → evaluated` edges: its tables can
  reference a recommendation, and its evaluation sets `outcome` (today any user can set it with the
  transition; the web does not offer it).
- Owner questions: ROADMAP decision #48. All interim and reversible (additive migration; rollback =
  drop the table before real data depends on it).

## Addendum (P6-05, ADR-0059)

- Two system edges: `experimenting → evaluated` may now also be made by the system (the
  experiment's evaluation, with its computed outcome), and `experimenting → accepted` only by the
  system (the user cancelled the experiment, so a new one can start). Nothing else moves back.
- "Start experiment" on the web now opens the experiment dialog; the experiment itself is a row in
  `experiments` (ADR-0059).
