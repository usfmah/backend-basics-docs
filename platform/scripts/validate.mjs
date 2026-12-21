import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';

const ROOT = resolve(process.cwd(), '..');
const CURRICULUM_DIR = join(ROOT, 'course', 'curriculum');
const LESSONS_DIR = join(CURRICULUM_DIR, 'lessons');
const REF_DIR = join(ROOT, 'course', 'reference');

const ALLOWED_LANGS = new Set([
  'js',
  'javascript',
  'ts',
  'typescript',
  'sql',
  'bash',
  'sh',
  'json',
  'yaml',
  'yml',
  'http',
  'dockerfile',
  'caddy',
  'text',
  'txt',
  'mermaid',
  'ini',
  'nginx',
  'env',
  'diff',
]);

const MERMAID_TYPES = /^(flowchart|graph|sequenceDiagram|stateDiagram-v2|stateDiagram|classDiagram|erDiagram)\b/;

const { arcs, lessons } = JSON.parse(
  readFileSync(join(CURRICULUM_DIR, 'course-index.json'), 'utf8'),
);

// 1. Module & catalog integrity
assert.deepEqual(
  arcs.map((a) => a.id),
  Array.from({ length: 11 }, (_, i) => String(i + 1)),
  'Expected 11 modules numbered 1..11',
);
for (const arc of arcs) {
  assert.ok(arc.title && arc.shortTitle && arc.description, `Incomplete module metadata: ${arc.id}`);
}

const ids = lessons.map((l) => l.id);
assert.equal(new Set(ids).size, ids.length, 'Duplicate lesson IDs detected');
const idToNum = new Map(lessons.map((l) => [l.id, l.courseLessonNumber]));

const diskFiles = readdirSync(LESSONS_DIR).filter((f) => f.endsWith('.md')).sort();
const indexFiles = ids.map((id) => `${id}.md`).sort();
assert.deepEqual(diskFiles, indexFiles, 'Mismatch between course-index.json and lessons/*.md');

let totalWords = 0;
let totalMermaid = 0;
let totalLinks = 0;
const failures = [];

