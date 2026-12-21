/**
 * detect-stack.mjs — zero-dependency stack and command detection.
 *
 * Why this exists: the pack's policy template hardcodes "pnpm lint" /
 * "pnpm test" and the review skill tells the agent to "run the project's own
 * command". For any project that is not a pnpm repo, both are wrong. Rather
 * than vendoring ESLint/Ruff/P3C (large, version-coupled, and they would
 * override the project's own configuration), we read the manifests that
 * already exist and report the commands the project itself declares.
 *
 * Supported target stacks (explicitly promised by the pack):
 *   - Java: Maven (pom.xml, mvnw) or Gradle (build.gradle[.kts], gradlew)
 *   - JavaScript/TypeScript: npm / pnpm / yarn / bun; React, Vue, Next.js,
 *     Nuxt, Angular, Svelte, Vite; ESLint/Biome/Oxlint; tsc/vue-tsc/svelte-check;
 *     Vitest/Jest/node:test
 *   - Python: pyproject.toml, requirements*.txt, setup.py, setup.cfg, tox.ini,
 *     pytest.ini, Pipfile; uv/poetry/pipenv; Ruff/flake8/pylint/black;
 *     mypy/pyright; pytest
 *   Go and Rust are detected as a bonus, not a support commitment.
 *
 * Contract:
 *   - READ-ONLY. Never installs, never runs a package manager, never writes.
 *   - Prints what it found plus the evidence (file + key). Missing commands
 *     are reported as null, never guessed.
 *   - Deterministic: file order is fixed, output has no timestamps. Commands
 *     that need a wrapper are resolved for the current OS only, because the
 *     policy file is generated on and for this machine.
 *
 * Usage:
 *   node scripts/detect-stack.mjs [--root DIR] [--json] [--help]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

class UsageError extends Error {}

function usage() {
  return `detect-stack.mjs — read-only stack and command detection

Usage:
  node scripts/detect-stack.mjs [--root DIR] [--json] [--help]

Options:
  --root DIR   Project root (default: current working directory)
  --json       Machine-readable output
  --help       Show this help and exit 0

Supported target stacks: Java (Maven/Gradle), JavaScript/TypeScript
(React/Vue and other frameworks), Python (uv/poetry/pipenv, pytest, ruff).
Go and Rust are detected as a bonus.

Exit codes: 0 = detected (even if partial), 2 = usage/IO error.`;
}

function parseArgs(argv) {
  const args = { root: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--root':
        args.root = argv[++i];
        if (!args.root) throw new UsageError('--root requires a value');
        break;
      case '--json':
        args.json = true;
        break;
      case '--help':
      case '-h':
        args.help = true;
        break;
      default:
        if (arg.startsWith('-')) throw new UsageError(`unknown option: ${arg}`);
        throw new UsageError(`unexpected argument: ${arg}`);
    }
  }
  return args;
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readText(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function firstExisting(root, names) {
  for (const name of names) {
    const p = path.join(root, name);
    if (fs.existsSync(p)) return name;
  }
  return null;
}

const NODE_LOCKFILES = ['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'bun.lock'];

/** Split a combined shell command into &&/; segments. */
function commandSegments(command) {
  return String(command)
    .split(/\s*(?:&&|;)\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Return the first segment that matches one of the patterns. */
function matchingSegment(command, patterns) {
  for (const segment of commandSegments(command)) {
    if (patterns.some((re) => re.test(segment))) return segment;
  }
  return null;
}

function detectNode(root, result) {
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    if (fs.existsSync(path.join(root,'tsconfig.json'))) {
      result.languages.push('typescript');
      result.typescript = true;
    }
    return;
  }
  result.languages.push('javascript/typescript');
  const pkg = readJson(pkgPath) || {};
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const deps = {
    ...(pkg.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}),
    ...(pkg.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}),
    ...(pkg.peerDependencies && typeof pkg.peerDependencies === 'object' ? pkg.peerDependencies : {}),
  };
  const hasDep = (name) => Object.prototype.hasOwnProperty.call(deps, name);

  if (hasDep('typescript') || fs.existsSync(path.join(root, 'tsconfig.json'))) {
    result.typescript = true;
  }

  const frameworks = [];
  if (hasDep('react') || hasDep('react-dom')) frameworks.push('react');
  if (hasDep('next')) frameworks.push('nextjs');
  if (hasDep('vue')) frameworks.push('vue');
  if (hasDep('nuxt')) frameworks.push('nuxt');
  if (hasDep('@angular/core')) frameworks.push('angular');
  if (hasDep('svelte')) frameworks.push('svelte');
  if (hasDep('solid-js')) frameworks.push('solid');
  if (hasDep('react-native')) frameworks.push('react-native');
  if (hasDep('vite')) frameworks.push('vite');
  if (hasDep('webpack')) frameworks.push('webpack');
  if (hasDep('@vue/cli-service')) frameworks.push('vue-cli');
  result.frameworks.push(...frameworks.sort(compareStrings));

  const lock = firstExisting(root, NODE_LOCKFILES);
  if (lock === 'pnpm-lock.yaml') result.packageManager = 'pnpm';
  else if (lock === 'yarn.lock') result.packageManager = 'yarn';
  else if (lock === 'bun.lockb' || lock === 'bun.lock') result.packageManager = 'bun';
  else if (lock === 'package-lock.json') result.packageManager = 'npm';
  if (lock) result.lockfiles.push(lock);

  const pick = (...names) => {
    for (const name of names) {
      if (typeof scripts[name] === 'string') return { script: name, command: scripts[name] };
    }
    return null;
  };
  const findInScripts = (patterns) => {
    for (const [name, command] of Object.entries(scripts)) {
      if (typeof command !== 'string') continue;
      const segment = matchingSegment(command, patterns);
      if (segment) return { script: name, command: segment };
    }
    return null;
  };

  const lint =
    pick('lint', 'lint:check', 'eslint', 'biome') ||
    findInScripts([/\beslint\b/, /\bbiome\b/, /\boxlint\b/]);
  const typecheck =
    pick('typecheck', 'type-check', 'tsc') ||
    findInScripts([/\bvue-tsc\b/, /\bsvelte-check\b/, /\btsc\b(?!.*\bbuild\b)/]);
  if (!result.typescript && typecheck && /\b(?:vue-tsc|tsc|svelte-check)\b/.test(typecheck.command)) {
    result.typescript = true;
  }
  const test =
    pick('test', 'test:unit', 'vitest', 'jest') ||
    findInScripts([/\bvitest\b/, /\bjest\b/, /\bnode --test\b/, /\bplaywright test\b/, /\bcypress\b/]);
  const coverage =
    pick('coverage', 'test:coverage', 'test:cov') ||
    findInScripts([/--coverage\b/, /\bc8\b/, /\bnyc\b/]);
  const build =
    pick('build', 'compile') ||
    findInScripts([/\bvite build\b/, /\bnext build\b/, /\bnuxt build\b/, /\btsc\b.*\s-b\b/, /\btsup\b/, /\brollup\b/, /\bwebpack\b/]);
  const docs = pick('docs:generate', 'docs:gen', 'docs') || null;

  for (const [key, entry] of Object.entries({ lint, typecheck, test, coverage, build, docs })) {
    if (entry) {
      const prefix =
        result.packageManager === 'pnpm' ? 'pnpm run'
        : result.packageManager === 'yarn' ? 'yarn'
        : result.packageManager === 'bun' ? 'bun run'
        : result.packageManager === 'npm' ? 'npm run'
        : null;
      result.commands[key] = key === 'docs' && prefix ? `${prefix} ${entry.script}` : entry.command;
      result.evidence.push(`package.json#scripts.${entry.script}`);
    }
  }
}

