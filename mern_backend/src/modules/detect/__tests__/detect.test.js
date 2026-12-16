import test from 'node:test';
import assert from 'node:assert/strict';

// `engine.js` imports nothing but its own rules table — no env.js, no pool, no
// GitHub — which is the whole reason the detection logic lives there and not
// in the route. No boot env is needed to test it.
import { detectStack, listing } from '../engine.js';

/** Builds the `{ name, type }` listing shape the engine takes, from plain names. */
function dir(...names) {
  return names.map((n) => (n.endsWith('/')
    ? { name: n.slice(0, -1), type: 'dir' }
    : { name: n, type: 'file' }));
}

/** A reader backed by a plain object of path → text. */
function reader(fileMap) {
  return async (name) => (name in fileMap ? fileMap[name] : null);
}

function run({ entries, rootEntries, files = {}, rootFilesText = null }) {
  return detectStack({
    entries,
    rootEntries,
    readText: reader(files),
    readRootText: rootFilesText ? reader(rootFilesText) : reader(files),
  });
}

/* --------------------------------------------------------------- listing --- */

test('listing lookups are case-insensitive but return the repository spelling', () => {
  const l = listing(dir('Dockerfile', 'src/', 'README.md'));
  assert.equal(l.find('dockerfile'), 'Dockerfile');
  assert.equal(l.find('DOCKERFILE'), 'Dockerfile');
  assert.equal(l.find('nope'), null);
  assert.equal(l.isDir('src'), true);
  assert.equal(l.isDir('README.md'), false);
  assert.equal(l.firstOf(['missing', 'README.md']), 'README.md');
});

/* ------------------------------------------------------------------ node --- */

test('node: bun lockfile and a build script', async () => {
  const r = await run({
    entries: dir('package.json', 'bun.lock', 'vite.config.ts', 'src/'),
    files: {
      'package.json': JSON.stringify({
        scripts: { build: 'vite build', start: 'vite preview' },
        devDependencies: { vite: '^5.0.0' },
      }),
    },
  });
  assert.equal(r.ecosystem, 'node');
  assert.equal(r.packageManager, 'bun');
  assert.equal(r.framework, 'vite');
  assert.equal(r.frameworkPreset, 'vite');
  assert.equal(r.commands.installCommand, 'bun install');
  assert.equal(r.commands.buildCommand, 'bun run build');
  assert.equal(r.commands.startCommand, 'bun run start');
  assert.equal(r.outputDirectory, 'dist');
  assert.equal(r.detected, true);
});

test('node: pnpm-lock picks pnpm over a stale package-lock', async () => {
  const r = await run({
    entries: dir('package.json', 'pnpm-lock.yaml', 'package-lock.json'),
    files: { 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) },
  });
  assert.equal(r.packageManager, 'pnpm');
  assert.equal(r.commands.installCommand, 'pnpm install');
});

test('node: a corepack packageManager field beats the lockfile', async () => {
  const r = await run({
    entries: dir('package.json', 'package-lock.json'),
    files: { 'package.json': JSON.stringify({ packageManager: 'yarn@4.1.0', scripts: { build: 'tsc' } }) },
  });
  assert.equal(r.packageManager, 'yarn');
  assert.equal(r.commands.buildCommand, 'yarn run build');
});

test('node: a monorepo finds the lockfile at the repository root', async () => {
  const r = await run({
    entries: dir('package.json', 'vite.config.ts'),
    rootEntries: dir('bun.lock', 'package.json', 'apps/', 'turbo.json'),
    files: { 'package.json': JSON.stringify({ scripts: { build: 'vite build' } }) },
  });
  assert.equal(r.packageManager, 'bun');
  assert.ok(r.signals.includes('bun.lock (repo root)'), r.signals.join(', '));
});

