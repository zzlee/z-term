/**
 * Internal daemon, systemd, z-term configuration, and Node/npm keys that should
 * not leak into interactive child shell sessions.
 */
export const STRIPPED_PTY_ENV_KEYS = new Set([
  // systemd user-service internals
  'INVOCATION_ID',
  'JOURNAL_STREAM',
  'MANAGERPID',
  'SYSTEMD_EXEC_PID',
  'MEMORY_PRESSURE_WATCH',
  'MEMORY_PRESSURE_WRITE',
  'RUNTIME_DIRECTORY',
  'STATE_DIRECTORY',
  'CACHE_DIRECTORY',
  'LOGS_DIRECTORY',
  'CONFIGURATION_DIRECTORY',
  'LISTEN_PID',
  'LISTEN_FDS',
  'LISTEN_FDNAMES',
  'NOTIFY_SOCKET',
  'WATCHDOG_PID',
  'WATCHDOG_USEC',

  // z-term configuration & secret tokens
  'ZTERM_DAEMON_SOCK',
  'ZTERM_TOKEN',
  'ZTERM_HOST',
  'ZTERM_PORT',
  'ZTERM_HOME',
  'ZTERM_APP_DIR',
  'ZTERM_BIN_DIR',
  'ZTERM_STATE_DIR',
  'ZTERM_UPLOAD_DIR',
  'ZTERM_NODE_BIN',
  'ZTERM_REPO',
  'ZTERM_REF',
  'ZTERM_NO_SYSTEMD',
  'ZTERM_INSTALL_GUI',
  'ZTERM_DAEMON',
  'ZTERM_TMUX',
  'ZTERM_CWD',
  'ZTERM_NO_START',
  'ZTERM_VERSION',
  'ZTERM_ARCHIVE',
  'ZTERM_LOCAL_DIR',
  'ZTERM_X11_FORWARD',
  'ZTERM_X11_DISPLAY',

  // Node / npm runner variables
  'NODE_ENV',
  'npm_lifecycle_event',
  'npm_execpath',
  'npm_node_execpath',
]);

/**
 * Build a clean environment object for a spawned interactive PTY shell.
 */
export function buildPtyEnv(sessionId, baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of STRIPPED_PTY_ENV_KEYS) {
    delete env[key];
  }
  env.TERM = 'xterm-256color';
  env.COLORTERM = 'truecolor';
  env.LANG = env.LANG || 'en_US.UTF-8';
  env.ZTERM_SESSION = sessionId;
  return env;
}
