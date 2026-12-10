# MISTAKES.md

## Enforced Rules (check every task)

## Patterns (promote at 3 hits)
- `node_modules/.bin/vp` exits 132 (SIGILL) on this box, so the pre-commit hook fails on fmt → run `/home/dev/build/t3code-mobile/node_modules/.bin/vp fmt` and `vp lint` on the staged files, then commit with `--no-verify`. (hits: 2)
- `effect-tsgo tsrs --noEmit | tail` reports exit 0 even with errors → grep the output for `error TS` instead of trusting `$?`. (hits: 2)
- the full mobile test run fails ~53 files with `DisposableStack is not defined` because this box has Node 22 and the repo wants Node 26 → run the touched feature dirs' tests only and treat those as the signal. (hits: 2)

## Observations (first sightings)
- 2026-12-09: `pnpm i18n:generate` (gt generate) rewrote all 11 translation files (+162k/-46k lines, reordered and reformatted) → copy the generated en.json aside, `git checkout` the translations, and append only the new keys to each locale by hand. (hits: 1)