test('node: next.js gets no output directory', async () => {
  const r = await run({
    entries: dir('package.json', 'next.config.mjs', 'yarn.lock'),
    files: {
      'package.json': JSON.stringify({ dependencies: { next: '15.0.0' }, scripts: { build: 'next build', start: 'next start' } }),
    },
  });
  assert.equal(r.framework, 'nextjs');
  // Vercel manages .next itself; pinning one breaks the deploy.
  assert.equal(r.outputDirectory, null);
  assert.equal(r.commands.startCommand, 'yarn run start');
});

test('node: sveltekit wins over the vite it depends on', async () => {
  const r = await run({
    entries: dir('package.json', 'svelte.config.js', 'vite.config.js'),
    files: {
      'package.json': JSON.stringify({ devDependencies: { '@sveltejs/kit': '^2.0.0', vite: '^5.0.0' }, scripts: { build: 'vite build' } }),
    },
  });
  assert.equal(r.framework, 'sveltekit');
  assert.equal(r.outputDirectory, 'build');
});

test('node: express with no start script falls back to package.json main', async () => {
  const r = await run({
    entries: dir('package.json', 'server.js', 'package-lock.json'),
    files: { 'package.json': JSON.stringify({ main: 'server.js', dependencies: { express: '^4' } }) },
  });
  assert.equal(r.framework, 'express');
  assert.equal(r.commands.startCommand, 'node server.js');
  assert.equal(r.commands.buildCommand, null);
});

test('node: nest compiles to dist and is started from it', async () => {
  const r = await run({
    entries: dir('package.json', 'nest-cli.json'),
    files: { 'package.json': JSON.stringify({ dependencies: { '@nestjs/core': '^10' }, scripts: { build: 'nest build' } }) },
  });
  assert.equal(r.framework, 'nestjs');
  assert.equal(r.commands.startCommand, 'node dist/main');
});

test('node: a frontend build is not given an invented start command', async () => {
  const r = await run({
    entries: dir('package.json', 'vite.config.ts', 'index.js'),
    files: { 'package.json': JSON.stringify({ devDependencies: { vite: '^5' }, scripts: { build: 'vite build' } }) },
  });
  assert.equal(r.framework, 'vite');
  assert.equal(r.commands.startCommand, null);
});

test('node: a migrate script becomes the pre-deploy command', async () => {
  const r = await run({
    entries: dir('package.json', 'package-lock.json'),
    files: {
      'package.json': JSON.stringify({ scripts: { build: 'tsc', start: 'node dist/i.js', migrate: 'prisma migrate deploy' } }),
    },
  });
  assert.equal(r.commands.preDeployCommand, 'npm run migrate');
});

test('node: no lockfile anywhere defaults to npm and says so', async () => {
  const r = await run({
    entries: dir('package.json'),
    files: { 'package.json': JSON.stringify({ scripts: { start: 'node .' } }) },
  });
  assert.equal(r.packageManager, 'npm');
  assert.ok(r.signals.some((s) => s.includes('defaulting to npm')));
});

test('node: package.json only at the repo root warns about the root directory', async () => {
  const r = await run({
    entries: dir('index.ts', 'handlers/'),
    rootEntries: dir('package.json', 'pnpm-lock.yaml'),
    files: {},
    rootFilesText: { 'package.json': JSON.stringify({ scripts: { build: 'tsc' } }) },
  });
  assert.equal(r.ecosystem, 'node');
  assert.ok(r.warnings.some((w) => w.includes('No package.json in this root directory')));
});

test('node: malformed package.json is reported, not thrown', async () => {
  const r = await run({
    entries: dir('package.json'),
    files: { 'package.json': '{ this is not json' },
  });
  assert.equal(r.detected, false);
  assert.ok(r.warnings.some((w) => w.includes('could not be parsed')));
});

/* ---------------------------------------------------------------- python --- */

test('python: fastapi with main.py', async () => {
  const r = await run({
    entries: dir('requirements.txt', 'main.py'),
    files: { 'requirements.txt': 'fastapi==0.110.0\nuvicorn[standard]==0.29.0\n' },
  });
  assert.equal(r.ecosystem, 'python');
  assert.equal(r.framework, 'fastapi');
  assert.equal(r.commands.installCommand, 'pip install -r requirements.txt');
  assert.equal(r.commands.startCommand, 'uvicorn main:app --host 0.0.0.0 --port $PORT');
  assert.equal(r.confidence, 'high');
});

