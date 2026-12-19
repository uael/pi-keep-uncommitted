# pi-keep-uncommitted

A [Pi](https://pi.dev) extension that refuses a broad git command in a working tree that holds uncommitted changes.

Several agent sessions and a person can share one working tree. A `git reset`, `git stash` or `git restore .` by one of them discards or unstages the work of the others. This extension blocks such a command and tells the agent to name the paths of its own edits. A tree with no change passes everything. Other git commands, such as `push`, `commit` and `log`, are never touched.

## Install

```
pi install git:github.com/uael/pi-keep-uncommitted
```

## Use

Nothing to configure. The extension checks each `bash` call, including the calls that a codemode script makes, and finds each git invocation in the command text, behind `;`, `&&`, `|`, `sh -c`, `env` or `sudo`.

A command is refused when it is broad and its tree has changes (`git status --porcelain` is not empty). It is broad when it is one of:

| Command | Broad when |
| --- | --- |
| `git reset` | it names no path, or `.`, `:/` or a glob, after its options: a commit or nothing |
| `git restore`, `git clean` | it names no path, or `.`, `:/` or a glob (`clean -n` passes) |
| `git checkout` | it has `-f`, or its path is `.`, `:/` or a glob |
| `git switch` | it has `-f` or `--discard-changes` |
| `git stash` | it is not `list`, `show` or `push -- <paths>` |

Naming files passes: `git reset -q -- a b`, `git restore --staged a`.

The tree is the `-C <dir>` of the invocation, else the last `cd <dir>` before it in the same command, else the session's folder. `~` and `$HOME` are expanded. When the tree cannot be found, or git fails, the command runs.

The refusal tells the agent to name the paths of its own edits and not to route around it.

## Limits

The command text is read, not run: a path held in a variable other than `HOME`, a script file and `xargs git` are not seen.

## Test

`npm test` runs the real Pi in `--mode rpc` on scratch folders against a fake local provider. It uses no quota.
