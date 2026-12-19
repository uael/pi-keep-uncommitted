// Refuses a broad git command in a working tree that holds uncommitted changes. Pi emits tool_call for each bash call,
// including the ones that a codemode script makes, so one handler covers both.
import { execFileSync } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, resolve } from 'node:path'
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

const WRAPPERS = new Set(['env', 'command', 'time', 'sudo', 'exec', 'nohup', 'nice', '{', '!', 'if', 'then', 'else', 'do', 'while', 'until'])
// Options of git itself, then of its subcommands, that take the next word as their value.
const GIT_VALUE = new Set(['--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env'])
const VALUE: Record<string, string[]> = {
  restore: ['-s', '--source', '--pathspec-from-file', '--conflict'],
  checkout: ['-b', '-B', '--orphan', '--conflict', '--pathspec-from-file'],
  clean: ['-e', '--exclude'],
}

// The words of each simple command. A redirection is dropped, and so is a comment. Each of `;`, `&&`, `|`, a newline, a
// parenthesis and a backtick ends a command. Quotes and escapes follow the shell.
function commands(text: string): string[][] {
  const out: string[][] = [[]]
  let word: string | null = null
  let quote = ''
  const end = () => (word !== null && out.at(-1)!.push(word), (word = null))
  const cut = () => (end(), out.at(-1)!.length && out.push([]))
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quote) c === quote ? (quote = '') : quote === '"' && c === '\\' && i + 1 < text.length ? (word += text[++i]) : (word += c)
    else if (c === "'" || c === '"') (quote = c), (word ??= '')
    else if (c === '\\') text[i + 1] === '\n' ? i++ : (word = (word ?? '') + (text[++i] ?? ''))
    else if (c === '#' && word === null) { while (i < text.length && text[i] !== '\n') i++; cut() }
    else if (c === '&' && (text[i - 1] === '>' || text[i - 1] === '<' || text[i + 1] === '>')) word = (word ?? '') + c
    else if (/[ \t]/.test(c)) end()
    else if (';&|\n()`'.includes(c)) cut()
    else word = (word ?? '') + c
  }
  end()
  return out.map(words => {
    const kept: string[] = []
    for (let i = 0; i < words.length; i++) {
      if (/^\d*(>>?|<)$/.test(words[i])) i++
      else if (!/^\d*(>>?|<|&>)/.test(words[i])) kept.push(words[i])
    }
    return kept
  })
}

// A path with ~ and $HOME expanded, resolved against the folder, or null when it holds another variable.
function where(base: string | null, path: string | undefined): string | null {
  if (base === null || path === undefined) return null
  const p = path.replace(/^~(?=\/|$)/, homedir()).replace(/\$\{?HOME\}?/g, homedir())
  return p.includes('$') ? null : resolve(base, p)
}

// The options, the other words and the paths after `--` of a subcommand's arguments.
function split(args: string[], values: string[] = []) {
  const flags: string[] = []
  const pos: string[] = []
  const after: string[] = []
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--') { after.push(...args.slice(i + 1)); return { flags, pos, after, dashdash: true } }
    if (args[i].startsWith('-') && args[i].length > 1) { flags.push(args[i]); if (values.includes(args[i])) i++ } else pos.push(args[i])
  }
  return { flags, pos, after, dashdash: false }
}

const has = (flags: string[], long: string, short: string) => flags.some(f => f === long || f.startsWith(long + '=') || (/^-[A-Za-z]+$/.test(f) && f.includes(short)))
const everything = (path: string) => path === '.' || path === './' || path === ':/' || /[*?[]/.test(path)
const aim = (paths: string[]) => paths.length === 0 || paths.some(everything)

// Why the git subcommand is broad, or undefined when it names its files.
function broad(sub: string, args: string[], tree: string): string | undefined {
  const { flags, pos, after, dashdash } = split(args, VALUE[sub])
  const files = [...pos, ...after]
  const pathspecFile = flags.some(f => f.startsWith('--pathspec-from-file'))
  switch (sub) {
    case 'reset': {
      const commit = (rev: string) => { try { execFileSync('git', ['-C', tree, 'rev-parse', '--verify', '--quiet', rev + '^{commit}'], { stdio: 'ignore' }); return true } catch { return false } }
      const paths = pathspecFile ? ['-'] : dashdash ? after : pos.length > 1 ? pos.slice(1) : pos.length === 1 && !commit(pos[0]) ? pos : []
      return aim(paths) ? 'names no path, or all of them' : undefined
    }
    case 'stash':
      return ['list', 'show'].includes(pos[0]) || (pos[0] === 'push' && dashdash && !aim(after)) ? undefined : 'sets aside every change'
    case 'restore':
      return aim(pathspecFile ? ['-'] : files) ? 'names no path, or all of them' : undefined
    case 'checkout':
      if (has(flags, '--force', 'f')) return 'forces the checkout over changes'
      if (flags.some(f => f === '-b' || f === '-B' || f === '--orphan')) return undefined
      return (dashdash ? aim(after) : pos.some(everything)) ? 'names no path, or all of them' : undefined
    case 'switch':
      return has(flags, '--force', 'f') || flags.includes('--discard-changes') ? 'discards changes' : undefined
    case 'clean':
      return has(flags, '--dry-run', 'n') || !aim(pathspecFile ? ['x'] : files) ? undefined : 'removes untracked files'
  }
}

// The first broad invocation that the command text holds, as { text, tree }. A tree that cannot be found is skipped.
function find(text: string, cwd: string | null): { text: string; tree: string } | undefined {
  for (const words of commands(text)) {
    let i = 0
    while (i < words.length && (WRAPPERS.has(words[i]) || /^\w+=/.test(words[i]))) i++
    const head = words[i] && basename(words[i])
    if (head === 'cd') cwd = words[i + 1] === undefined ? homedir() : where(cwd, words[i + 1])
    else if (/^(ba|z|da)?sh$/.test(head ?? '') && /^-[a-z]*c$/.test(words[i + 1] ?? '') && words[i + 2] !== undefined) {
      const inner = find(words[i + 2], cwd)
      if (inner) return inner
    } else if (head === 'git') {
      let tree = cwd
      let j = i + 1
      for (; j < words.length && words[j].startsWith('-'); j++) {
        if (words[j] === '-C') tree = where(tree, words[++j])
        else if (words[j] === '-c' || GIT_VALUE.has(words[j])) j++
      }
      const reason = tree && words[j] && broad(words[j], words.slice(j + 1), tree)
      if (reason) return { text: 'git ' + words.slice(i + 1).join(' ') + ' (' + reason + ')', tree: tree! }
    }
  }
}

// Whether git lists a change in the tree. When git fails, nothing is known and the command runs.
function dirty(tree: string): boolean {
  try { return execFileSync('git', ['--no-optional-locks', '-C', tree, 'status', '--porcelain'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() !== '' } catch { return false }
}

export default function (pi: ExtensionAPI) {
  pi.on('tool_call', (event, ctx) => {
    if (event.toolName !== 'bash') return
    const hit = find(String((event.input as { command?: unknown }).command ?? ''), ctx.cwd)
    if (!hit || !dirty(hit.tree)) return
    return {
      block: true,
      reason: `Refused: ${hit.text} would act on every change in ${hit.tree}, which holds uncommitted changes that may belong to other sessions or the owner. Name the paths of your own edits, such as \`git restore --staged -- <paths>\`. Do not route around this refusal by another command or tool.`,
    }
  })
}