test('python: uv.lock wins over requirements.txt', async () => {
  const r = await run({
    entries: dir('uv.lock', 'pyproject.toml', 'requirements.txt', 'app.py'),
    files: { 'requirements.txt': 'flask\n', 'pyproject.toml': '[project]\nname="x"\n' },
  });
  assert.equal(r.packageManager, 'uv');
  assert.equal(r.commands.installCommand, 'uv sync --frozen');
});

test('python: django reads its settings module out of manage.py', async () => {
  const r = await run({
    entries: dir('manage.py', 'requirements.txt', 'myshop/'),
    files: {
      'requirements.txt': 'Django==5.0\ndjangorestframework==3.15.2\ngunicorn\n',
      'manage.py': "import os\nos.environ.setdefault('DJANGO_SETTINGS_MODULE', 'myshop.settings')\n",
    },
  });
  assert.equal(r.framework, 'django');
  assert.ok(r.signals.includes('Django REST Framework dependency'));
  assert.equal(r.commands.startCommand, 'gunicorn myshop.wsgi:application --bind 0.0.0.0:$PORT');
  assert.equal(r.commands.preDeployCommand, 'python manage.py migrate --noinput');
  assert.equal(r.commands.buildCommand, 'python manage.py collectstatic --noinput');
});

test('python: django with an unreadable settings module warns instead of guessing', async () => {
  const r = await run({
    entries: dir('manage.py', 'requirements.txt'),
    files: { 'requirements.txt': 'django\n', 'manage.py': 'raise SystemExit\n' },
  });
  assert.equal(r.framework, 'django');
  assert.equal(r.commands.startCommand, null);
  assert.ok(r.warnings.some((w) => w.includes('settings module')));
});

test('python: flask on gunicorn', async () => {
  const r = await run({
    entries: dir('requirements.txt', 'app.py'),
    files: { 'requirements.txt': 'Flask==3.0\ngunicorn==21.2\n' },
  });
  assert.equal(r.framework, 'flask');
  assert.equal(r.commands.startCommand, 'gunicorn app:app --bind 0.0.0.0:$PORT');
});

test('python: poetry', async () => {
  const r = await run({
    entries: dir('poetry.lock', 'pyproject.toml', 'main.py'),
    files: { 'pyproject.toml': '[tool.poetry]\nname="api"\n[tool.poetry.dependencies]\nfastapi="*"\n' },
  });
  assert.equal(r.packageManager, 'poetry');
  assert.equal(r.commands.installCommand, 'poetry install --no-root');
  assert.equal(r.framework, 'fastapi');
});

/* -------------------------------------------------------------- other --- */

test('go: the binary is named from the module path', async () => {
  const r = await run({
    entries: dir('go.mod', 'go.sum', 'main.go'),
    files: { 'go.mod': 'module github.com/acme/billing-api\n\ngo 1.22\n' },
  });
  assert.equal(r.ecosystem, 'go');
  assert.equal(r.commands.buildCommand, 'go build -o billing-api .');
  assert.equal(r.commands.startCommand, './billing-api');
  assert.equal(r.commands.installCommand, null);
  assert.equal(r.runtime, 'go');
});

test('rust: the release binary is named from Cargo.toml', async () => {
  const r = await run({
    entries: dir('Cargo.toml', 'Cargo.lock', 'src/'),
    files: { 'Cargo.toml': '[package]\nname = "edge-router"\nversion = "0.1.0"\n\n[dependencies]\naxum = "0.7"\n' },
  });
  assert.equal(r.ecosystem, 'rust');
  assert.equal(r.commands.startCommand, './target/release/edge-router');
});

