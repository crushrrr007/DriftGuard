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

## Six-hour unattended run

On December 18, 2026, the fixture ran every 30 minutes from 12:24 to 18:24 IST, including a cycle at each endpoint. It finished after **6 hours and 13 seconds**. All **13 cycles passed**, with 13 confirmed repairs, 13 passing tests, 13 passing SonarQube gate checks, and zero failures. The run used pinned commit [`249d352`](https://github.com/crushrrr007/DriftGuard/commit/249d35236723254b4f8d76ca5735b3f8a931517d).

- [Unattended evidence log](evidence/unattended.log) with local temporary paths, process IDs, and Tirion session IDs removed
- [Morning report](evidence/morning-report.md) with per-cycle repair, test, and gate results
- [SonarQube Cloud gate on main](https://sonarcloud.io/dashboard?id=crushrrr007_DriftGuard&branch=main)
- [Passing gate response for the unattended run’s exact analysis](https://sonarcloud.io/api/qualitygates/project_status?analysisId=745f78ef-b383-4374-a115-c776c8740046)

Regenerate the report from the included log with `node reporter.mts evidence/unattended.log`.
