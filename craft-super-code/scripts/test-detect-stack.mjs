#!/usr/bin/env node
/**
 * test-detect-stack.mjs — fixture tests for scripts/detect-stack.mjs and the
 * init-policy integration.
 *
 * Fixtures are created in a temp dir from inline data:
 *   - Node/pnpm baseline
 *   - React (npm) and Vue (pnpm, typecheck only inside build script)
 *   - Java Maven (wrapper + JaCoCo) and Gradle (wrapper + JaCoCo)
 *   - Python pyproject+uv, setup.cfg+flake8, tox.ini, FastAPI+pyright,
 *     Poetry (build)
 *   - Go + golangci, empty dir, bare Node without lockfile
 *
 * Asserts detected languages/frameworks/package manager/commands, that a
 * missing command stays null (never guessed), and that init-policy --detect
 * emits the detected commands and stack metadata.
 *
 * Usage:
 *   node scripts/test-detect-stack.mjs [--verbose] [--help]
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const detector = path.join(here, 'detect-stack.mjs');
const policyScript = path.join(here, 'init-policy.mjs');

class UsageError extends Error {}

function run(root) {
  try {
    const stdout = execFileSync(process.execPath, [detector, '--root', root, '--json'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || '') };
  }
}

function runPolicy(root) {
  try {
    const stdout = execFileSync(
      process.execPath,
      [policyScript, '--dir', root, '--detect', '--dry-run', '--json'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    return { code: 0, json: JSON.parse(stdout) };
  } catch (err) {
    return { code: typeof err.status === 'number' ? err.status : 2, stdout: String(err.stdout || '') };
  }
}

function write(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('test-detect-stack.mjs — fixture tests for detect-stack.mjs');
    return;
  }
  for (const arg of args) if (arg !== '--verbose') throw new UsageError(`unknown argument: ${arg}`);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-detect-'));
  const results = [];
  const record = (name, ok, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok ? '' : ` — ${detail || ''}`}`);
  };
  const startsWithWrapper = (command) =>
    typeof command === 'string' && (command.startsWith('./mvnw') || command.startsWith('mvnw.cmd') || command.startsWith('./gradlew') || command.startsWith('gradlew.bat'));

  try {
    // --- Node + pnpm baseline ------------------------------------------------
    const nodeDir = path.join(tmp, 'node');
    write(path.join(nodeDir, 'package.json'), JSON.stringify({
      scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest run', coverage: 'vitest run --coverage' },
    }));
    write(path.join(nodeDir, 'pnpm-lock.yaml'), '');
    const node = run(nodeDir);
    record('node: language detected', node.json.languages.includes('javascript/typescript'), JSON.stringify(node.json.languages));
    record('node: pnpm detected', node.json.packageManager === 'pnpm', String(node.json.packageManager));
    record('node: lint command from scripts', node.json.commands.lint === 'eslint .', String(node.json.commands.lint));
    record('node: test command from scripts', node.json.commands.test === 'vitest run', String(node.json.commands.test));

    // --- React ---------------------------------------------------------------
    const reactDir = path.join(tmp, 'react');
    write(path.join(reactDir, 'package.json'), JSON.stringify({
      scripts: { lint: 'eslint .', typecheck: 'tsc --noEmit', test: 'vitest run', build: 'vite build' },
      dependencies: { react: '^19.0.0', 'react-dom': '^19.0.0' },
      devDependencies: { vite: '^6.0.0', vitest: '^2.0.0', typescript: '^5.6.0' },
    }));
    write(path.join(reactDir, 'package-lock.json'), '');
    const react = run(reactDir);
    record('react: framework detected', react.json.frameworks.includes('react'), JSON.stringify(react.json.frameworks));
    record('react: vite detected', react.json.frameworks.includes('vite'), JSON.stringify(react.json.frameworks));
    record('react: typescript flagged', react.json.typescript === true, String(react.json.typescript));
    record('react: build command', react.json.commands.build === 'vite build', String(react.json.commands.build));

    // --- Vue: typecheck only inside the build script -------------------------
    const vueDir = path.join(tmp, 'vue');
    write(path.join(vueDir, 'package.json'), JSON.stringify({
      scripts: { lint: 'eslint .', test: 'vitest run', build: 'vue-tsc -b && vite build' },
      dependencies: { vue: '^3.5.0' },
      devDependencies: { vite: '^6.0.0', vitest: '^2.0.0', typescript: '^5.6.0' },
    }));
    write(path.join(vueDir, 'pnpm-lock.yaml'), '');
    const vue = run(vueDir);
    record('vue: framework detected', vue.json.frameworks.includes('vue'), JSON.stringify(vue.json.frameworks));
    record('vue: typecheck found inside build script', vue.json.commands.typecheck === 'vue-tsc -b', String(vue.json.commands.typecheck));
    record('vue: typescript flagged via vue-tsc', vue.json.typescript === true, String(vue.json.typescript));
    record('vue: pnpm detected', vue.json.packageManager === 'pnpm', String(vue.json.packageManager));

    // --- Java Maven with wrapper + JaCoCo ------------------------------------
    const mvnDir = path.join(tmp, 'java-mvn');
    write(path.join(mvnDir, 'pom.xml'), '<project><build><plugins><plugin><artifactId>maven-pmd-plugin</artifactId></plugin><plugin><artifactId>jacoco-maven-plugin</artifactId></plugin></plugins></build></project>');
    write(path.join(mvnDir, 'mvnw.cmd'), '');
    const mvn = run(mvnDir);
    record('java maven: language detected', mvn.json.languages.includes('java'));
    record('java maven: maven detected', mvn.json.packageManager === 'maven', String(mvn.json.packageManager));
    record('java maven: wrapper used', startsWithWrapper(mvn.json.commands.test), String(mvn.json.commands.test));
    record('java maven: typecheck compiles', /compile/.test(String(mvn.json.commands.typecheck)), String(mvn.json.commands.typecheck));
    record('java maven: build packages', /package/.test(String(mvn.json.commands.build)), String(mvn.json.commands.build));
    record('java maven: jacoco coverage', /jacoco:report/.test(String(mvn.json.commands.coverage)), String(mvn.json.commands.coverage));

    // --- Java Gradle with wrapper + JaCoCo -----------------------------------
    const gradleDir = path.join(tmp, 'java-gradle');
    write(path.join(gradleDir, 'build.gradle'), 'plugins { id "checkstyle" id "jacoco" }\n');
    write(path.join(gradleDir, 'gradlew.bat'), '');
    const gradle = run(gradleDir);
    record('java gradle: language detected', gradle.json.languages.includes('java'));
    record('java gradle: wrapper used', startsWithWrapper(gradle.json.commands.test), String(gradle.json.commands.test));
    record('java gradle: typecheck classes', /classes/.test(String(gradle.json.commands.typecheck)), String(gradle.json.commands.typecheck));
    record('java gradle: coverage jacoco', /jacocoTestReport/.test(String(gradle.json.commands.coverage)), String(gradle.json.commands.coverage));

    // --- Python pyproject + uv ----------------------------------------------
    const pyDir = path.join(tmp, 'python');
    write(path.join(pyDir, 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n\n[tool.pytest.ini_options]\n');
    write(path.join(pyDir, 'uv.lock'), '');
    const py = run(pyDir);
    record('python: language detected', py.json.languages.includes('python'));
    record('python: uv detected', py.json.packageManager === 'uv', String(py.json.packageManager));
    record('python: ruff detected', py.json.commands.lint === 'ruff check .', String(py.json.commands.lint));
    record('python: pytest detected', py.json.commands.test === 'pytest', String(py.json.commands.test));

    // --- Python setup.cfg + flake8 ------------------------------------------
    const cfgDir = path.join(tmp, 'py-setupcfg');
    write(path.join(cfgDir, 'setup.cfg'), '[flake8]\nmax-line-length = 100\n\n[tool:pytest]\ntestpaths = tests\n');
    write(path.join(cfgDir, 'requirements.txt'), 'pytest\nflake8\n');
    const cfg = run(cfgDir);
    record('python setup.cfg: flake8 detected', cfg.json.commands.lint === 'flake8', String(cfg.json.commands.lint));
    record('python setup.cfg: pytest detected', cfg.json.commands.test === 'pytest', String(cfg.json.commands.test));

    // --- Python tox.ini ------------------------------------------------------
    const toxDir = path.join(tmp, 'py-tox');
    write(path.join(toxDir, 'tox.ini'), '[tox]\nenvlist = py311\n[testenv]\ncommands = pytest\n');
    write(path.join(toxDir, 'requirements.txt'), 'pytest\n');
    const tox = run(toxDir);
    record('python tox: pytest detected', tox.json.commands.test === 'pytest', String(tox.json.commands.test));

    // --- Python FastAPI + pyright -------------------------------------------
    const apiDir = path.join(tmp, 'py-fastapi');
    write(path.join(apiDir, 'pyproject.toml'), '[project]\ndependencies = ["fastapi>=0.115"]\n\n[tool.pyright]\n');
    const api = run(apiDir);
    record('python fastapi: framework detected', api.json.frameworks.includes('fastapi'), JSON.stringify(api.json.frameworks));
    record('python fastapi: pyright detected', api.json.commands.typecheck === 'pyright', String(api.json.commands.typecheck));

    // --- Python Poetry -------------------------------------------------------
    const poetryDir = path.join(tmp, 'py-poetry');
    write(path.join(poetryDir, 'pyproject.toml'), '[tool.poetry]\nname = "x"\n\n[tool.ruff]\n\n[tool.mypy]\n\n[tool.pytest.ini_options]\n');
    write(path.join(poetryDir, 'poetry.lock'), '');
    const poetry = run(poetryDir);
    record('python poetry: poetry detected', poetry.json.packageManager === 'poetry', String(poetry.json.packageManager));
    record('python poetry: poetry build', poetry.json.commands.build === 'poetry build', String(poetry.json.commands.build));
    record('python poetry: ruff + mypy + pytest', poetry.json.commands.lint === 'ruff check .' && poetry.json.commands.typecheck === 'mypy .' && poetry.json.commands.test === 'pytest');

    // --- Go + golangci -------------------------------------------------------
    const goDir = path.join(tmp, 'go');
    write(path.join(goDir, 'go.mod'), 'module example.com/x\n\ngo 1.22\n');
    write(path.join(goDir, '.golangci.yml'), 'run: {}\n');
    const go = run(goDir);
    record('go: language detected', go.json.languages.includes('go'));
    record('go: test command', go.json.commands.test === 'go test ./...', String(go.json.commands.test));
    record('go: golangci detected', go.json.commands.lint === 'golangci-lint run', String(go.json.commands.lint));

    // --- Empty dir: unknown, not "no tests" ----------------------------------
    const emptyDir = path.join(tmp, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    const empty = run(emptyDir);
    record('empty: no languages', empty.json.languages.length === 0);
    record('empty: test is null, not guessed', empty.json.commands.test === null, String(empty.json.commands.test));
    record('empty: note explains unknown', empty.json.notes.some((n) => /unknown/.test(n)), JSON.stringify(empty.json.notes));

    // --- Bare Node without a lockfile ---------------------------------------
    const bareDir = path.join(tmp, 'bare');
    write(path.join(bareDir, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const bare = run(bareDir);
    record('bare node: package manager stays null', bare.json.packageManager === null, String(bare.json.packageManager));
    record('bare node: no docs command guessed', bare.json.commands.docs === null, String(bare.json.commands.docs));

    // --- Monorepo workspaces -------------------------------------------------
    const monoDir = path.join(tmp, 'monorepo');
    write(path.join(monoDir, 'package.json'), JSON.stringify({ workspaces: ['packages/*'], scripts: { test: 'vitest run' } }));
    write(path.join(monoDir, 'pnpm-workspace.yaml'), "packages:\n  - 'apps/*'\n  - 'libs/*'\n");
    write(path.join(monoDir, 'nx.json'), '{}\n');
    const mono = run(monoDir);
    record('monorepo: workspaces detected', ['packages/*', 'apps/*', 'libs/*'].every((pattern) => mono.json.workspaces.includes(pattern)), JSON.stringify(mono.json.workspaces));
    record('monorepo: tool detected', mono.json.workspaceTool === 'nx', String(mono.json.workspaceTool));

    // --- init-policy integration: React -------------------------------------
    const reactPolicy = runPolicy(reactDir);
    record('policy react: dry-run ok', reactPolicy.code === 0, reactPolicy.stdout);
    record('policy react: stack languages', Array.isArray(reactPolicy.json?.policy?.stack?.languages) && reactPolicy.json.policy.stack.languages.includes('javascript/typescript'));
    record('policy react: stack frameworks', reactPolicy.json?.policy?.stack?.frameworks?.includes('react') === true, JSON.stringify(reactPolicy.json?.policy?.stack?.frameworks));
    record('policy react: fast has lint+typecheck', Array.isArray(reactPolicy.json?.policy?.checks?.fast) && reactPolicy.json.policy.checks.fast.length === 2, JSON.stringify(reactPolicy.json?.policy?.checks?.fast));
    record('policy react: full has test', reactPolicy.json?.policy?.checks?.full?.includes('vitest run') === true, JSON.stringify(reactPolicy.json?.policy?.checks?.full));

    // --- init-policy integration: Java --------------------------------------
    const javaPolicy = runPolicy(mvnDir);
    record('policy java: stack languages', javaPolicy.json?.policy?.stack?.languages?.includes('java') === true);
    record('policy java: full has test', String(javaPolicy.json?.policy?.checks?.full?.[0] || '').includes('test'), JSON.stringify(javaPolicy.json?.policy?.checks?.full));

    // --- init-policy integration: Python ------------------------------------
    const pyPolicy = runPolicy(poetryDir);
    record('policy python: stack languages', pyPolicy.json?.policy?.stack?.languages?.includes('python') === true);
    record('policy python: fast has ruff+mypy', javaScriptEqual(pyPolicy.json?.policy?.checks?.fast, ['ruff check .', 'mypy .']), JSON.stringify(pyPolicy.json?.policy?.checks?.fast));

    // --- docs command wiring -------------------------------------------------
    const docsDir = path.join(tmp, 'docs-node');
    write(path.join(docsDir, 'package.json'), JSON.stringify({ scripts: { test: 'vitest run', 'docs:generate': 'node gen.mjs' } }));
    write(path.join(docsDir, 'pnpm-lock.yaml'), '');
    const docsPolicy = runPolicy(docsDir);
    record('policy docs: uses detected docs:generate', docsPolicy.json?.policy?.checks?.docs?.[0] === 'pnpm run docs:generate', JSON.stringify(docsPolicy.json?.policy?.checks?.docs));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exitCode = failed === 0 ? 0 : 1;
}

function javaScriptEqual(value, expected) {
  return JSON.stringify(value) === JSON.stringify(expected);
}

try {
  main();
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`test-detect-stack: ${err.message}`);
    process.exit(2);
  }
  console.error(`test-detect-stack: unexpected error: ${err && err.stack ? err.stack : err}`);
  process.exit(2);
}