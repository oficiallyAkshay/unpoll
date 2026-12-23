# Archived adapter repositories

Until December 2026 each adapter had its own repository. The adapters now live in this repository, under `packages/`. The five old repositories were archived on GitHub, not deleted. An archive is read-only and can be undone. Their visibility did not change.

| Old repository | Folder here | Archived (UTC) |
|---|---|---|
| unpoll-gmail | `packages/gmail` | 2026-12-19 07:19 |
| unpoll-gcal | `packages/gcal` | 2026-12-19 07:19 |
| unpoll-gcontacts | `packages/gcontacts` | 2026-12-19 07:19 |
| unpoll-imessage | `packages/imessage` | 2026-12-19 07:19 |
| unpoll-whatsapp | `packages/whatsapp` | 2026-12-19 07:19 |

Before the archive, one line at the top of each old README names the folder here.

## Proof that nothing was lost

### Gmail and Calendar

The two adapters came in with their history, rewritten into their folders (`git filter-repo --to-subdirectory-filter`, then a merge of unrelated histories). The rewrite gives each commit a new id, so an old commit id is not an ancestor here. Each old commit that touched the package has a twin here with the same author date and message, and the twin holds the same files.

| | unpoll-gmail | unpoll-gcal |
|---|---|---|
| Commits on the old main | 39 | 45 |
| Twins here | 17 | 15 |
| Last old package commit | `7f4abf4` | `c9dae3b` |
| Its twin here | `87a27ec` | `61f0bf6` |
| `git merge-base --is-ancestor <twin> main` | yes | yes |
| Files of the last old package commit that differ from its twin | none | none |
| Files of the old main head that differ from the folder here, in `src`, `test`, `docs`, `.open-sourcerer`, `LICENSE`, `CONTRIBUTING.md` | none | none |

The old main commits with no twin here touch only paths that the move left out on purpose: the adapter's own site (`site/`), logo (`assets/`), workflows and issue forms (`.github/`), design screenshots (`.shots/`), and the last README line that names the move. The one ci and release workflow here replaces the old workflows, and the one site here carries the adapter pages. Every old commit stays readable in the archived repository.

What differs in `package.json` is on purpose: the `repository` field names this repository with a `directory`, and the core comes through the workspace, not a vendored tarball.

### Open branches and pull requests

| Repository | Branch or pull request | Fate |
|---|---|---|
| both | the board's work branches | Merged: each one is an ancestor of the old main. |
| both | the review branch of the site fixes, and its draft pull request in unpoll-gmail | Merged: `git cherry` shows each commit applied on the old main, and the trees are equal. Pull request closed. |
| both | `badges` (clone and view counts of the old repository) | Dropped: counts of a repository that no longer gets visits. They stay readable in the archive. |
| unpoll-gmail | a branch that removes the lint job from the old ci | Dropped: the old ci workflow is replaced by the one ci here. |
| both | five Dependabot updates of GitHub Actions (one in unpoll-gmail, four in unpoll-gcal) | Dropped: the old workflows are replaced. This repository has its own Dependabot config. Pull requests closed. |

No pull request was open on any of the five repositories at the archive.

### Contacts, iMessage and WhatsApp

Each repository held one commit with one file: a two-line README ("Staged by its outcome; private until release."). It held no plan notes. Each has a folder here with a README that names its carve work.