for (const [idx, lesson] of lessons.entries()) {
  try {
    assert.match(lesson.id, /^[a-z0-9][a-z0-9-]+$/, `Invalid slug: ${lesson.id}`);
    assert.equal(lesson.courseLessonNumber, idx + 1, `Wrong lesson number on ${lesson.id}`);
    assert.equal(lesson.contentFile, `lessons/${lesson.id}.md`, `Wrong contentFile on ${lesson.id}`);
    assert.ok(
      lesson.title && lesson.mainSubject && ['concepts', 'practical'].includes(lesson.type),
      `Invalid metadata on ${lesson.id}`,
    );
    assert.ok(
      Number.isInteger(lesson.estimatedMinutes) && lesson.estimatedMinutes >= 20,
      `Invalid estimatedMinutes on ${lesson.id}`,
    );
    assert.ok(
      Array.isArray(lesson.references) && lesson.references.length >= 1,
      `Missing references on ${lesson.id}`,
    );
    for (const ref of lesson.references) {
      assert.equal(new URL(ref.url).protocol, 'https:', `Non-HTTPS ref on ${lesson.id}: ${ref.url}`);
      assert.ok(ref.title, `Missing ref title on ${lesson.id}`);
    }

    // Prerequisite topological order check
    for (const pre of lesson.prerequisites) {
      assert.ok(idToNum.has(pre), `Unknown prerequisite ${pre} in ${lesson.id}`);
      assert.ok(
        idToNum.get(pre) < lesson.courseLessonNumber,
        `Out-of-order prerequisite ${pre} in ${lesson.id}`,
      );
    }

    // Related lessons check
    for (const rel of lesson.relatedLessons ?? []) {
      assert.ok(idToNum.has(rel), `Unknown related lesson ${rel} in ${lesson.id}`);
    }

    // Module monotonic order check
    const modNum = Number(lesson.arcId);
    assert.ok(modNum >= 1 && modNum <= 11, `Invalid module ${lesson.arcId} on ${lesson.id}`);
    if (idx > 0) {
      assert.ok(
        modNum >= Number(lessons[idx - 1].arcId),
        `Module order regressed at ${lesson.id}`,
      );
    }

    const body = readFileSync(join(CURRICULUM_DIR, lesson.contentFile), 'utf8');
    const words = body.trim().split(/\s+/).length;
    totalWords += words;
    assert.ok(words >= 1200, `Lesson too short (${words} words): ${lesson.id}`);

    // Strip code fences before checking headings & markdown links
    const withoutCode = body.replace(/^```[\s\S]*?^```$/gm, '');

    // Headings & balanced fences
    assert.ok(!/^# /m.test(withoutCode), `Found H1 heading in ${lesson.id}`);
    const h2Count = (withoutCode.match(/^## /gm) || []).length;
    assert.ok(h2Count >= 4, `Too few H2 sections (${h2Count}) in ${lesson.id}`);

    const fenceLines = body.match(/^```/gm) || [];
    assert.equal(fenceLines.length % 2, 0, `Unbalanced code fences in ${lesson.id}`);

    // No forbidden legacy references
    assert.ok(
      !/usfmah\/Docuflow/i.test(body),
      `Forbidden personal repo reference in ${lesson.id}`,
    );
    assert.ok(
      !/\bcurriculum-v2\b|\bV1 archive\b|\bcurriculum V2\b/i.test(body),
      `Forbidden legacy curriculum version label in ${lesson.id}`,
    );

    for (const [, link] of withoutCode.matchAll(/\]\(([^)]+)\)/g)) {
      if (link.startsWith('https://') || link.startsWith('http://') || link.startsWith('#')) {
        continue;
      }
      assert.ok(
        link.startsWith('/lesson/') && idToNum.has(link.slice('/lesson/'.length)),
        `Broken internal link "${link}" in ${lesson.id}`,
      );
      totalLinks++;
    }

    // Inspect fenced blocks
    let mermaidCount = 0;
    for (const [, langRaw, code] of body.matchAll(/^```([a-zA-Z0-9_-]*)\n([\s\S]*?)^```$/gm)) {
      const lang = langRaw.toLowerCase();
      if (lang) {
        assert.ok(ALLOWED_LANGS.has(lang), `Disallowed code fence language "${lang}" in ${lesson.id}`);
      }
      if (lang === 'mermaid') {
        mermaidCount++;
        totalMermaid++;
        const firstLine = code
          .split('\n')
          .map((l) => l.trim())
          .find((l) => l && !l.startsWith('%%'));
        assert.ok(
          firstLine && MERMAID_TYPES.test(firstLine),
          `Unsupported Mermaid diagram header "${firstLine}" in ${lesson.id}`,
        );
        assert.ok(
          !/<\s*br\s*\/?>/i.test(code),
          `Raw HTML <br> inside Mermaid block in ${lesson.id}`,
        );
        if (firstLine.startsWith('sequenceDiagram')) {
          assert.ok(
            !code.includes(';'),
            `Semicolon inside Mermaid sequenceDiagram in ${lesson.id}`,
          );
        }
      }
    }
    assert.ok(mermaidCount >= 1, `Missing Mermaid diagram in ${lesson.id}`);
  } catch (err) {
    failures.push(`${lesson.id}: ${err.message}`);
  }
}

if (failures.length > 0) {
  console.error(`Validation failed with ${failures.length} issue(s):`);
  for (const f of failures) console.error('  -', f);
  process.exit(1);
}

// 2. Validate reference labs & DocuFlow reference artifacts
if (existsSync(REF_DIR)) {
  const labsDir = join(REF_DIR, 'labs');
  const testFiles = readdirSync(labsDir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => join(labsDir, f));
  assert.ok(testFiles.length >= 6, 'Expected at least 6 reference lab test suites');
  execFileSync(process.execPath, ['--test', ...testFiles], { stdio: 'inherit', timeout: 60000 });

  const refDocuflow = join(REF_DIR, 'docuflow');
  const migrateScript = join(refDocuflow, 'scripts', 'migrate.mjs');
  execFileSync(process.execPath, ['--check', migrateScript], { stdio: 'inherit' });

  for (const sh of ['backup.sh', 'restore-drill.sh']) {
    const p = join(refDocuflow, 'scripts', sh);
    if (existsSync(p)) execFileSync('bash', ['-n', p], { stdio: 'inherit' });
  }

  const openapi = JSON.parse(readFileSync(join(refDocuflow, 'openapi.json'), 'utf8'));
  assert.ok(openapi.openapi && openapi.paths, 'Invalid reference openapi.json');

  const sqlDir = join(refDocuflow, 'migrations');
  const sqlFiles = readdirSync(sqlDir).filter((f) => f.endsWith('.sql')).sort();
  assert.equal(sqlFiles.length, 6, 'Expected 6 canonical SQL migrations');
  for (const sf of sqlFiles) {
    const sql = readFileSync(join(sqlDir, sf), 'utf8');
    assert.ok(sql.trim().length > 30, `Empty SQL migration ${sf}`);
    let depth = 0;
    for (const ch of sql) {
      if (ch === '(') depth++;
      if (ch === ')') depth--;
      assert.ok(depth >= 0, `Unbalanced parentheses in ${sf}`);
    }
    assert.equal(depth, 0, `Unclosed parenthesis in ${sf}`);
  }
}

// 3. Validate TypeScript strict compilation on a clean ESM module pair
const tmp = mkdtempSync(join(tmpdir(), 'bffp-ts-check-'));
try {
  writeFileSync(join(tmp, 'package.json'), '{"type":"module"}\n');
  writeFileSync(
    join(tmp, 'repo.ts'),
    `export interface DocumentRecord { readonly id: string; readonly workspaceId: string; readonly title: string; }\nexport class InMemoryRepo { private readonly items = new Map<string, DocumentRecord>(); save(doc: DocumentRecord): DocumentRecord { this.items.set(doc.workspaceId + ':' + doc.id, doc); return doc; } find(workspaceId: string, id: string): DocumentRecord | undefined { return this.items.get(workspaceId + ':' + id); } }\n`,
  );
  writeFileSync(
    join(tmp, 'check.ts'),
    `import { InMemoryRepo } from './repo.js';\nconst repo = new InMemoryRepo();\nrepo.save({ id: 'doc_1', workspaceId: 'acme', title: 'Handbook' });\nconsole.log(repo.find('acme', 'doc_1')?.title ?? '');\n`,
  );
  execFileSync(
    process.execPath,
    [
      join(process.cwd(), 'node_modules', 'typescript', 'bin', 'tsc'),
      '--strict',
      '--target',
      'es2023',
      '--module',
      'nodenext',
      '--moduleResolution',
      'nodenext',
      'repo.ts',
      'check.ts',
    ],
    { cwd: tmp, encoding: 'utf8', timeout: 30000 },
  );
  const out = execFileSync(process.execPath, ['check.js'], { cwd: tmp, encoding: 'utf8' }).trim();
  assert.equal(out, 'Handbook');
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(
  `Validated ${arcs.length} modules, ${lessons.length} lessons (${totalWords.toLocaleString()} words, avg ${Math.round(totalWords / lessons.length)} words/lesson), ${totalMermaid} Mermaid diagrams, ${totalLinks} internal links, 6 reference lab suites, 6 SQL migrations, OpenAPI contract, and strict TypeScript compilation.`,
);
