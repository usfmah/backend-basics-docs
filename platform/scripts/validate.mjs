import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkGfm from 'remark-gfm';
import remarkDirective from 'remark-directive';
import { toString as mdastToString } from 'mdast-util-to-string';

const ROOT = resolve(process.cwd(), '..');
const CURRICULUM_DIR = join(ROOT, 'course', 'curriculum');
const LESSONS_DIR = join(CURRICULUM_DIR, 'lessons');
const REF_DIR = join(ROOT, 'course', 'reference');

const MAX_INSTRUCTIONAL_LINES = 40;
const MIN_PROSE_WORDS = 900;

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

const ALLOWED_EXERCISE_TYPES = new Set([
  'your-turn',
  'predict-output',
  'find-the-bug',
  'design-challenge',
  'refactoring',
  'testing-challenge',
]);

const MERMAID_TYPES =
  /^(flowchart|graph|sequenceDiagram|stateDiagram-v2|stateDiagram|classDiagram|erDiagram)\b/;

const mdParser = unified().use(remarkParse).use(remarkGfm).use(remarkDirective);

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

const diskFiles = readdirSync(LESSONS_DIR)
  .filter((f) => f.endsWith('.md'))
  .sort();
const indexFiles = ids.map((id) => `${id}.md`).sort();
assert.deepEqual(diskFiles, indexFiles, 'Mismatch between course-index.json and lessons/*.md');

const seenExerciseIds = new Set();
const seenImplIds = new Set();
const seenVisualizationIds = new Set();
const ALLOWED_VISUALIZATION_KINDS = new Set(['backend', 'http', 'network', 'eventloop', 'nest', 'database', 'auth', 'cache', 'queue', 'storage', 'scaling', 'realtime', 'production']);

let totalProseWords = 0;
let totalCodeWords = 0;
let totalMermaid = 0;
let totalLinks = 0;
let totalExercises = 0;
let totalCompleteImpls = 0;
let totalVisualizations = 0;
const failures = [];

