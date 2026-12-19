// No quota: the real Pi runs in --mode rpc on scratch folders against a fake provider that streams scripted tool calls.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fake, words } from './fake.mjs'
import { Rpc } from './rpc.mjs'

const repo = new URL('..', import.meta.url).pathname
const REFUSED = /^Refused: /
const git = (dir, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', dir, ...args], { encoding: 'utf8' })

// work: the session's folder, with a staged change (a.txt), an unstaged one (b.txt) and an untracked file (u.txt).
// clean: a repository with no change.
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'pi-keep-'))
  for (const d of ['agent', 'home', 'sessions']) mkdirSync(join(dir, d))
  for (const name of ['work', 'clean']) {
    mkdirSync(join(dir, name))
    git(join(dir, name), 'init', '-q', '-b', 'main')
    for (const f of ['a.txt', 'b.txt']) writeFileSync(join(dir, name, f), 'one\n')
    git(join(dir, name), 'add', '.')
    git(join(dir, name), 'commit', '-qm', 'first')
    git(join(dir, name), 'commit', '-qm', 'second', '--allow-empty')
  }
  const work = join(dir, 'work')
  writeFileSync(work + '/a.txt', 'two\n')
  git(work, 'add', 'a.txt')
  writeFileSync(work + '/b.txt', 'two\n')
  writeFileSync(work + '/u.txt', 'new\n')
  return dir
}
const state = dir => git(join(dir, 'work'), 'status', '--porcelain', '--untracked-files=all')

// Runs each command as a bash call of the model, or as a call of a codemode script when it is { code }. Returns the result of each.
async function run(...calls) {
  const f = await fake()
  const dir = scratch()
  const model = { id: 'worker', name: 'worker', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 20_000, maxTokens: 2000 }
  writeFileSync(dir + '/agent/models.json', JSON.stringify({ providers: { fake: { baseUrl: f.url, api: 'openai-completions', apiKey: 'fake', models: [model] } } }))
  writeFileSync(dir + '/agent/settings.json', JSON.stringify({ defaultProvider: 'fake', defaultModel: 'worker', defaultThinkingLevel: 'off', defaultTools: ['+codemode'], retry: { enabled: false }, compaction: { enabled: false } }))
  const rpc = new Rpc(['--no-skills', '--no-context-files', '--session-dir', dir + '/sessions', '-e', repo], {
    cwd: dir + '/work',
    env: { ...process.env, HOME: dir + '/home', PI_CODING_AGENT_DIR: dir + '/agent', PI_OFFLINE: '1', PI_SKIP_VERSION_CHECK: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
  })
  try {
    f.script('worker', ...calls.map(c => ({ tool: typeof c === 'string' ? ['bash', { command: c.replaceAll('$D', dir) }] : ['codemode', { code: c.code.replaceAll('$D', dir) }] })), { text: 'done' })
    const n = rpc.settled()
    assert.ok((await rpc.send({ type: 'prompt', message: 'go' })).success)
    await rpc.waitSettled(n, 60_000)
    const results = f.requests.slice(1).map(r => words(r.messages.at(-1)))
    assert.equal(results.length, calls.length + 0, 'one result for each call\n' + rpc.stderr.slice(-500))
    return { results, state: state(dir) }
  } finally {
    await rpc.close()
    f.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
const run1 = async (call, then) => then((await run(call)).results[0])

test('broad commands are refused in a tree that holds changes, and nothing changes', async () => {
  const commands = ['git reset -q', 'git reset --hard', 'git reset --soft HEAD~1', 'git stash', 'git stash -u', 'git restore .', 'git restore --staged :/', "git restore '*.txt'", 'git restore --staged', 'git checkout -- .', 'git checkout .', 'git checkout -f', 'git switch -f main', 'git switch --discard-changes main', 'git clean -fd', 'git clean -fdx -- .']
  const { results, state } = await run(...commands)
  results.forEach((r, i) => assert.match(r, REFUSED, commands[i] + ' -> ' + r))
  assert.match(results[0], /Name the paths of your own edits/)
  assert.match(results[0], /another command or tool/)
  assert.equal(state, 'M  a.txt\n M b.txt\n?? u.txt\n')
})

test('a command that names its files passes, and so do other git commands, a push among them', async () => {
  const commands = ['git reset -q -- a.txt && echo ran-ok', 'git restore --staged b.txt && echo ran-ok', 'git restore b.txt && echo ran-ok', 'git stash list && echo ran-ok', 'git status -s && echo ran-ok', 'git checkout -b topic && echo ran-ok', 'git clean -n && echo ran-ok', 'git reset -q u.txt && echo ran-ok', 'git push 2>&1; echo ran-ok', 'git log --oneline | head -1 && echo ran-ok']
  const { results, state } = await run(...commands)
  results.forEach((r, i) => (assert.doesNotMatch(r, REFUSED, commands[i]), assert.match(r, /ran-ok/, commands[i] + ' -> ' + r)))
  assert.equal(state, ' M a.txt\n?? u.txt\n', 'a.txt was unstaged by name and b.txt restored')
})

test('a clean tree passes every broad command', () =>
  run1('git -C $D/clean reset -q && git -C $D/clean stash && git -C $D/clean restore . && git -C $D/clean clean -fd && echo ran-ok', r => assert.match(r, /ran-ok/)))

test('the -C target decides, not the folder of the session', async () => {
  const { results, state } = await run('git -C ../clean reset -q && echo ran-ok', 'git -C $D/work reset -q', 'cd $D/clean && git -C ../work reset -q')
  assert.match(results[0], /ran-ok/)
  assert.match(results[1], REFUSED)
  assert.match(results[2], REFUSED, 'a relative -C follows the cd before it')
  assert.match(state, /^M  a.txt/)
})

test('the cd target decides, the last one before the command', async () => {
  const { results } = await run('cd ../clean && git reset -q && echo ran-ok', 'cd ../clean; cd ../work; git reset -q', 'cd ~ && cd $D/work && git stash', 'git reset -q')
  assert.match(results[0], /ran-ok/)
  results.slice(1).forEach(r => assert.match(r, REFUSED))
})

test('a call from a codemode script is refused and passes the same way', async () => {
  const { results, state } = await run(
    { code: "const r = await tools.bash({ command: 'git reset -q' }); return r.output + (r.exit_code ?? '')" },
    { code: "const r = await tools.bash({ command: 'git reset -q -- a.txt && echo ran-ok' }); return r.output" },
  )
  assert.match(results[0], /Refused: git reset -q/)
  assert.match(results[1], /ran-ok/)
  assert.equal(state, ' M a.txt\n M b.txt\n?? u.txt\n')
})

test('a tree or a git that cannot be found lets the command run', () =>
  run1('git -C $D/missing reset -q; cd /nonexistent-folder; git stash; echo ran-ok', r => assert.match(r, /ran-ok/)))
