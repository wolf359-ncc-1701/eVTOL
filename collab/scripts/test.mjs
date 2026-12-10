import { routerAgents, defaultModelFor } from '../src/runtime/agent-runtime.mjs';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const project = fileURLToPath(new URL('../', import.meta.url));
const testDirectory = path.join(project, 'tests');
const execute = promisify(execFile);
const require = createRequire(new URL('../package.json', import.meta.url));
const releaseFlags = ['ROOM_LIVE_ACCEPTANCE', 'ROOM_LIVE_SMOKE', 'ROOM_LIVE_PDF'];
const router = 'http://127.0.0.1:8045';
const browserCandidates = [
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
];
const bundledPython = path.join(
  homedir(),
  '.cache',
  'codex-runtimes',
  'codex-primary-runtime',
  'dependencies',
  'python',
  process.platform === 'win32' ? 'python.exe' : 'bin/python3',
);

const footerFields = ['tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo'];
const tapFooter = /^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/;

async function outputTap(source, output) {
  const counts = {};
  const lines = createInterface({ input: source, crlfDelay: Infinity });
  for await (const line of lines) {
    const match = tapFooter.exec(line);
    if (match) counts[match[1]] = Number(match[2]);
    if (!output.write(line + '\n')) await once(output, 'drain');
  }
  return counts;
}