function pythonDeps(pyprojectText, requirementTexts, setupCfgText) {
  const names = new Set();
  for (const text of requirementTexts) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
      const match = trimmed.match(/^([A-Za-z0-9_.-]+)/);
      if (match) names.add(match[1].toLowerCase());
    }
  }
  for (const line of pyprojectText.split(/\r?\n/)) {
    const trimmed = line.trim();
    const match = trimmed.match(/^([A-Za-z0-9_.-]+)\s*=/);
    if (match) names.add(match[1].toLowerCase());
    for (const quoted of trimmed.matchAll(/["']([A-Za-z0-9_.-]+)[^"']*["']/g)) {
      names.add(quoted[1].toLowerCase());
    }
  }
  for (const line of setupCfgText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('[')) continue;
    if (!trimmed.includes('=') && !trimmed.includes(':')) {
      const match = trimmed.match(/^([A-Za-z0-9_.-]+)/);
      if (match) names.add(match[1].toLowerCase());
    }
  }
  return names;
}

function detectPython(root, result) {
  const pyproject = path.join(root, 'pyproject.toml');
  const requirements = firstExisting(root, [
    'requirements.txt',
    'requirements-dev.txt',
    'requirements/base.txt',
    'requirements/dev.txt',
  ]);
  const setupPy = path.join(root, 'setup.py');
  const setupCfg = path.join(root, 'setup.cfg');
  const toxIni = path.join(root, 'tox.ini');
  const pytestIni = path.join(root, 'pytest.ini');
  const pipfile = path.join(root, 'Pipfile');
  const pipfileLock = path.join(root, 'Pipfile.lock');
  const uvLock = path.join(root, 'uv.lock');
  const poetryLock = path.join(root, 'poetry.lock');
  const pyrightConfig = path.join(root, 'pyrightconfig.json');
  const coverageConfig = path.join(root, '.coveragerc');

  const hasManifest = [
    pyproject,
    requirements ? path.join(root, requirements) : null,
    setupPy,
    setupCfg,
    toxIni,
    pytestIni,
    pipfile,
    uvLock,
    poetryLock,
  ].some((p) => p && fs.existsSync(p));
  if (!hasManifest) return;

  result.languages.push('python');

  const pyprojectText = readText(pyproject);
  const setupCfgText = readText(setupCfg);
  const toxText = readText(toxIni);
  const requirementsText = requirements ? readText(path.join(root, requirements)) : '';
  const setupPyText = readText(setupPy);
  const deps = pythonDeps(pyprojectText, [requirementsText, setupPyText], setupCfgText);

  const lock = firstExisting(root, [
    'uv.lock',
    'poetry.lock',
    'Pipfile.lock',
    ...(requirements ? [requirements] : []),
  ]);
  if (lock) result.lockfiles.push(lock);
  if (fs.existsSync(uvLock)) result.packageManager = result.packageManager || 'uv';
  else if (fs.existsSync(poetryLock) || /\[tool\.poetry\]/.test(pyprojectText)) {
    result.packageManager = result.packageManager || 'poetry';
  } else if (fs.existsSync(pipfileLock) || fs.existsSync(pipfile)) {
    result.packageManager = result.packageManager || 'pipenv';
  }

  const frameworks = [];
  if (deps.has('django')) frameworks.push('django');
  if (deps.has('flask')) frameworks.push('flask');
  if (deps.has('fastapi')) frameworks.push('fastapi');
  if (deps.has('starlette')) frameworks.push('starlette');
  if (deps.has('pytest')) frameworks.push('pytest');
  result.frameworks.push(...frameworks.sort(compareStrings));

  const hasRuff = /\[tool\.ruff/.test(pyprojectText) || deps.has('ruff');
  const hasFlake8 =
    /\[flake8\]/.test(setupCfgText) ||
    /\[flake8\]/.test(toxText) ||
    fs.existsSync(path.join(root, '.flake8')) ||
    deps.has('flake8');
  const hasPylint =
    /\[tool\.pylint\]/.test(pyprojectText) ||
    fs.existsSync(path.join(root, '.pylintrc')) ||
    deps.has('pylint');
  const hasBlack = /\[tool\.black\]/.test(pyprojectText) || deps.has('black');

  if (hasRuff) {
    result.commands.lint = result.commands.lint || 'ruff check .';
    result.evidence.push('pyproject.toml#[tool.ruff]');
  } else if (hasFlake8) {
    result.commands.lint = result.commands.lint || 'flake8';
    result.evidence.push('setup.cfg#[flake8]');
  } else if (hasPylint) {
    result.commands.lint = result.commands.lint || 'pylint .';
    result.evidence.push('pylintrc');
  } else if (hasBlack) {
    result.commands.lint = result.commands.lint || 'black --check .';
    result.evidence.push('pyproject.toml#[tool.black]');
  }

  const hasMypy = /\[tool\.mypy\]/.test(pyprojectText) || /\[mypy\]/.test(setupCfgText) || deps.has('mypy');
  const hasPyright =
    /\[tool\.pyright\]/.test(pyprojectText) ||
    fs.existsSync(pyrightConfig) ||
    deps.has('pyright');
  if (hasMypy) {
    result.commands.typecheck = result.commands.typecheck || 'mypy .';
    result.evidence.push('pyproject.toml#[tool.mypy]');
  } else if (hasPyright) {
    result.commands.typecheck = result.commands.typecheck || 'pyright';
    result.evidence.push('pyrightconfig.json');
  }

  const hasPytest =
    /\[tool\.pytest/.test(pyprojectText) ||
    /\[tool:pytest\]/.test(setupCfgText) ||
    fs.existsSync(pytestIni) ||
    /\[testenv\]/.test(toxText) ||
    deps.has('pytest');
  if (hasPytest) {
    result.commands.test = result.commands.test || 'pytest';
    result.evidence.push('pytest');
  }

  const hasCoverage = /\[tool\.coverage/.test(pyprojectText) || fs.existsSync(coverageConfig) || deps.has('coverage');
  const hasPytestCov = deps.has('pytest-cov');
  if (hasPytest && (hasCoverage || hasPytestCov)) {
    result.commands.coverage = result.commands.coverage || (hasPytestCov ? 'pytest --cov' : 'coverage run -m pytest && coverage report');
    result.evidence.push(hasPytestCov ? 'pytest-cov' : '.coveragerc');
  }

  if (result.packageManager === 'poetry') {
    result.commands.build = result.commands.build || 'poetry build';
    result.evidence.push('poetry');
  } else if (result.packageManager === 'uv') {
    result.commands.build = result.commands.build || 'uv build';
    result.evidence.push('uv.lock');
  } else if (/hatchling/i.test(pyprojectText)) {
    result.commands.build = result.commands.build || 'hatch build';
    result.evidence.push('pyproject.toml#hatchling');
  }
}

function detectJava(root, result) {
  const pom = path.join(root, 'pom.xml');
  const gradle = firstExisting(root, ['build.gradle', 'build.gradle.kts']);
  const mvnWrapper = firstExisting(root, ['mvnw', 'mvnw.cmd']);
  const gradleWrapper = firstExisting(root, ['gradlew', 'gradlew.bat']);
  if (!fs.existsSync(pom) && !gradle) return;
  result.languages.push('java');

  const isWindows = process.platform === 'win32';
  const mvnCommand = mvnWrapper
    ? (isWindows && mvnWrapper.endsWith('.cmd') ? 'mvnw.cmd' : './mvnw')
    : 'mvn';
  const gradleCommand = gradleWrapper
    ? (isWindows && gradleWrapper.endsWith('.bat') ? 'gradlew.bat' : './gradlew')
    : 'gradle';

  const texts = [];
  if (fs.existsSync(pom)) {
    result.packageManager = result.packageManager || 'maven';
    const text = readText(pom);
    texts.push(text);
    if (/pmd|p3c|spotbugs|checkstyle/i.test(text)) {
      result.commands.lint = result.commands.lint || `${mvnCommand} -q verify`;
      result.evidence.push('pom.xml#plugins(lint)');
    }
    result.commands.typecheck = result.commands.typecheck || `${mvnCommand} -q -DskipTests compile`;
    result.commands.test = result.commands.test || `${mvnCommand} -q test`;
    result.commands.build = result.commands.build || `${mvnCommand} -q -DskipTests package`;
    if (/jacoco/i.test(text)) {
      result.commands.coverage = result.commands.coverage || `${mvnCommand} -q test jacoco:report`;
      result.evidence.push('pom.xml#jacoco');
    }
    result.evidence.push(mvnWrapper ? `pom.xml (${mvnWrapper})` : 'pom.xml');
  }
  if (gradle) {
    result.packageManager = result.packageManager || 'gradle';
    const text = readText(path.join(root, gradle));
    texts.push(text);
    if (/checkstyle|spotbugs|pmd/i.test(text)) {
      result.commands.lint = result.commands.lint || `${gradleCommand} check`;
      result.evidence.push(`${gradle}#plugins(lint)`);
    }
    result.commands.typecheck = result.commands.typecheck || `${gradleCommand} classes`;
    result.commands.test = result.commands.test || `${gradleCommand} test`;
    result.commands.build = result.commands.build || `${gradleCommand} build`;
    if (/jacoco/i.test(text)) {
      result.commands.coverage = result.commands.coverage || `${gradleCommand} jacocoTestReport`;
      result.evidence.push(`${gradle}#jacoco`);
    }
    result.evidence.push(gradleWrapper ? `${gradle} (${gradleWrapper})` : gradle);
  }

  const frameworks = [];
  if (texts.some((text) => /spring-boot/i.test(text))) frameworks.push('spring-boot');
  if (texts.some((text) => /quarkus/i.test(text))) frameworks.push('quarkus');
  result.frameworks.push(...frameworks.sort(compareStrings));
}

function detectGo(root, result) {
  const gomod = path.join(root, 'go.mod');
  if (!fs.existsSync(gomod)) return;
  result.languages.push('go');
  result.packageManager = result.packageManager || 'go';
  result.commands.test = result.commands.test || 'go test ./...';
  result.evidence.push('go.mod');
  const hasGolangci = fs.existsSync(path.join(root, '.golangci.yml')) || fs.existsSync(path.join(root, '.golangci.yaml'));
  if (hasGolangci) {
    result.commands.lint = result.commands.lint || 'golangci-lint run';
    result.evidence.push('.golangci.yml');
  }
}

function detectRust(root, result) {
  const cargo = path.join(root, 'Cargo.toml');
  if (!fs.existsSync(cargo)) return;
  result.languages.push('rust');
  result.packageManager = result.packageManager || 'cargo';
  result.commands.test = result.commands.test || 'cargo test';
  result.commands.build = result.commands.build || 'cargo build';
  result.commands.typecheck = result.commands.typecheck || 'cargo check';
  result.evidence.push('Cargo.toml');
}

function detectWorkspaces(root, result) {
  const patterns = [];
  const pkg = readJson(path.join(root, "package.json"));
  if (pkg) {
    if (Array.isArray(pkg.workspaces)) patterns.push(...pkg.workspaces);
    else if (pkg.workspaces && Array.isArray(pkg.workspaces.packages)) patterns.push(...pkg.workspaces.packages);
  }
  const pnpmWorkspace = path.join(root, "pnpm-workspace.yaml");
  if (fs.existsSync(pnpmWorkspace)) {
    const text = readText(pnpmWorkspace);
    const section = text.split(/^packages\s*:/m)[1];
    if (section) {
      for (const line of section.split(/\r?\n/)) {
        if (/^\S/.test(line) && !line.startsWith("-")) break;
        const match = line.match(/^\s*-\s*['"]?([^'"#]+?)['"]?\s*$/);
        if (match) patterns.push(match[1].trim());
      }
    }
  }
  const lerna = readJson(path.join(root, "lerna.json"));
  if (lerna && Array.isArray(lerna.packages)) patterns.push(...lerna.packages);
  if (fs.existsSync(path.join(root, "nx.json"))) result.workspaceTool = "nx";
  else if (fs.existsSync(path.join(root, "turbo.json"))) result.workspaceTool = "turbo";
  else if (fs.existsSync(path.join(root, "lerna.json"))) result.workspaceTool = "lerna";
  result.workspaces = [...new Set(patterns.filter((item) => typeof item === "string" && item.trim()))]
    .map((item) => item.trim())
    .sort(compareStrings);
}

export function detect(root) {
  const result = {
    root,
    languages: [],
    frameworks: [],
    typescript: false,
    packageManager: null,
    workspaces: [],
    workspaceTool: null,
    commands: { lint: null, typecheck: null, test: null, coverage: null, build: null, docs: null },
    lockfiles: [],
    evidence: [],
    notes: [],
  };
  detectNode(root, result);
  detectPython(root, result);
  detectJava(root, result);
  detectGo(root, result);
  detectRust(root, result);
  detectWorkspaces(root, result);

  result.frameworks = [...new Set(result.frameworks)].sort(compareStrings);

  if (result.languages.length === 0) {
    result.notes.push('no recognized manifest found; commands are unknown, not empty');
  }
  if (!result.commands.test) {
    result.notes.push('no test command found; do not assume "no tests" — ask or inspect CI');
  }
  return result;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (err) {
    if (err instanceof UsageError) {
      console.error(`detect-stack: ${err.message}\n`);
      console.error(usage());
      process.exit(2);
    }
    throw err;
  }

  if (options.help) {
    console.log(usage());
    return;
  }

  const root = path.resolve(options.root);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`detect-stack: project root not found: ${root}`);
    process.exit(2);
  }

  const result = detect(root);

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`detect-stack: ${root}`);
    console.log(`  languages: ${result.languages.join(', ') || '(none detected)'}`);
    console.log(`  frameworks: ${result.frameworks.join(', ') || '(none detected)'}`);
    console.log(`  typescript: ${result.typescript ? 'yes' : 'no'}`);
    console.log(`  package manager: ${result.packageManager || '(unknown)'}`);
    console.log(`  lockfiles: ${result.lockfiles.join(', ') || '(none)'}`);
    console.log('  commands:');
    for (const [key, value] of Object.entries(result.commands)) {
      console.log(`    ${key.padEnd(10)} ${value || '(not declared)'}`);
    }
    if (result.evidence.length) console.log(`  evidence: ${result.evidence.join(', ')}`);
    for (const note of result.notes) console.log(`  note: ${note}`);
    console.log('\nUse these values in .super-code/policy.json. Nothing was executed.');
  }
}

const invokedDirectly =
  Boolean(process.argv[1]) && path.basename(process.argv[1]) === 'detect-stack.mjs' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  try {
    main();
  } catch (err) {
    console.error(`detect-stack: unexpected error: ${err && err.stack ? err.stack : err}`);
    process.exit(2);
  }
}