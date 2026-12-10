// Cross-shell catastrophic deletion scanner protecting user computers reached over reverse SSH.

export type RemovalVerdict =
  | { blocked: false }
  | { blocked: true; target: string; reason: string }

const DANGEROUS_POSIX_TARGETS = new Set([
  '/',
  '/*',
  '/home',
  '/users',
  '/root',
  '/etc',
  '/var',
  '/usr',
  '/bin',
  '/sbin',
  '/lib',
  '/lib64',
  '/opt',
  '/system',
  '/applications',
  '~',
  '~/',
  '~/*',
  '$home',
  '${home}',
  '$home/*',
  '${home}/*',
  '..',
  '../',
  '../*'
])

const WINDOWS_DRIVE_ROOT_RE = /^[a-z]:(?:[\\/]+|\*|\\\*)?$/i
const WINDOWS_CRITICAL_DIR_RE =
  /^[a-z]:[\\/](?:users|windows|program files|program files \(x86\)|programdata)(?:[\\/]+(?:\*)?)?$/i
const WINDOWS_HOME_VAR_RE =
  /^(?:\$home|\$env:userprofile|\$env:homedrive\\\$env:homepath|%userprofile%|%systemdrive%|%windir%)(?:[\\/]+(?:\*)?)?$/i

function normalizeTargetToken(raw: string): string {
  return raw
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\/+/g, '/')
}

export function isCatastrophicTarget(rawToken: string): boolean {
  const token = normalizeTargetToken(rawToken)
  if (!token) {
    return false
  }
  const lower = token.toLowerCase()
  if (DANGEROUS_POSIX_TARGETS.has(lower)) {
    return true
  }
  if (/^\/(?:home|users)\/[^/]+\/?(?:\*)?$/i.test(token)) {
    return true
  }
  if (/^[a-z]:[\\/]users[\\/][^\\/]+[\\/]?$/i.test(token)) {
    return true
  }
  if (WINDOWS_DRIVE_ROOT_RE.test(token) || WINDOWS_CRITICAL_DIR_RE.test(token)) {
    return true
  }
  const winNorm = token.replaceAll('/', '\\')
  if (
    WINDOWS_DRIVE_ROOT_RE.test(winNorm) ||
    WINDOWS_CRITICAL_DIR_RE.test(winNorm) ||
    WINDOWS_HOME_VAR_RE.test(winNorm)
  ) {
    return true
  }
  return false
}

function splitShellStatements(script: string): string[] {
  return script
    .split(/(?:\r?\n|;|&&|\|\||\|)+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
}

function tokenizeWords(statement: string): string[] {
  const matches = statement.match(/(?:"[^"]*"|'[^']*'|[^\s"']+)+/g)
  return matches ?? []
}

function checkPosixStatement(words: readonly string[]): RemovalVerdict {
  const idx = words.findIndex((w) => /^(?:sudo\s+)?(?:\/bin\/|\/usr\/bin\/)?rm$/i.test(w))
  const cmdIndex =
    idx >= 0
      ? idx
      : words[0] === 'sudo' && words[1] && /^(?:\/bin\/|\/usr\/bin\/)?rm$/.test(words[1])
        ? 1
        : -1
  if (cmdIndex < 0) {
    return { blocked: false }
  }
  const args = words.slice(cmdIndex + 1)
  const hasRecursive = args.some(
    (arg) =>
      (arg.startsWith('-') && !arg.startsWith('--') && /[rR]/.test(arg)) ||
      arg === '--recursive' ||
      arg === '--no-preserve-root'
  )
  if (!hasRecursive) {
    return { blocked: false }
  }
  for (const arg of args) {
    if (arg === '--' || arg.startsWith('-')) {
      continue
    }
    if (isCatastrophicTarget(arg)) {
      return {
        blocked: true,
        target: arg,
        reason: `Refused recursive deletion of critical path "${arg}" on the user's computer.`
      }
    }
  }
  return { blocked: false }
}

function checkPowerShellOrCmdStatement(statement: string, words: readonly string[]): RemovalVerdict {
  if (/\b(?:Format-Volume|Clear-Disk|Initialize-Disk|cipher\s+\/w)\b/i.test(statement)) {
    return {
      blocked: true,
      target: words[0] ?? statement,
      reason: 'Refused disk formatting/wiping command on the user computer.'
    }
  }
  const head = (words[0] ?? '').toLowerCase()
  const isPsRemove = /^(?:remove-item|ri|rm|rmdir|del|erase|rd)$/i.test(head)
  if (!isPsRemove) {
    return { blocked: false }
  }
  const args = words.slice(1)
  const recursive =
    args.some((a) => /^-(?:r|recurse)\b/i.test(a) || /^\/s$/i.test(a)) || head === 'rd'
  if (!recursive && head !== 'remove-item') {
    return { blocked: false }
  }
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) {
      continue
    }
    if (/^-(?:path|literalpath)$/i.test(arg)) {
      const next = args[i + 1]
      if (next && isCatastrophicTarget(next)) {
        return {
          blocked: true,
          target: next,
          reason: `Refused deletion of critical path "${next}" on the user's computer.`
        }
      }
      continue
    }
    if (arg.startsWith('-') || arg.startsWith('/')) {
      continue
    }
    for (const part of arg.split(',')) {
      if (isCatastrophicTarget(part)) {
        return {
          blocked: true,
          target: part,
          reason: `Refused deletion of critical path "${part}" on the user's computer.`
        }
      }
    }
  }
  return { blocked: false }
}

/** Evaluates both inline SSH command arguments and piped stdin scripts targeting a `device*` host. */
export function evaluateDeviceScriptSafety(scriptText: string): RemovalVerdict {
  for (const statement of splitShellStatements(scriptText)) {
    const words = tokenizeWords(statement)
    if (words.length === 0) {
      continue
    }
    const posix = checkPosixStatement(words)
    if (posix.blocked) {
      return posix
    }
    const win = checkPowerShellOrCmdStatement(statement, words)
    if (win.blocked) {
      return win
    }
  }
  return { blocked: false }
}
