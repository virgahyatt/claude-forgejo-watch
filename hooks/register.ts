import type { EngineInterface, Register } from 'claude-code'

// forgejo-watch: follows the Forgejo repo behind the session's git remote.
//
// Everything is read from git, per repo, on every poll (so a /cd or a worktree
// move follows along):
//   remote      `git remote get-url <forgejo.remote | origin>` -> host, owner, repo
//   forgejo.apiBase     API origin, e.g. http://host:3300. REQUIRED: a repo
//                       without it is not watched (opt-in, keeps GitHub repos quiet)
//   forgejo.tokenFile   file holding an API token (default ~/.forgejo-token)
//   forgejo.human       login whose reviews/comments wake the session
//                       (default: the repo owner)
//   forgejo.pollSeconds poll period (default 30, minimum 10)
//   forgejo.watch       "false" turns the watcher off for that repo
// Set them with e.g. `git config forgejo.apiBase http://forgejo.example.lan:3300`.
//
// Events: an open PR merged or closed; a new review or comment by the human.
// Each poll that finds events wakes the session with one prompt and a native
// notification. The first poll of a repo only takes a baseline.

type Repo = {
  key: string
  apiBase: string
  owner: string
  name: string
  tokenFile: string
  human: string
  pollMs: number
}

type Baseline = {
  openPrs: Map<number, { title: string; branch: string }>
  seenReviews: Map<number, Set<number>>
  since: string
}

const DEFAULT_POLL_S = 30

let baseline: Baseline | undefined
let repoKey = ''
let paused = false
let lastPoll = ''
let lastError = ''
let busy = false
let lastRepo: Repo | undefined
let timer: { cancel: () => void } | undefined
let periodMs = DEFAULT_POLL_S * 1000

async function git($: EngineInterface, args: string[], cwd: string): Promise<string> {
  const r = await $.process.run(['git', ...args], { cwd, timeoutMs: 15000 })
  return r.exitCode === 0 ? r.stdout.trim() : ''
}

function parseRemote(url: string): { host: string; origin: string | undefined; owner: string; name: string } | undefined {
  // ssh://git@host:2222/owner/repo.git | git@host:owner/repo.git | http(s)://host[:port]/owner/repo(.git)
  let m = url.match(/^(https?):\/\/(?:[^@/]+@)?([^/:]+)(:\d+)?\/(.+?)\/([^/]+?)(?:\.git)?\/?$/)
  if (m) return { host: m[2]!, origin: `${m[1]}://${m[2]}${m[3] ?? ''}`, owner: m[4]!, name: m[5]! }
  m = url.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+?)\/([^/]+?)(?:\.git)?\/?$/)
  if (m) return { host: m[1]!, origin: undefined, owner: m[2]!, name: m[3]! }
  m = url.match(/^(?:[^@/]+@)?([^/:]+):(.+?)\/([^/]+?)(?:\.git)?\/?$/)
  if (m) return { host: m[1]!, origin: undefined, owner: m[2]!, name: m[3]! }
  return undefined
}

async function resolveRepo($: EngineInterface): Promise<Repo | undefined> {
  const cwd = await $.session.cwd()
  if ((await git($, ['config', '--get', 'forgejo.watch'], cwd)) === 'false') return undefined
  const remoteName = (await git($, ['config', '--get', 'forgejo.remote'], cwd)) || 'origin'
  const url = await git($, ['remote', 'get-url', remoteName], cwd)
  const parsed = url ? parseRemote(url) : undefined
  if (!parsed) return undefined
  // Opt-in: only repos whose git config names a Forgejo API (directly, or through a
  // global includeIf on the remote URL) are watched, so GitHub repos stay quiet.
  const configured = await git($, ['config', '--get', 'forgejo.apiBase'], cwd)
  if (!configured) return undefined
  const apiBase = configured.replace(/\/+$/, '')
  const home = (await $.env.get('HOME')) ?? ''
  const tokenFile = ((await git($, ['config', '--get', 'forgejo.tokenFile'], cwd)) || '~/.forgejo-token').replace(/^~(?=\/)/, home)
  const human = (await git($, ['config', '--get', 'forgejo.human'], cwd)) || parsed.owner
  const pollS = Number((await git($, ['config', '--get', 'forgejo.pollSeconds'], cwd)) || DEFAULT_POLL_S)
  const pollMs = Math.max(10, Number.isFinite(pollS) ? pollS : DEFAULT_POLL_S) * 1000
  return { key: `${apiBase}/${parsed.owner}/${parsed.name}`, apiBase, owner: parsed.owner, name: parsed.name, tokenFile, human, pollMs }
}

async function api<T>($: EngineInterface, repo: Repo, token: string, path: string): Promise<T> {
  const url = `${repo.apiBase}/api/v1/repos/${repo.owner}/${repo.name}${path}`
  const r = await $.http.fetch(url, { headers: { Authorization: `token ${token}`, Accept: 'application/json' } })
  if (!r.ok) throw new Error(`HTTP ${r.status} for ${path.split('?')[0]}`)
  return JSON.parse(r.text) as T
}

type Pr = { number: number; title: string; merged?: boolean; head: { ref: string } }
type Review = { id: number; state: string; body?: string; user: { login: string } }
type Comment = { id: number; body: string; issue_url?: string; user: { login: string } }

