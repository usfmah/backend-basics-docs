# Backend Engineering from First Principles

[Study V2](https://usfmah.github.io/backend-basics-docs/) · [Original 62 lessons](https://usfmah.github.io/backend-basics-docs/?archive) · [DocuFlow project](https://github.com/usfmah/Docuflow/tree/curriculum-v2)

Develop on curriculum-v2. The default gh-pages branch carries compiled files. Node 24 and npm are required. From this repository run

```bash
cd platform
npm ci
npm run validate
npm run build
npx playwright install chromium
npm run smoke
npm run dev
```

Open the Vite address under /backend-basics-docs/. All learning state is local. Run npm run smoke -- https://usfmah.github.io/backend-basics-docs/ to exercise the deployed reader. The development server accepts connections on all interfaces, so use it on a trusted network.

## Authoring and validation

Add a Markdown file to course/v2/lessons. Update course/v2/course-index.json with a unique slug, lesson number, phase (arcId), title, observable objective (mainSubject), minutes, prerequisites, type, path and HTTPS reference. Use level-two headings, links of the form /lesson/slug and fenced languages. Every new JS fence runs under Node in an isolated temporary directory during validation. Only include reviewed, local programs. Markdown never executes in the reader. Test Mermaid in the browser and check the instructional sequence by hand.

The default validator runs standalone JS and the two-file TypeScript example, syntax-checks dependency-bound programs and Bash and checks the ordered catalog, links, packages and snapshot presence. The workflow adds real SQL, HTTP examples, hosted tag checks, a local service and browser tests. See .github/workflows/course.yml for environment and commands. Use a disposable database with no existing alex login. Never point it at production. External deployment procedures and historical lessons are outside the executable suite.

## Checkpoints

In a separate directory use git clone --branch v2-release https://github.com/usfmah/Docuflow.git then follow its README. Substitute any tag listed in course/v2/checkpoints.json. Use a fresh clone and isolated Compose project for each tag. Run npm ci, then follow the recorded local service setup before npm test. For snapshots before persistence only npm ci and npm test are needed. For the in-page comparisons, fetch all project tags, then run node scripts/sync.mjs /absolute/path/to/Docuflow from platform. The snapshots contain the changed source files at each tag, excluding lockfiles. The project Git tags retain the full lockfiles.

## Publication

Push the source branch for CI. A course-release-* tag triggers the gated release job. It advances gh-pages without rewriting history, then calls GitHub's Pages build endpoint because a default workflow token push alone may skip Pages. The repository must retain branch-based publishing from gh-pages root and grant the job contents and Pages write permissions. If a repository token cannot request builds, push the validated generated files as a normal fast-forward gh-pages commit using a maintainer account. Verify the Pages build and run the live smoke suite. Revert a bad deployment by reverting its generated commit and testing the previous reader.

See [audit](docs/audit.md), [original inventory](docs/inventory.md) and [teaching review](docs/review.md).
