# DriftGuard

DriftGuard finds stale `npm run` references in a repository’s root `AGENTS.md`. Future AGI Omega orchestrates the scan, Tirion by Sonar performs the repair, and DriftGuard verifies that only approved script references changed. The gated demo also checks SonarQube Cloud for the exact Git commit.

## Setup

Use Node.js 22.18 or newer with npm, and [install and sign in to Tirion](https://www.tirioncode.com/docs/). The live demo used Tirion 0.5.0.983 at `~/.local/bin/tirion`. Omega Core 1.4.2 is pinned in the lockfile and installed by `npm ci`.

```sh
git clone https://github.com/crushrrr007/DriftGuard.git
cd DriftGuard
npm ci
npm test
```

## Demo

Run the gated fixture. It creates a temporary npm project, finds a stale `npm run test:old` instruction, asks Tirion to replace it with `npm run test`, runs the fixture’s test, and checks the quality gate for the pinned main commit.

```sh
npm run day2 -- gate main 249d35236723254b4f8d76ca5735b3f8a931517d
```

Look for `Verify: zero findings; npm exit=0; marker present=true`, a gatekeeper verdict of `pass`, and `Final run status: succeeded`.

To try a real npm repository, use a disposable checkout with a root `AGENTS.md` and `package.json`. The example assumes the instructions reference the missing script `test:old` and that `test` exists in the manifest. Supply one explicit mapping per distinct stale script.

```sh
node repo-workflow.mts scan /path/to/repo
node repo-workflow.mts repair /path/to/repo test:old=test
node repo-workflow.mts scan /path/to/repo
git -C /path/to/repo diff -- AGENTS.md
```

The first scan exits with status 1 when it finds stale references. After repair, expect a clean scan and a diff limited to the approved replacements. Run the target repository’s tests separately when you trust its scripts.

## Disposable two-commit sample

From a clean DriftGuard checkout, generate a **synthetic, disposable sample**, not a production repository. The generator creates a new temporary Git repository with two commits, no remote, and no dependencies to install. The second commit renames `test:unit` to `test:fast` without changing its body, and splits `lint` into `lint:source` and `lint:tests` without updating the instructions.

```sh
repo=$(node make-disposable-sample.mts)
npm --prefix "$repo" --ignore-scripts run test:unit  # Expected failure: missing script
node repo-workflow.mts repair "$repo"               # Needs signed-in Tirion; save the runDirectory
npm --prefix "$repo" --ignore-scripts run test:fast  # Expected pass: runs the sample's actual test
git -C "$repo" diff -- AGENTS.md
```

Expect only `test:unit` to change in `AGENTS.md`; the workflow leaves `lint` for review. Use a fresh sample for each walkthrough, or use one with the recovery commands below. Keep the sample local; it has no published SonarQube analysis.

## Verify the gate for a separately published repair

On a trusted checkout, after independent authorization and publication of the repair, use the finished repair's private `runDirectory` and the exact published commit SHA already present in that same local repository. Supply the verified GitHub owner and repository and their corresponding SonarQube Cloud project key; the flag confirms authorization to check that published revision, not authorization to publish it.

```sh
node repo-workflow.mts gate "$run_directory" --authorized-published \
  "$owner" "$repository" "$sonar_project" pr "$published_sha" "$pr_number"
```

Use `main "$published_sha"` in place of `pr ...` for the bound Sonar project’s `main` analysis. For a PR, the gate also checks the bound GitHub repository’s PR head and requires base `main`. Before any remote query, the command checks the finished verification checkpoint and applied receipt, then reads local Git objects: the commit must have the saved source as its sole parent, preserve the manifest and all unrelated tree entries and modes, and contain the exact verified instruction bytes. Paused runs and repairs without a saved source revision (including explicit mappings) do not qualify. The gate command never fetches Git objects, publishes, switches revisions, or writes to the target; it reads public gate evidence only. Exit codes: 0 for pass, 1 for a failed gate, 2 for blocked evidence or invalid inputs. This is a gate verdict, not a test verdict or merge authorization; review the unresolved findings and trusted test outcomes separately.

## Test the exact repair and require the main gate

Use this opt-in continuation after a trusted operator has independently published the single approved repair commit. The runner never commits, pushes or merges. Keep the original checkout clean at the exact child SHA. Use the private job directory printed by the repair or unattended runner and inspect the replacement script and its dependencies before authorizing execution.

```sh
node run-unattended.mts finalize "$run_directory" --authorized "$repo" \
  --allow-test test:fast --authorized-published "$owner" "$repository" \
  "$sonar_project" main "$published_sha" > verification.ndjson
gate_exit=$?
node reporter.mts --ndjson verification.ndjson
echo "$gate_exit"
```

Write the fresh log outside the checkout. This command supports one distinct replacement script per patch and uses main's analysis ID for the report. For a PR use the separate gate command above. Only authorize the correct public project mapping. A local-only commit cannot earn a live pass.

The command validates the finished Omega job, parent commit and exact tree, runs the approved npm script with implicit hooks disabled, and checks the checkout again before and after the gate request. Test failure prevents the request. Exit 0 requires both a successful test and an OK result for the exact SHA. Exit 1 means the test or gate failed. Exit 2 blocks invalid inputs, changed files or missing, stale or unavailable evidence. Retry pending evidence with a fresh log after analysis completes. Each attempt reruns the authorized test. Review unresolved commands separately.

For offline verification run `npm test`. The integration test kills a real Omega worker during a simulated Tirion invocation, resumes in a new process, commits the repair in a disposable repository, executes npm and renders the report with simulated Sonar responses. These checks provide no live SonarQube certification.

## Local unattended runner

Use a **trusted, authorized, disposable Git checkout** with a root `AGENTS.md` and `package.json`. Record the DriftGuard source SHA and target HEAD before starting. Do not use a working checkout with valuable edits, and do not edit or switch revisions concurrently. The runner uses the real workflow without manual mappings: a simple root command with a history-proven rename can be repaired; an ambiguous command stays unchanged for review. It never pushes, resets, or restores old instructions to generate another repair.

```sh
repo=/path/to/authorized-disposable-checkout
node run-unattended.mts --authorized "$repo" --duration-seconds 6 --cadence-seconds 2 > local-run.ndjson
node reporter.mts --ndjson local-run.ndjson
git -C "$repo" diff -- AGENTS.md
```

Use a fresh output file **outside the target checkout** for each run. Both timing values are positive integer seconds. The first cycle starts immediately; subsequent slots are spaced by cadence, with missed slots skipped and no new work scheduled at the duration endpoint. Active work may extend past that endpoint. Workflow and npm subprocess calls have two-minute timeouts; use external isolation/resource controls if descendants must also be contained. On SIGINT/SIGTERM the runner stops scheduling, records the signal in `run-end` if it can, and lets an active call settle. Inspect the raw terminal record and exit code: `Complete evidence` means the event counts reconcile, not that the requested time elapsed uninterrupted or that every cycle passed. Exit codes are 0 for a finished run without cycle failures (review findings are not failures), 1 for failed cycles, 2 for usage/setup or run-level failure, 130/143 for SIGINT/SIGTERM. A hard kill may leave a lock marker and incomplete evidence; verify no runner is active before removing `.driftguard-unattended.lock` locally.

Tests are off by default. Add `--allow-test test` only if you have inspected and authorized that exact npm script and the code it calls; the runner executes it only if `test` was an independently verified replacement in that cycle. It uses `npm --ignore-scripts run test` (no implicit pre/post hooks); this is **not a sandbox**. Install reviewed dependencies separately if needed. Test outcomes apply to the shared patch, not to each finding independently. Unchanged HEAD/instruction/manifest inputs are counted as rechecks after a verified cycle, not new repairs. The log uses opaque evidence keys and omits checkout paths, private checkpoint paths and raw subprocess output. Review even sanitized logs before sharing: script names and revision IDs are included.

The timed run records local outcomes only. Save the private repair job path from stderr separately for the optional finalize command. Keep the timed log and subsequent gate report separate. A failed cycle may still have changed `AGENTS.md`; inspect the diff before retrying. Private workflow checkpoints are not part of the public NDJSON.

## Reproduce the recovery demo

On a fresh trusted disposable checkout with a provable rename (the parent has the old script, HEAD renames it without changing its behavior, and the committed root instruction still names the old script), run:

```sh
node repo-workflow.mts repair "$repo" --stop-after-apply
# Expected exit 75 and JSON status "paused". Copy runDirectory from that local JSON.
git -C "$repo" diff -- AGENTS.md
node repo-workflow.mts resume "$run_directory"
git -C "$repo" diff -- AGENTS.md
```

Set `run_directory` to the printed path before resuming. This variant exits normally at the breakpoint; it does not simulate a hard kill.

For a live pull-the-plug demo, start again with a fresh disposable checkout meeting the same prerequisites. In one Bash shell, launch Node directly (not through npm or a pipeline), saving its actual PID and the JSON receipt:

```bash
repo=/path/to/fresh-disposable-checkout
receipt=$(mktemp)
node repo-workflow.mts repair "$repo" --wait-after-apply > "$receipt" &
pid=$!
cat "$receipt"  # Repeat until the JSON says "status":"paused".
```

Do not kill on the earlier `Run directory:` stderr line. The paused JSON means Omega durably saved `checkpoint.json` with `apply` complete and `verify` not yet run. The approved `AGENTS.md` edit and `applied.json` receipt are already on disk, and `.driftguard-repair.lock` has been removed. The process waits up to 120 seconds and exits 75 without verifying if you do not kill it. If the JSON says `blocked` instead, stop and inspect the error.

While the process is still waiting, run the following in the **same shell**. It resumes only after `wait` confirms the child was killed (Bash status 137):

```bash
run_directory=$(node -e 'const r = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")); if (r.status !== "paused") process.exit(1); console.log(r.runDirectory)' "$receipt")
if [ -n "$run_directory" ] && kill -KILL "$pid"; then
  if wait "$pid"; then
    echo 'Unexpected clean exit; not resuming.' >&2
  elif [ "$?" -eq 137 ]; then
    git -C "$repo" diff -- AGENTS.md
    node repo-workflow.mts resume "$run_directory"
    git -C "$repo" diff -- AGENTS.md
  fi
fi
```

If killed after scan and before a patch receipt exists, resume checks the saved scan against the repository identity, HEAD, instruction and manifest hashes, mappings and planned edits. It retries unfinished Tirion work only when that evidence matches. A completed patch is reused even if the checkpoint lags. Missing proof for a completed step blocks recovery. Wait for any orphaned model process to exit before retrying. An interruption before a durable scan needs a fresh run.

Expect the fresh Node process to exit 0 with JSON status `applied` and a `finished` checkpoint that includes `verify`. The two diffs should match: only the approved script tokens changed. Resume verifies the already-applied bytes without rewriting `AGENTS.md` or `applied.json`, calling Tirion again, or changing the manifest or HEAD. Neither process runs the target tests or checks a gate (`tests` and `gate` are `not-run`). Keep the receipt and private checkpoint path out of public artifacts.

For an abstention, show a stale simple root command with no unique equivalent successor. For the submission demo, show Tirion's edit, Omega's fresh-process recovery, the local NDJSON and generated report, then show the pinned fixture gate separately. A gate on DriftGuard main does not certify the target checkout. Link only artifacts you have checked, and distinguish the exact source revisions and scopes.

## Tool disclosure

Tirion by Sonar is the primary coding environment and performs the workflow's isolated, approved instruction edit; Future AGI Omega orchestrates the steps and persists checkpoints. OpenAI Codex was used via Tirion to implement and verify this local runner and its documentation, not as a separate runtime gate or evidence source.

## Historical six-hour fixture run

On December 18, 2026, the fixture ran every 30 minutes from 12:24 to 18:24 IST, including a cycle at each endpoint. This is separate fixture evidence, not a run of the local real-repository runner. Each cycle recreated the same stale instruction and checked the same pinned analysis. It finished after **6 hours and 13 seconds**. All **13 cycles passed**, with 13 confirmed repairs, 13 passing tests, 13 passing SonarQube gate checks, and zero failures. The run used pinned commit [`249d352`](https://github.com/crushrrr007/DriftGuard/commit/249d35236723254b4f8d76ca5735b3f8a931517d).

- [Unattended evidence log](evidence/unattended.log) with local temporary paths, process IDs, and Tirion session IDs removed
- [Morning report](evidence/morning-report.md) with per-cycle repair, test, and gate results
- [SonarQube Cloud gate on main](https://sonarcloud.io/dashboard?id=crushrrr007_DriftGuard&branch=main)
- [Passing gate response for the unattended run’s exact analysis](https://sonarcloud.io/api/qualitygates/project_status?analysisId=745f78ef-b383-4374-a115-c776c8740046)

Regenerate the report from the included log with `node reporter.mts evidence/unattended.log`.