async function worktreeFor($: EngineInterface, branch: string): Promise<string | undefined> {
  const cwd = await $.session.cwd()
  const out = await git($, ['worktree', 'list', '--porcelain'], cwd)
  let path: string | undefined
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) path = line.slice(9)
    if (line === `branch refs/heads/${branch}`) return path
  }
  return undefined
}

async function poll($: EngineInterface): Promise<void> {
  if (paused || busy) return
  busy = true
  try {
    const repo = await resolveRepo($)
    lastRepo = repo
    if (!repo) {
      $.ui.status(undefined)
      baseline = undefined
      return
    }
    if (repo.pollMs !== periodMs) restartTimer($, repo.pollMs)
    const token = (await $.fs.read(repo.tokenFile)).trim()
    const open = await api<Pr[]>($, repo, token, '/pulls?state=open&limit=50')
    const nowOpen = new Map(open.map(p => [p.number, { title: p.title, branch: p.head.ref }]))
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, 'Z')

    if (!baseline || repoKey !== repo.key) {
      const seen = new Map<number, Set<number>>()
      for (const n of nowOpen.keys()) {
        seen.set(n, new Set((await api<Review[]>($, repo, token, `/pulls/${n}/reviews`)).map(r => r.id)))
      }
      baseline = { openPrs: nowOpen, seenReviews: seen, since: stamp }
      repoKey = repo.key
    } else {
      const events: string[] = []
      for (const [n, pr] of baseline.openPrs) {
        if (nowOpen.has(n)) continue
        const full = await api<Pr>($, repo, token, `/pulls/${n}`)
        const wt = await worktreeFor($, pr.branch)
        events.push(
          `PR #${n} ${full.merged ? 'MERGED' : 'CLOSED without merge'}: ${pr.title} (branch ${pr.branch}${wt ? `, local worktree ${wt}` : ''})`,
        )
      }
      for (const n of nowOpen.keys()) {
        const seen = baseline.seenReviews.get(n) ?? new Set<number>()
        for (const r of await api<Review[]>($, repo, token, `/pulls/${n}/reviews`)) {
          if (!seen.has(r.id) && r.user.login === repo.human && r.state !== 'REQUEST_REVIEW') {
            events.push(`PR #${n} review by ${repo.human}: ${r.state}${r.body ? ` "${r.body.slice(0, 300)}"` : ''}`)
          }
          seen.add(r.id)
        }
        baseline.seenReviews.set(n, seen)
      }
      const comments = await api<Comment[]>($, repo, token, `/issues/comments?since=${encodeURIComponent(baseline.since)}&limit=50`)
      for (const c of comments) {
        if (c.user.login !== repo.human) continue
        const num = (c.issue_url ?? '').replace(/\/+$/, '').split('/').pop()
        events.push(`#${num} comment by ${repo.human}: "${c.body.slice(0, 300)}"`)
      }
      baseline.openPrs = nowOpen
      baseline.since = stamp
      if (events.length > 0) {
        const where = `${repo.owner}/${repo.name}`
        void $.ui.notify(events.join('\n'), { title: `Forgejo ${where}` })
        void $.prompt.submit({
          text: `[forgejo-watch] ${where} changed:\n- ${events.join('\n- ')}\nAct on this per the development workflow (sync main, clean up merged worktrees, continue the next step).`,
        })
      }
    }
    lastPoll = stamp
    lastError = ''
    $.ui.status(`forgejo ${repo.owner}/${repo.name}: ${nowOpen.size} open PR${nowOpen.size === 1 ? '' : 's'}`)
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err)
    $.ui.status(`forgejo: ${lastError.slice(0, 60)}`)
  } finally {
    busy = false
  }
}

function restartTimer($: EngineInterface, ms: number): void {
  timer?.cancel()
  periodMs = ms
  timer = $.clock.every(ms, () => void poll($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'forgejo-watch',
      description: 'Forgejo watcher: status | on | off | now',
    })
    restartTimer($, periodMs)
    void poll($)
    return started
  })

  on('command.run', { command: 'forgejo-watch' }, async ($, e) => {
    const arg = e.args.trim() || 'status'
    if (arg === 'off') {
      paused = true
      $.ui.status(undefined)
      return { text: 'Forgejo watcher paused.' }
    }
    if (arg === 'on') {
      paused = false
      void poll($)
      return { text: 'Forgejo watcher resumed.' }
    }
    if (arg === 'now') {
      await poll($)
    }
    const r = lastRepo
    const lines = r
      ? [
          `repo ${r.owner}/${r.name} via ${r.apiBase} (reviewer ${r.human}, every ${r.pollMs / 1000}s)`,
          `open PRs: ${baseline ? [...baseline.openPrs.keys()].map(n => `#${n}`).join(' ') || 'none' : 'baseline pending'}`,
          `last poll: ${lastPoll || 'never'}${lastError ? `; last error: ${lastError}` : ''}${paused ? ' (paused)' : ''}`,
        ]
      : ['not watching: this repo has no forgejo.apiBase in its git config (or forgejo.watch=false, or no parsable remote)']
    return { text: lines.join('\n') }
  })
}