test('ruby: a rails layout gets migrate as the pre-deploy step', async () => {
  const r = await run({ entries: dir('Gemfile', 'config.ru', 'app/', 'bin/') });
  assert.equal(r.ecosystem, 'ruby');
  assert.equal(r.framework, 'rails');
  assert.equal(r.commands.preDeployCommand, 'bundle exec rake db:migrate');
  assert.ok(r.commands.startCommand.startsWith('bundle exec rails server'));
});

test('php: laravel is detected from artisan', async () => {
  const r = await run({ entries: dir('composer.json', 'artisan', 'public/') });
  assert.equal(r.ecosystem, 'php');
  assert.equal(r.framework, 'laravel');
  assert.equal(r.runtime, 'docker');
});

test('maven: a glob in the start command is flagged', async () => {
  const r = await run({ entries: dir('pom.xml', 'src/') });
  assert.equal(r.ecosystem, 'maven');
  assert.ok(r.warnings.some((w) => w.includes('glob')));
});

/* ------------------------------------------------------- fallbacks --- */

test('node wins over a Dockerfile but the Dockerfile is still reported', async () => {
  const r = await run({
    entries: dir('package.json', 'Dockerfile', 'package-lock.json'),
    files: { 'package.json': JSON.stringify({ scripts: { start: 'node .' } }) },
  });
  assert.equal(r.ecosystem, 'node');
  assert.equal(r.dockerfile, 'Dockerfile');
});

test('a Dockerfile alone means the image runs it', async () => {
  const r = await run({ entries: dir('Dockerfile', '.dockerignore') });
  assert.equal(r.ecosystem, 'docker');
  assert.equal(r.commands.startCommand, null);
  assert.ok(r.warnings.some((w) => w.includes('ENTRYPOINT')));
});

test('an index.html with no manifest is an already-built site', async () => {
  const r = await run({ entries: dir('index.html', 'style.css', 'assets/') });
  assert.equal(r.ecosystem, 'static');
  assert.equal(r.outputDirectory, '.');
});

test('an empty directory says so', async () => {
  const r = await run({ entries: [] });
  assert.equal(r.detected, false);
  assert.ok(r.warnings.some((w) => w.includes('empty')));
});

test('an unrecognised directory asks the user to check the root directory', async () => {
  const r = await run({ entries: dir('notes.txt', 'diagram.png') });
  assert.equal(r.detected, false);
  assert.equal(r.commands.startCommand, null);
  assert.ok(r.warnings.some((w) => w.includes('No recognised manifest')));
});

test('the file listing is returned and capped', async () => {
  const many = Array.from({ length: 90 }, (_, i) => `f${i}.txt`);
  const r = await run({ entries: dir(...many) });
  assert.equal(r.files.length, 60);
});

/* ------------------------------------------------------- repository reader --- */

// `reader.js` is the half that talks to GitHub. The client is a parameter, so
// the error mapping and the monorepo second-listing are testable with no
// network, no session and no database.
const { inspectRepoDirectory, normalizeRootDir } = await import('../reader.js');

/** A fake GitHub client over `{ 'path/to/dir': [entries], 'path/to/file': 'text' }`. */
function fakeClient(tree) {
  const calls = [];
  const notFound = () => {
    const e = new Error('GitHub resource not found');
    e.status = 404; e.code = 'REPO_NOT_FOUND';
    return e;
  };
  return {
    calls,
    contents: async (_t, _o, _r, dir) => {
      calls.push(`list:${dir}`);
      const key = dir === '' ? '.' : dir;
      if (!(key in tree)) throw notFound();
      return tree[key];
    },
    readFile: async (_t, _o, _r, path) => {
      calls.push(`read:${path}`);
      return typeof tree[path] === 'string' ? tree[path] : null;
    },
  };
}

const REPO = { token: 't', owner: 'acme', repo: 'web', fullName: 'acme/web', branch: 'main' };

