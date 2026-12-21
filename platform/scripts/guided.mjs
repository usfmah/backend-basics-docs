import { symlinkSync, readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkDirective from 'remark-directive';
import assert from 'node:assert/strict';

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkDirective);
const { lessons } = JSON.parse(readFileSync('../course/curriculum/course-index.json'));
function read(id) {
  const lesson = lessons.find(l => l.id === id);
  const tree = parser.parse(readFileSync('../course/curriculum/' + lesson.contentFile, 'utf8'));
  const pieces = new Map();
  const files = new Map();
  function collect(node) {
    if (node.type === 'containerDirective' && node.name === 'complete-implementation') {
      const { id, file, assembled } = node.attributes;
      const code = node.children.find(c => c.type === 'code').value;
      const result = assembled ? pieces.get(id).join('\n') : code;
      assert.equal(result, code, file);
      files.set(file, result);
      return;
    }
    if (node.type === 'code' && node.meta?.startsWith('part=')) {
      const key = node.meta.slice(5);
      if (!pieces.has(key)) pieces.set(key, []);
      pieces.get(key).push(node.value);
    }
    node.children?.forEach(collect);
  }
  collect(tree);
  return { files, blocks: tree.children.filter(c => c.type === 'code') };
}
function save(path, text) {
  const dest = join(work, path);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text + '\n');
}
function run(bin, args) {
  return execFileSync(bin, args, { cwd: work, timeout: 90000, encoding: 'utf8', stdio: 'pipe' });
}
const work = mkdtempSync(join(tmpdir(), 'guided-labs-'));
try {
  if (process.argv.includes('--nest') || process.argv.includes('--postgres')) {
    const milestones = [
      ['docuflow-bootstrap-health', ['package.json', 'tsconfig.json', 'vitest.config.ts', 'src/health/health.controller.ts', 'src/health/health.module.ts', 'src/app.module.ts', 'src/main.ts'], 'test/health.spec.ts'],
      ['docuflow-modular-architecture', ['src/common/tokens.ts', 'src/app.setup.ts', 'src/main.ts','src/health/health.service.ts', 'src/health/health.controller.ts', 'src/health/health.module.ts', 'test/health.spec.ts'], 'test/helpers/create-test-app.ts', 'test/health.di.spec.ts'],
    ];
    for (const [id, paths, ...assembled] of milestones) {
      const { blocks, files } = read(id);
      const source = blocks.filter(c => !c.meta && ['ts', 'json'].includes(c.lang));
      assert.equal(paths.length, source.length, id);
      paths.forEach((path, i) => save(path, source[i].value));
      assembled.forEach(path => save(path, files.get(path)));
      console.log(run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', ...(id === milestones[1][0] ? ['-D', '@nestjs/testing@^12.0.1'] : [])]));
      console.log(run('npm', ['test']));
    }
    for (const id of ['docuflow-documents-crud','docuflow-pagination-etags-tests']) {
      const { blocks, files } = read(id);
      for (const block of blocks.filter(c => c.lang === 'ts' && !c.meta)) {
        const path = block.value.split('\n')[0].slice(3);
        assert.match(path, /^src\/[a-z.\/-]+\.ts$/);
        save(path, block.value);
      }
      for (const [path, source] of files) save(path, source);
      if (id === 'docuflow-documents-crud') {
        const health = 'test/health.spec.ts';
        const oldTest = readFileSync(join(work, health), 'utf8');
        save(health, oldTest.replace('statusCode: 404', 'status: 404').replace("error: 'Not Found'", "title: 'Not Found'"));
        console.log(run('npm', ['install','--ignore-scripts','--no-audit','--no-fund','class-validator','class-transformer']));
      }
      console.log(run('npm', ['test']));
    }
    if (process.argv.includes('--postgres')) {
      const data = join(work, 'pgdata');
      const ctl = (...args) => run('pg_ctl', ['-D', data, ...args]);
      run('initdb', ['-D', data, '-U', 'student', '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8']);
      ctl('-l', join(work, 'postgres.log'), '-o', `-k ${work} -c listen_addresses=''`, '-w', 'start');
      try {
        // Private Unix socket under the mode-0700 temporary workspace. Never use an inherited database.
        process.env.DATABASE_URL = `postgresql://student@localhost/postgres?host=${encodeURIComponent(work)}`;
        save('explain.sql', read('query-execution-explain-plans').files.get('explain-experiments.sql'));
        const plan = run('psql', ['-X','-h',work,'-U','student','-d','postgres','-v','ON_ERROR_STOP=1','-f','explain.sql']);
        assert.match(plan, /Execution Time/);
        const pg = read('docuflow-postgres-schema-migrations');
        const tx = read('docuflow-transactions-typeorm-tuning');
        const auth = read('docuflow-auth-sessions');
        function assemble(lesson, targets) {
          const blocks = lesson.blocks.filter(c => c.lang === 'ts' && !c.meta);
          assert.equal(targets.length, blocks.length);
          targets.forEach((path, i) => { if (path) save(path, blocks[i].value); });
          for (const [path, source] of lesson.files) save(path, source);
        }
        function migrate(lesson, name) {
          save('migrations/' + name, lesson.blocks.find(c => c.lang === 'sql').value);
          console.log(run(process.execPath, ['scripts/migrate.mjs']));
          assert.match(run(process.execPath, ['scripts/migrate.mjs']), /Applied 0 new/);
        }
        function suite(file) {
          console.log(run('npm', ['run', 'build']));
          console.log(run(process.execPath, ['node_modules/vitest/vitest.mjs', 'run', 'test/' + file]));
        }
        console.log(run('npm', ['install', '--ignore-scripts','--no-audit','--no-fund', 'pg@^8.13.1','@types/pg@^8.11.10','typeorm@^0.3.20']));
        assemble(pg, ['src/database/database.service.ts','src/database/database.module.ts','src/app.module.ts','src/documents/documents.module.ts']);
        migrate(pg, '001_workspaces_and_documents.sql');
        suite('documents-persistence.e2e.spec.ts');
        assemble(tx, [null, 'src/documents/typeorm-comparison/workspace.entity.ts']);
        const repo = 'src/documents/pg-documents.repository.ts';
        const initial = pg.files.get(repo);
        const replacement = tx.blocks.find(c => c.lang === 'ts' && !c.meta).value;
        save(repo, initial.slice(0, initial.indexOf('  async create(')) + replacement + '\n' + initial.slice(initial.indexOf('  async findById(')));
        suite('documents-concurrency.e2e.spec.ts');
        assemble(auth, ['src/db/db.service.ts','src/db/db.module.ts','src/auth/sessions.controller.ts','src/auth/auth.module.ts','src/app.module.ts']);
        migrate(auth, '002_identity_and_sessions.sql');
        suite('auth-sessions.test.ts');
        const rbac = read('docuflow-rbac-tenant-isolation');
        assemble(rbac, ['src/auth/principal.ts','src/auth/auth.module.ts',null,'src/workspaces/workspaces.module.ts']);
        function edit(path, transform) {
          const previous = readFileSync(join(work,path),'utf8');
          const updated = transform(previous);
          assert.notEqual(previous, updated);
          save(path, updated);
        }
        edit('src/documents/documents.controller.ts', source =>
          "import { UseGuards } from '@nestjs/common';\nimport { WorkspaceAccessGuard } from '../auth/workspace-access.guard.js';\n" +
          source.replace('export class DocumentsController', '@UseGuards(WorkspaceAccessGuard)\nexport class DocumentsController'));
        edit('src/documents/documents.module.ts', source =>
          "import { AuthModule } from '../auth/auth.module.js';\n" + source.replace('@Module({', '@Module({\n  imports: [AuthModule],'));
        edit('src/app.module.ts', source =>
          "import { WorkspacesModule } from './workspaces/workspaces.module.js';\n" + source.replace('imports: [', 'imports: [WorkspacesModule, '));
        suite('rbac-isolation.test.ts');
      } finally {
        ctl('-m', 'fast', '-w', 'stop');
      }
    }
  } else {
    const contract = read('docuflow-openapi-integration-journey').files;
    for (const file of ['docs/openapi.yaml', 'scripts/validate-openapi.mjs', 'scripts/verify-intake-journey.mjs']) {
      save(file, contract.get(file));
    }
    symlinkSync(join(process.cwd(), 'node_modules'), join(work, 'node_modules'), 'dir');
    console.log(run(process.execPath, ['scripts/validate-openapi.mjs']));
    run(process.execPath, ['--check', 'scripts/verify-intake-journey.mjs']);
    const schema = JSON.parse(readFileSync(join(work, 'docs/openapi.json')));
    assert.ok(schema.paths['/api/v1/sessions'].delete.responses['204']);
    save('docs/openapi.yaml', contract.get('docs/openapi.yaml').replace('#/components/parameters/WorkspaceId', '#/components/parameters/Missing'));
    assert.throws(() => run(process.execPath, ['scripts/validate-openapi.mjs']), /Broken \$ref/);
    for (const lesson of lessons.filter(l => +l.arcId <= 5 && !l.id.startsWith('docuflow-') && l.id !== 'query-execution-explain-plans')) {
      const { files } = read(lesson.id);
      assert.ok(files.size, lesson.id);
      for (const [file, source] of files) {
        if (file.endsWith('.ts')) continue;
        assert.match(file, /^[a-z0-9.-]+\.mjs$/);
        save(file, source);
        const result = run(process.execPath, [file]);
        console.log(file, result.slice(-130));
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