function countWords(text) {
  const trimmed = text.trim();
  return trimmed ? trimmed.split(/\s+/).length : 0;
}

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

    for (const pre of lesson.prerequisites) {
      assert.ok(idToNum.has(pre), `Unknown prerequisite ${pre} in ${lesson.id}`);
      assert.ok(
        idToNum.get(pre) < lesson.courseLessonNumber,
        `Out-of-order prerequisite ${pre} in ${lesson.id}`,
      );
    }

    for (const rel of lesson.relatedLessons ?? []) {
      assert.ok(idToNum.has(rel), `Unknown related lesson ${rel} in ${lesson.id}`);
    }

    const modNum = Number(lesson.arcId);
    assert.ok(modNum >= 1 && modNum <= 11, `Invalid module ${lesson.arcId} on ${lesson.id}`);
    if (idx > 0) {
      assert.ok(
        modNum >= Number(lessons[idx - 1].arcId),
        `Module order regressed at ${lesson.id}`,
      );
    }

    const body = readFileSync(join(CURRICULUM_DIR, lesson.contentFile), 'utf8');
    const lines = body.split(/\r?\n/);
    const assemblies = new Map();
    assert.ok(!/usfmah\/Docuflow/i.test(body), `Forbidden personal repo reference in ${lesson.id}`);
    assert.ok(
      !/\bcurriculum-v2\b|\bV1 archive\b|\bcurriculum V2\b/i.test(body),
      `Forbidden legacy curriculum version label in ${lesson.id}`,
    );

    // Parse full Markdown AST using unified + remark-directive
    const tree = mdParser.parse(body);

    let lessonProseWords = 0;
    let lessonCodeWords = 0;
    let h2Count = 0;
    let mermaidCount = 0;
    let lessonExercises = 0;
    let lessonImpls = 0;
    const oversizedBlocks = [];

    function walk(node, context) {
      if (node.type === 'heading') {
        if (node.depth === 1) {
          throw new Error(`Found H1 heading "${mdastToString(node)}"`);
        }
        if (node.depth === 2 && !context.inHidden) {
          h2Count++;
        }
      }

      if (node.type === 'link') {
        const href = node.url || '';
        if (!href.startsWith('https://') && !href.startsWith('http://') && !href.startsWith('#')) {
          assert.ok(
            href.startsWith('/lesson/') && idToNum.has(href.slice('/lesson/'.length)),
            `Broken internal link "${href}"`,
          );
          totalLinks++;
        }
      }

      if (node.type === 'code') {
        const lang = (node.lang || '').toLowerCase();
        const start = lines[node.position.start.line - 1].slice(node.position.start.column - 1);
        const fence = start.match(/^`{3,}|^~{3,}/)?.[0];
        const end = lines[node.position.end.line - 1].trim();
        assert.ok(fence && end.startsWith(fence) && [...end].every(c => c === fence[0]) && node.position.end.line > node.position.start.line, 'Unclosed code fence at ' + node.position.start.line);
        assert.ok(lang, 'Missing code language at ' + node.position.start.line);
        if (node.meta?.startsWith('part=')) {
          const id = node.meta.slice(5);
          assert.ok(!context.inCompleteImpl && !context.inHint, 'Invalid assembly part');
          if (!assemblies.has(id)) assemblies.set(id, []);
          assemblies.get(id).push(node);
        }
        if (lang) {
          assert.ok(ALLOWED_LANGS.has(lang), `Disallowed code fence language "${lang}"`);
        }
        const value = node.value || '';
        lessonCodeWords += countWords(value);

        if (lang === 'mermaid') {
          mermaidCount++;
          totalMermaid++;
          const firstLine = value
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l && !l.startsWith('%%'));
          assert.ok(
            firstLine && MERMAID_TYPES.test(firstLine),
            `Unsupported Mermaid diagram header "${firstLine}"`,
          );
          assert.ok(!/<\s*br\s*\/?>/i.test(value), 'Raw HTML <br> inside Mermaid block');
          if (firstLine.startsWith('sequenceDiagram')) {
            assert.ok(!value.includes(';'), 'Semicolon inside Mermaid sequenceDiagram');
          }
        } else if (!context.inCompleteImpl && !context.inSolution) {
          const lineCount = value.split('\n').length;
          if (lineCount > MAX_INSTRUCTIONAL_LINES) {
            oversizedBlocks.push(`${lang || 'text'}:${lineCount}L`);
          }
        }
        return;
      }

      if (node.type === 'text' || node.type === 'inlineCode') {
        if (!context.inCompleteImpl) {
          lessonProseWords += countWords(node.value || '');
        }
        return;
      }

      if (node.type === 'containerDirective') {
        const attrs = node.attributes || {};
        const width = lines[node.position.start.line - 1].trimStart().match(/^:+/)?.[0].length;
        assert.ok(width && new RegExp('^:{' + width + ',}$').test(lines[node.position.end.line - 1].trim()), 'Unclosed directive at ' + node.position.start.line);
        if (node === context.disclosure) {
          for (const child of node.children) walk(child, context);
          return;
        }
        assert.ok(!context.inExercise && !context.inCompleteImpl, 'Invalid nested directive');
        if (node.name === 'visualization') {
          const vizId = (attrs.id || '').trim();
          const kind = (attrs.kind || '').trim();
          assert.match(vizId, /^[a-z0-9][a-z0-9-]+$/, `Invalid visualization id "${vizId}"`);
          assert.ok(!seenVisualizationIds.has(vizId), `Duplicate visualization id "${vizId}"`);
          seenVisualizationIds.add(vizId);
          totalVisualizations++;
          assert.ok(ALLOWED_VISUALIZATION_KINDS.has(kind), `Unknown visualization kind "${kind}" on ${vizId}`);
          assert.ok((attrs.title || '').trim().length >= 4, `Missing visualization title on ${vizId}`);
          assert.equal((node.children || []).length, 0, `Visualization ${vizId} must not contain hidden or executable content`);
          return;
        }

        if (node.name === 'exercise') {
          lessonExercises++;
          totalExercises++;
          const exId = (attrs.id || '').trim();
          const exType = (attrs.type || '').trim();
          const exTitle = (attrs.title || '').trim();
          assert.match(exId, /^[a-z0-9][a-z0-9-]+$/, `Invalid exercise id "${exId}"`);
          assert.ok(!seenExerciseIds.has(exId), `Duplicate exercise id "${exId}"`);
          seenExerciseIds.add(exId);
          assert.ok(ALLOWED_EXERCISE_TYPES.has(exType), `Invalid exercise type "${exType}" on ${exId}`);
          assert.ok(exTitle.length >= 4, `Missing exercise title on ${exId}`);

          let promptWords = 0;
          let hintCount = 0;
          let solutionCount = 0;
          let seenSolution = false;

          for (const child of node.children || []) {
            if (child.type === 'containerDirective' && child.name === 'hint') {
              assert.ok(!seenSolution, `Hint placed after solution in exercise ${exId}`);
              hintCount++;
              const hintText = mdastToString(child).trim();
              assert.ok(hintText.length >= 15, `Empty/too-short hint in ${exId}`);
              walk(child, { ...context, disclosure: child, inExercise: true, inHidden: true, inHint: true });
            } else if (child.type === 'containerDirective' && child.name === 'solution') {
              seenSolution = true;
              solutionCount++;
              const solText = mdastToString(child).trim();
              assert.ok(solText.length >= 40, `Empty/too-short solution in ${exId}`);
              walk(child, { ...context, disclosure: child, inExercise: true, inHidden: true, inSolution: true });
            } else {
              assert.ok(!hintCount && !seenSolution, 'Task must precede hints and solution');
              if (child.type !== 'code') promptWords += countWords(mdastToString(child));
              walk(child, { ...context, inExercise: true });
            }
          }

          assert.ok(promptWords >= 15, `Exercise prompt too short in ${exId}`);
          assert.ok(hintCount >= 1, `Exercise ${exId} must provide at least 1 progressive hint`);
          assert.equal(solutionCount, 1, `Exercise ${exId} must have exactly 1 :::solution block`);
          return;
        }

        if (node.name === 'complete-implementation') {
          if (attrs.assembled === 'true') {
            const parts = assemblies.get(attrs.id);
            const files = node.children.filter(c => c.type === 'code');
            assert.ok(parts && files.length === 1 && parts.every(p => p.lang === files[0].lang), 'Missing or incompatible parts for ' + attrs.id);
            assert.equal(parts.map(p => p.value).join('\n'), files[0].value, 'Assembly drift in ' + attrs.file);
            assemblies.delete(attrs.id);
          }
          lessonImpls++;
          totalCompleteImpls++;
          const implId = (attrs.id || '').trim();
          const implFile = (attrs.file || '').trim();
          const implTitle = (attrs.title || '').trim();
          assert.match(implId, /^[a-z0-9][a-z0-9-]+$/, `Invalid complete-implementation id "${implId}"`);
          assert.ok(!seenImplIds.has(implId), `Duplicate complete-implementation id "${implId}"`);
          seenImplIds.add(implId);
          assert.ok(implFile.length >= 2, `Missing file attribute on ${implId}`);
          assert.ok(implTitle.length >= 4, `Missing title attribute on ${implId}`);

          const hasCode = (node.children || []).some((c) => c.type === 'code');
          assert.ok(hasCode, `complete-implementation ${implId} must contain a fenced code block`);
          for (const child of node.children || []) {
            walk(child, { ...context, inHidden: true, inCompleteImpl: true });
          }
          return;
        }

        {
          throw new Error(`Orphan :::${node.name} directive outside ::::exercise`);
        }
      }

      if (Array.isArray(node.children)) {
        for (const child of node.children) {
          walk(child, context);
        }
      }
    }

    walk(tree, { inHidden: false, inHint: false, inSolution: false, inCompleteImpl: false });

    assert.equal(assemblies.size, 0, 'Unresolved assembly ' + [...assemblies.keys()]);
    totalProseWords += lessonProseWords;
    totalCodeWords += lessonCodeWords;

    assert.ok(
      lessonProseWords >= MIN_PROSE_WORDS,
      `Explanatory prose too short (${lessonProseWords} prose words; code=${lessonCodeWords})`,
    );
    assert.ok(h2Count >= 4, `Too few H2 sections (${h2Count})`);
    assert.ok(mermaidCount >= 1, 'Missing Mermaid diagram');

    if (process.env.STRICT_PEDAGOGY !== '0') {
      assert.equal(
        oversizedBlocks.length,
        0,
        `Oversized instructional code blocks (> ${MAX_INSTRUCTIONAL_LINES}L): ${oversizedBlocks.join(', ')}`,
      );
      assert.ok(
        lessonExercises >= 2,
        `Expected at least 2 interactive exercises, found ${lessonExercises}`,
      );
    }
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
  const sqlFiles = readdirSync(sqlDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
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
  `Validated ${arcs.length} modules, ${lessons.length} lessons (${totalProseWords.toLocaleString()} prose words [avg ${Math.round(totalProseWords / lessons.length)}/lesson], ${totalCodeWords.toLocaleString()} code words), ${totalExercises} interactive exercises, ${totalCompleteImpls} complete-implementation disclosures, ${totalVisualizations} interactive traces, ${totalMermaid} Mermaid diagrams, ${totalLinks} internal links, 6 reference lab suites, 6 SQL migrations, OpenAPI contract, and strict TypeScript compilation.`,
);