test('normalizeRootDir reduces every spelling of "the repo root" to an empty string', () => {
  for (const input of ['', '.', '/', './', '  .  ', '///', './/']) {
    assert.equal(normalizeRootDir(input), '', `for ${JSON.stringify(input)}`);
  }
  assert.equal(normalizeRootDir('/apps/web/'), 'apps/web');
  assert.equal(normalizeRootDir('./services/api'), 'services/api');
});

test('reader: a subdirectory also lists the repo root, finding the monorepo lockfile', async () => {
  const client = fakeClient({
    '.': dir('bun.lock', 'package.json', 'apps/'),
    'apps/web': dir('package.json', 'vite.config.ts'),
    'apps/web/package.json': JSON.stringify({ scripts: { build: 'vite build' } }),
  });
  const d = await inspectRepoDirectory({ ...REPO, rootDirectory: 'apps/web', client });
  assert.equal(d.packageManager, 'bun');
  assert.equal(d.commands.buildCommand, 'bun run build');
  // The service directory is read first, then the root — and the manifest is
  // read at its full path, not at the repository root.
  assert.deepEqual(client.calls.slice(0, 2), ['list:apps/web', 'list:']);
  assert.ok(client.calls.includes('read:apps/web/package.json'), client.calls.join(', '));
});

test('reader: at the repo root the listing is fetched once', async () => {
  const client = fakeClient({
    '.': dir('package.json', 'package-lock.json'),
    'package.json': JSON.stringify({ scripts: { start: 'node .' } }),
  });
  const d = await inspectRepoDirectory({ ...REPO, rootDirectory: '', client });
  assert.equal(d.ecosystem, 'node');
  assert.equal(client.calls.filter((c) => c.startsWith('list:')).length, 1);
});

test('reader: a missing subdirectory is ROOT_DIRECTORY_NOT_FOUND, naming the branch', async () => {
  const client = fakeClient({ '.': dir('package.json') });
  await assert.rejects(
    () => inspectRepoDirectory({ ...REPO, rootDirectory: 'apps/nope', client }),
    (e) => {
      assert.equal(e.code, 'ROOT_DIRECTORY_NOT_FOUND');
      assert.equal(e.status, 404);
      assert.match(e.message, /apps\/nope.*main.*acme\/web/);
      return true;
    },
  );
});

test('reader: a 404 at the repo root means the branch is wrong, not the path', async () => {
  const client = fakeClient({});
  await assert.rejects(
    () => inspectRepoDirectory({ ...REPO, rootDirectory: '', client }),
    (e) => e.code === 'BRANCH_NOT_FOUND' && e.status === 404,
  );
});

test('reader: a root directory pointing at a file is rejected as such', async () => {
  const client = fakeClient({ '.': dir('README.md'), 'README.md': '# hi' });
  await assert.rejects(
    () => inspectRepoDirectory({ ...REPO, rootDirectory: 'README.md', client }),
    (e) => e.code === 'ROOT_DIRECTORY_NOT_A_DIRECTORY' && e.status === 400,
  );
});

test('reader: a failed root listing degrades instead of failing the request', async () => {
  const client = fakeClient({
    'services/api': dir('package.json', 'index.js'),
    'services/api/package.json': JSON.stringify({ main: 'index.js' }),
    // '.' is absent, so the second listing 404s.
  });
  const d = await inspectRepoDirectory({ ...REPO, rootDirectory: 'services/api', client });
  assert.equal(d.ecosystem, 'node');
  assert.equal(d.packageManager, 'npm');
  assert.equal(d.commands.startCommand, 'node index.js');
});

test('reader: a non-404 failure is propagated, not swallowed as "not found"', async () => {
  const boom = { contents: async () => { const e = new Error('rate limited'); e.status = 429; e.code = 'GITHUB_RATE_LIMITED'; throw e; }, readFile: async () => null };
  await assert.rejects(
    () => inspectRepoDirectory({ ...REPO, rootDirectory: 'apps/web', client: boom }),
    (e) => e.code === 'GITHUB_RATE_LIMITED' && e.status === 429,
  );
});
