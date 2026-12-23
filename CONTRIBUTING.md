# Contributing to unpoll

unpoll keeps personal change feeds alive and delivers each change as one event shape. It needs Node 22 or later. Gmail and Calendar specifics are out of scope.

## Set up and test

1. Clone the repository.
2. Run `npm install --ignore-scripts`.
3. Run `npm test` for the core, or `npm test -w unpoll-gmail` (or `-w unpoll-gcal`) for an adapter.

The `ci` check tests the core and every adapter your change reaches: a change to one adapter tests that adapter and the core, and a change to the core tests every package.

Tests use only the Node built-in test runner. The fakes in `unpoll/testing` replace the clock, the random source and the host, so a test needs no network and no real account. Never put a real token or a personal address in a test.

## Make a change

- Keep one change in one pull request.
- Add or change a test with the code. A new test must fail before your change and pass after it.
- Do not add a dependency without a reason in the pull request. The package has none today.
- A change to the public exports changes the snapshot in `test/api`. Update that test in the same pull request.
- Do not edit the `version` field. The release step sets it.

## Release

Publishing runs only in CI, with provenance. Do not run `npm publish` by hand. The release workflow publishes one package per run, under its own name and version, and tags the commit `<name>@<version>` (for example `unpoll-gmail@1.0.0`). It refuses an adapter until `unpoll` itself has a public release.

## Report a problem

Use the bug report or the feature request issue template. Report a vulnerability to the maintainer in private, not in an issue.
