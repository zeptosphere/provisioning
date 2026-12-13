# The Mixer

`mixer.js` deploys a `.mix` script into a Morpheus server. It is one file, uses only the Node standard
library, and speaks the contract in `../server/CONTRACT.md`: `GET /objects/<@id>?full=1` to read,
`PUT /objects/<@id>` to write, `POST /events` to publish.

It is not a migration tool and it holds no state of its own. Everything it knows about a deployment it
either reads from the server or writes back into it, which is why the run record below is an object and
not a log file.

---

## 1. Running it

```
node mixer.js <script.mix> <server-url> [flags]
```

```
node mixer.js demo/price-watcher.mix http://127.0.0.1:5010 --key=dev-key-123
node mixer.js demo/price-watcher.mix http://192.168.1.34:5010 --key=dev-key-123 --dry-run
node mixer.js my.mix https://host --auth=auth.json          # Auth0 client credentials
```

| flag | effect |
|---|---|
| `--key=KEY` | API key, sent as `X-API-Key` |
| `--auth=FILE` | Auth0 client credentials in a JSON file, instead of a key |
| `--dry-run`, `--preview` | compute and report every change; write nothing, record nothing |
| `--script=NAME` | the script's identity for ownership (default: the file name without `.mix`) |
| `--take-ownership` | take an object currently owned by another script |
| `--continue-on-error` | push through a failing instruction instead of stopping |
| `--no-record` | do not write a run record or stamp `_private.lastRun` |

Exit codes: `0` when everything applied and nothing drifted; `1` on a usage error, on a stop at a
failing instruction, or when the verification pass finds drift.

Reading a private view (`?full=1`) needs the same credential as a write. The public view
(`GET /objects`, `GET /objects/<@id>`) does not, and never contains `_private`.

---

## 2. The script

```
namespace urn:dev:test:pw

key watcherId = "price-watcher"

define retail = "retail-test"
```

- **`namespace`** + **`key`** together give an object a stable identity: `urn:dev:test:pw:price-watcher`.
  The same key resolves to the same object on every run; that is what makes redeployment possible
  without clearing the server.
- **`define`** is text substitution, resolved before anything is executed.
- Instructions: `create`, `update`, `ensure`, `link`, `hook`, `subscribe`, `emit`, `watch`, `onChange`.

A hook body runs **until the next instruction keyword**. A `//` comment placed after a hook is part of
the hook. Put comments above the line that starts one.

---

## 3. Four granularities

| instruction | writes | data not in the script | 
|---|---|---|
| `create` | the whole object, replacing whatever is there | **lost** |
| `update` | the whole object read back and written, with `$add` / `$set` at top level | untouched outside the named keys |
| `ensure` | only the fields the script declares, merged at any depth | untouched unless this script owned them |
| `$remove: true` | removes the named field | — |

`create` is the one that resets runtime data. It is the right instruction for a fresh object and the
wrong one for an object that has accumulated observations, history or a ledger.

`update` merges at the top level only: `$add` appends, `$set` replaces, and a nested object is
replaced whole.

`ensure` is the working instruction. It merges at any depth and it is idempotent — see §5.

---

## 4. `ensure` merge operators

```
ensure watcherId {
  "@type": "PriceWatcher",
  "measures": "retail-price",
  "observations": { "$keep": [] },
  "tags":         { "$add": ["price"] },
  "interval":     { "$set": "6s" },
  "legacyField":  { "$remove": true }
}
```

**Object blocks are parsed as JSON: no comments inside them.** A `//` line before the instruction is
fine; a `//` line between two fields is a syntax error. (A comment placed *after* a hook body is worse
than useless — it is swallowed into the hook.)

- **`$keep`** writes the value only if the field is absent. It is how a script creates an array that
  runtime will fill. A `$keep` field is **not owned**, so a later run can never prune it.
- **`$add`** appends to an array, skipping values already present.
- **`$set`** replaces, which is only needed to change a value into an object that looks like an operator.
- **`$remove`** deletes the field if it exists, and stays in the script so the deletion is repeatable.

---

## 5. Idempotency

`ensure` computes the target state, diffs it against the server, and **writes only if something
differs**. Same for `hook` (compared by code), `link` (compared by presence) and `subscribe` (compared
by event type and filter). Running an unchanged script of `ensure` instructions performs **no PUT at
all**, does not bump `version`, and prints `unchanged` for every instruction.

`create` is the exception, and deliberately so: it replaces the object every time, because replacement
is what it means. A script built on `create` is not idempotent and will reset runtime data on every
deployment.

Idempotency is what makes "redeploy" a safe operation on a live object rather than an event to be
feared — for scripts written with `ensure`.

---

## 6. Ownership and pruning

Ownership is **derived from what the script declares**; there is no syntax for it.

- Declared = every top-level field of the `ensure` block except `@id`, `@context`, `@type`, `_private`,
  `version`, `lastModified`, and except `$remove` and `$keep` fields.
- On every write the mixer records, in the same `PUT`:

```
_private.managedBy : "price-watcher"
_private.managed   : ["measures", "source", "interval"]
```

- On the next run, a field that this script owned and **no longer declares is deleted**. Fields outside
  both sets are left alone, so a hand-added field survives.
- If the object is owned by **another** script the run stops:

```
✗ instruction 1/5 (ensure urn:dev:test:pw:price-watcher): … is managed by "somebody-else.mix";
  pass --take-ownership to take it over
```

  With `--take-ownership` the run proceeds, reports the handover, and does not prune the other
  script's fields on that run.

**The mixer can delete data.** That is the reason `--dry-run` exists and the reason to use it on
anything you did not just write yourself.

Every object the mixer writes also carries `_private.lastRun = {script, runId, at}`, so an object can
always name the deployment that last wrote it.

---

## 7. Run records

Each non-dry run writes **one record per deployment**:

```
urn:dev:sodea:deploy:<script>:<runId>          e.g. …:price-watcher:20261205T093923Z
```

```
{ "@type": "Deployment", "script": "price-watcher", "runId": "20261205T093923Z",
  "server": "http://127.0.0.1:5010", "planned": 5, "status": "running", "startedAt": "…" }
```

opened **before the first instruction**, and closed **once** at the end with `finishedAt`, `applied`,
`changed`, `failed`, `verified`, `drift`, and `status` of `completed` or `failed`. A fatal stop adds
`stoppedAtInstruction`.

The counts mean different things, and only the last two are evidence about the server:

- `applied` — instructions that completed without error, **including those that changed nothing**;
- `changed` — `PUT`s that actually landed, so a redeploy that converged says `changed: 0`;
- `verified` — items re-read and checked;
- `drift` — items that did not match the script.

A record is written twice, not rewritten on every instruction: it is small, and it does not turn a run
that changes nothing into a run that writes.

**The open record deliberately carries no counts.** `planned` is known at the start; `applied` is not,
and a number written at the start would be a claim the mixer cannot keep.

### Why one object per run, not one object per script

A single `deployments` object holding an array of runs grows without bound, is rewritten in full on
every deployment, and becomes a point of contention between two mixers. One object per run is
append-only, written twice, and cheap to prune.

### Reading it

```
curl -s -H "X-API-Key: $API_KEY" 'http://127.0.0.1:5010/objects?prefix=urn:dev:sodea:deploy'
```

---

## 8. The verification pass

After applying, the mixer re-reads the server and checks the script against it:

- `ensure` — recompute the diff; it must be empty;
- `hook` — the stored code must equal the script's code;
- `subscribe` — the event type must be present with the same filter;
- `link` — the target must be in the property's list.

```
Done: 5 instruction(s), no writes.
Verified 5 item(s): no drift
```

or

```
Done: 2 instruction(s), no writes, 1 failed.
Verified 3 item(s): 1 drifted
  ! hook "onTick" on urn:dev:test:run:obj-a
```

`Done: …` says the mixer ran. `Verified … no drift` says the **server is in the state the script
describes**. They are different claims, and only the second one is the one you want after a
deployment.

The pass is skipped in a dry run, because nothing was written.

---

## 9. When a run does not finish

**A failing instruction** stops the run at that point; what came before stays applied, and the object
involved is untouched — the server rejects the whole `PUT`, so a bad hook cannot half-write an object.

```
✗ instruction 2/3 (hook urn:dev:test:run:obj-a): PUT … 400
Stopped after 1 applied, 1 failed.
```

The record closes as `failed` with `stoppedAtInstruction`.

**A killed process** — Ctrl-C, lost network, laptop asleep — leaves the record at `status: "running"`
with no `finishedAt`:

```
objects created : 149 of 300
record          : urn:dev:sodea:deploy:bulk-run:20261205T093952Z
                  status: running, planned: 300, finishedAt: (absent)
```

That is the fingerprint of an interrupted deployment, and before the run record nothing produced it.

**Recovery, in both cases:** fix the fault and run the same script again. `ensure` is idempotent, so it
applies only what is missing and leaves what is already right. The second run closes its own record as
`completed`; the interrupted one stays behind as the history of what happened.

There is **no rollback**. The mixer has no transaction across instructions and does not undo a partial
run; convergence by re-running is the design.

---

## 10. Limits, stated rather than hidden

- **Ownership is top level only.** `_private.schedule.interval` is changed by a script but is not an
  owned field; it rides inside `_private`, which hooks and subscriptions also write.
- **Arrays are all-or-nothing** except through `$keep` and `$add`. There is no element-level merge.
- **A partial run is convergent, not atomic.** Between instructions the server is in an intermediate
  state; a second mixer running at the same time can interleave.
- **JavaScript hooks are not compiled on write.** The server compiles Python hooks and rejects one
  that will not parse; a broken JavaScript hook is stored happily and fails when it is called.
- **`save()` inside a hook does not bump `version`.** A `PUT` does.
- **Deployment records accumulate.** Nothing prunes `urn:dev:sodea:deploy:*`; they are small, and
  deleting them is a deliberate act.

---

## 11. Worked example

`demo/price-watcher.mix` is the reference script: a stable key, a `$keep` array for observations, a
scheduled `onTick` that appends, an `onUpdate` that writes a series boundary when what is measured
changes, and a second object linking to the first.

```
node mixer.js demo/price-watcher.mix http://127.0.0.1:5010 --key=dev-key-123 --dry-run
node mixer.js demo/price-watcher.mix http://127.0.0.1:5010 --key=dev-key-123
```

`demo/failing-run.mix` exists to demonstrate the failure path: it stops at instruction 2 and leaves a
record closed as `failed`. `PRICE-WATCHER-TEST-2026-12-05.md`, one directory up, records the tests and
transcripts that established all of the above.