export async function runTestFiles(
  files,
  {
    mode = 'offline',
    env = process.env,
    skipPattern,
    output = process.stdout,
    errors = process.stderr,
  } = {},
) {
  if (!files.length) {
    errors.write('No tests were selected.\n');
    return 1;
  }
  const args = ['--test', '--test-concurrency=2', '--test-reporter=tap'];
  if (skipPattern) args.push('--test-skip-pattern=' + skipPattern);
  const child = spawn(process.execPath, [...args, ...files], {
    cwd: project,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let interruption;
  function interrupt(signal) {
    interruption = signal;
    child.kill(signal);
  }
  const int = () => interrupt('SIGINT');
  const term = () => interrupt('SIGTERM');
  process.on('SIGINT', int);
  process.on('SIGTERM', term);
  let code, signal, counts;
  try {
    [[code, signal], counts] = await Promise.all([
      once(child, 'close'),
      outputTap(child.stdout, output),
    ]);
  } catch {
    child.kill();
    errors.write('Could not complete the Node test process.\n');
    return 1;
  } finally {
    process.off('SIGINT', int);
    process.off('SIGTERM', term);
  }
  if (interruption || signal) {
    const stopped = interruption || signal;
    errors.write('Node tests stopped with ' + stopped + '.\n');
    return stopped === 'SIGINT' ? 130 : stopped === 'SIGTERM' ? 143 : 1;
  }
  if (
    code !== 0 ||
    !footerFields.every((field) => Number.isSafeInteger(counts[field])) ||
    !counts.tests ||
    counts.fail ||
    counts.cancelled
  ) {
    errors.write(
      'Node tests failed or did not produce complete TAP counts (exit ' + code + ').\n',
    );
    return code || 1;
  }
  if (mode === 'release' && (counts.skipped || counts.todo)) {
    errors.write('Release verification requires zero skipped and zero TODO tests.\n');
    return 1;
  }
  return 0;
}

async function discoverTests(mode) {
  const files = await readdir(testDirectory, { withFileTypes: true, recursive: true });
  return files
    .filter(
      (file) =>
        file.isFile() &&
        file.name.endsWith('.test.mjs') &&
        (mode === 'release' || !file.name.endsWith('.browser.test.mjs')),
    )
    .map((file) => path.join(file.parentPath, file.name))
    .sort();
}

async function command(file, args) {
  return execute(file, args, { timeout: 15000, maxBuffer: 16384, windowsHide: true });
}

async function pythonFor(variable, modules) {
  const explicit = process.env[variable];
  const candidates = explicit ? [explicit] : [bundledPython, 'python3', 'python', 'py'];
  for (const python of candidates) {
    try {
      const { stdout } = await command(python, [
        '-I',
        '-c',
        'import ' + modules + ',sys;print(sys.executable)',
      ]);
      const executable = stdout.trim();
      if (path.isAbsolute(executable)) return executable;
    } catch {}
  }
  throw Error(
    'Set ' +
      variable +
      ' to a Python executable with ' +
      modules.replaceAll(',', ', ') +
      ' installed.',
  );
}

async function browserForRelease() {
  const requested = process.env.ROOM_PLAYWRIGHT || 'playwright';
  const moduleName = requested.startsWith('.')
    ? path.resolve(project, requested)
    : requested;
  let moduleFile, chromium;
  try {
    moduleFile = require.resolve(moduleName);
    ({ chromium } = require(moduleFile));
  } catch {
    throw Error('Install Playwright or set ROOM_PLAYWRIGHT to its module path.');
  }
  const paths = process.env.ROOM_BROWSER
    ? [path.resolve(process.env.ROOM_BROWSER)]
    : [chromium?.executablePath(), ...browserCandidates].filter(Boolean);
  for (const executablePath of paths) {
    try {
      await access(executablePath);
      const browser = await chromium.launch({
        executablePath,
        headless: true,
        timeout: 15000,
      });
      await browser.close();
      return { ROOM_PLAYWRIGHT: moduleFile, ROOM_BROWSER: executablePath };
    } catch {}
  }
  throw Error(
    'Install Playwright Chromium or set ROOM_BROWSER to a working Chromium executable.',
  );
}

async function routerForRelease() {
  const disabled = await configuredDisabledAgents();
  const enabledRouterAgents = routerAgents.filter((agent) => !disabled.has(agent));
  if (!enabledRouterAgents.length)
    return { COLLAB_DISABLED_AGENTS: [...disabled].join(',') };
  let key = process.env.LOCAL_ROUTER_API_KEY;
  if (!key) {
    try {
      const config = path.join(
        homedir(),
        '.agents',
        'skills',
        'local-router-model',
        'config.local.json',
      );
      key = JSON.parse((await readFile(config, 'utf8')).replace(/^\uFEFF/, '')).api_key;
    } catch {}
  }
  if (typeof key !== 'string' || !key.trim()) {
    throw Error('Set LOCAL_ROUTER_API_KEY or configure the local router skill.');
  }
  try {
    const response = await fetch(router + '/v1/models', {
      headers: { Authorization: 'Bearer ' + key },
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error();
    const modelList = await response.json();
    const ids = new Set(modelList.data.map((item) => item.id));
    if (!enabledRouterAgents.every((agent) => ids.has(defaultModelFor(agent))))
      throw Error();
  } catch {
    throw Error(
      'The local router must list every configured built-in router model: ' +
        enabledRouterAgents.map(defaultModelFor).join(', ') +
        '.',
    );
  }
  return {
    LOCAL_ROUTER_API_KEY: key,
    LOCAL_ROUTER_BASE_URL: router,
    COLLAB_DISABLED_AGENTS: [...disabled].join(','),
  };
}

async function configuredDisabledAgents() {
  if (process.env.COLLAB_DISABLED_AGENTS !== undefined) {
    const names = process.env.COLLAB_DISABLED_AGENTS.split(',').filter(Boolean);
    if (names.some((name) => !/^[-\p{L}\p{N}]{1,48}$/u.test(name)))
      throw Error('Invalid COLLAB_DISABLED_AGENTS value.');
    return new Set(names.map((name) => name.toLowerCase()));
  }
  const directory = process.env.COLLAB_AGENT_DATA || path.join(project, 'data');
  const file = path.join(directory, 'disabled-agents.json');
  try {
    const names = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(names) || names.length > 256) throw Error('Invalid list');
    return new Set(
      names
        .filter((name) => typeof name === 'string' && /^[-\p{L}\p{N}]{1,48}$/u.test(name))
        .map((name) => name.toLowerCase()),
    );
  } catch (error) {
    if (error.code !== 'ENOENT') throw Error('Invalid agent availability configuration.');
    return new Set();
  }
}

async function codexForRelease() {
  try {
    const { trustedCLI } = await import('../src/providers/capabilities.mjs');
    const cli = await trustedCLI(project);
    await command(cli, ['login', 'status']);
  } catch {
    throw Error('A trusted Codex CLI on PATH must have an active login.');
  }
  return {};
}

async function previousRelease() {
  const configured = process.env.ROOM_PREVIOUS_RELEASE_SERVER;
  if (configured) {
    const server = path.resolve(configured);
    try {
      await access(server);
      return { ROOM_PREVIOUS_RELEASE_SERVER: server };
    } catch {}
  }
  throw Error(
    'Set ROOM_PREVIOUS_RELEASE_SERVER to the previous release server entry in a clean checkout.',
  );
}

async function releaseEnvironment() {
  const checks = await Promise.allSettled([
    browserForRelease(),
    routerForRelease(),
    codexForRelease(),
    previousRelease(),
    pythonFor('OPENAI_TEST_PYTHON', 'openai,httpx,pydantic').then((executable) => ({
      OPENAI_TEST_PYTHON: executable,
    })),
    pythonFor('COLLAB_PDF_PYTHON', 'pypdf,reportlab,PIL').then((executable) => ({
      COLLAB_PDF_PYTHON: executable,
    })),
    pythonFor('COLLAB_DOCX_TEST_PYTHON', 'docx,lxml').then((executable) => ({
      COLLAB_DOCX_TEST_PYTHON: executable,
    })),
  ]);
  const failures = checks.filter((check) => check.status === 'rejected');
  if (failures.length)
    throw Error(
      'Release prerequisites failed:\n' +
        failures.map((check) => '  ' + check.reason.message).join('\n'),
    );
  const flags = Object.fromEntries(releaseFlags.map((flag) => [flag, '1']));
  return Object.assign(flags, ...checks.map((check) => check.value));
}

function offlineEnvironment() {
  return {
    ...Object.fromEntries(releaseFlags.map((flag) => [flag, '0'])),
    COLLAB_PDF_PYTHON: project,
    COLLAB_PDFTOTEXT: project,
    COLLAB_DOCX_TEST_PYTHON: project,
    COLLAB_NATIVE_CODEX: '0',
    OPENAI_TEST_PYTHON: '',
    ROOM_PREVIOUS_RELEASE_SERVER: '',
    LOCAL_ROUTER_BASE_URL: 'http://127.0.0.1:1',
    LOCAL_ROUTER_API_KEY: 'fixture-only',
  };
}

async function main(mode) {
  if (!['offline', 'release'].includes(mode))
    throw Error('Usage: node scripts/test.mjs offline|release');
  if (Number(process.versions.node.split('.')[0]) < 24)
    throw Error('Node.js 24 or newer is required.');
  try {
    await command('git', ['--version']);
  } catch {
    throw Error('Git on PATH is required for the repository fixtures.');
  }
  const files = await discoverTests(mode);
  const configuration =
    mode === 'release' ? await releaseEnvironment() : offlineEnvironment();
  const temporary = await mkdtemp(path.join(tmpdir(), 'project-room-tests-'));
  try {
    const env = { ...process.env, ...configuration, COLLAB_DATA: temporary };
    delete env.COLLAB_GITHUB_READ_TOKEN;
    return await runTestFiles(files, {
      mode,
      env,
      skipPattern:
        mode === 'offline'
          ? '^mock model reads the marker from selected PDF bytes$'
          : undefined,
    });
  } finally {
    await rm(temporary, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv[2]);
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 1;
  }
}
