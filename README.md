# forgejo-watch

Watches the Forgejo repository behind the session's git remote. It wakes the Claude Code session, with a prompt and a native notification, when an open PR is merged or closed, or when the reviewer posts a review or comment. It re-reads git on every poll, so it follows `/cd` and worktree moves. When a merged branch is checked out in a local worktree, it names that worktree.

## Install
In Claude Code:
```
/plugin marketplace add virgahyatt/claude-forgejo-watch
/plugin install forgejo-watch@claude-forgejo-watch
```
Then put a Forgejo API token in `~/.forgejo-token` (or point `forgejo.tokenFile` at one) and set `forgejo.apiBase` as below.

## Setup (per repository, in git config)
```
git config forgejo.apiBase   http://host:3300                # REQUIRED: repos without it are not watched
git config forgejo.tokenFile ~/.forgejo-token-my-project  # default ~/.forgejo-token
git config forgejo.human     alice                           # default: the repo owner
git config forgejo.pollSeconds 30                            # default 30, minimum 10
git config forgejo.watch false                               # turn it off for this repo
git config forgejo.remote upstream                           # default origin
```

### For every repo on one Forgejo server at once
In `~/.gitconfig`, git applies settings by remote URL:
```
[includeIf "hasconfig:remote.*.url:ssh://git@host:2222/**"]
    path = ~/.config/git/forgejo-host.inc
```
with `forgejo.apiBase` (and optionally the rest) in that file. A repo's own `git config` still overrides it.

## Command
`/forgejo-watch` (or `status`), `now`, `off`, `on`.

The first poll of a repository only records a baseline, so nothing that happened before the session started triggers a wake-up.
