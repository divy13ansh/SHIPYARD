import assert from 'node:assert/strict';
import test from 'node:test';
import { envSpecificDetails, renderConfig } from '../config.js';

test('Render runs the selected Python installer before collectstatic exactly once', () => {
  const installCommand = 'pip install -r requirements.txt';
  const cfg = renderConfig({ render: { runtime: 'python', installCommand } });
  const buildCommand = 'python manage.py collectstatic --noinput';
  const startCommand = 'gunicorn oaktrek.wsgi:application';
  const build = `${installCommand} && ${buildCommand}`;
  assert.deepEqual(envSpecificDetails({ runtime: cfg.runtime, cfg, buildCommand, startCommand }), {
    buildCommand: build, startCommand,
  });
  assert.equal(envSpecificDetails({ runtime: cfg.runtime, cfg, buildCommand: build, startCommand }).buildCommand, build);
});
