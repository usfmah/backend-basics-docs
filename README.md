# Backend Engineering from First Principles · DocuFlow

**Backend First Principles · DocuFlow** is a static, client-side React/Vite website for learning backend engineering from first principles. It renders a **62-lesson course**, with all course content bundled into static assets at build time. It is not a backend service, does not require an API server, and has no server-side accounts or persistence.

## What the site is

The course is titled **Backend Engineering from First Principles**. Its practical track is **Build DocuFlow — A Multi-Tenant Document Intelligence & Automated Intake Platform**. Learners read conceptual backend material and progressively build **DocuFlow** in **NestJS + TypeScript**. DocuFlow itself is the project being taught; it is not included as a separate runnable app.

The curriculum is grounded in **Sriniously’s 31-video backend series** and split into **62 published lessons**:

- **31 Concepts lessons** — faithful to the original sequence and terminology, plus deeper explanation.
- **31 Practical lessons** — step-by-step work building DocuFlow in NestJS without premature complexity.
- **6 arcs** — foundations; HTTP/request lifecycle; REST/databases/caching/queues/search; reliability/security; scale/storage/real-time; testing/contracts/DevOps.
- **~67 hours** estimated total journey; original playlist duration **34:50:53**.
- Original source playlist: <https://youtube.com/playlist?list=PLui3EUkuMTPgZcV0QhQrOcwMPcBCcd_Q1>

Practical lessons cover the DocuFlow stack: **NestJS, TypeScript, PostgreSQL, TypeORM, Redis, BullMQ, Elasticsearch, S3/MinIO, SSE, OpenAPI, and Docker**.

## What you can do on the site

- Browse the full course overview, arcs, lesson lists, durations, and progress.
- Open any lesson; lessons use hash routing, e.g. `#/lesson/01-concepts` or `#/lesson/02-practical`.
- Read rendered Markdown: headings, code blocks, syntax highlighting, tables, links, task lists, and other GitHub-flavored Markdown.
- View **Mermaid diagrams**, an **On this page** table of contents, and scroll-spy heading highlighting.
- Jump between paired concepts/practical lessons and previous/next lessons.
- Open original source videos; see estimated minutes and original video metadata.
- Mark lessons complete and see overall and per-arc progress.
- Use the responsive layout, mobile sidebar, and dark theme.

Progress is stored only in your browser’s `localStorage` under `bffp_docuflow_completed_lessons_v1`. There are no logins, cloud sync, analytics, or server-side storage. Clearing site data or switching browsers/profiles resets progress.

## What is included / not included

Included in the production build:

- The React app in `platform/`.
- `course/content/course-index.json`, bundled as course metadata.
- `course/content/lessons/*.md`, eagerly bundled as raw Markdown strings for the 62 lessons.
- Static assets emitted to `platform/dist/`, including generated JavaScript/CSS chunks for rendering and Mermaid.

Not included on the published `gh-pages` branch:

- Repository `docs/`, root Markdown notes, `course/` source files, transcripts, reports, `node_modules`, or any separate docs site.
- A runnable **DocuFlow backend**; practical lessons teach you to build it, but it is not part of this site.
- Server-side storage or a backend API.

The site uses Google Fonts from `fonts.googleapis.com` / `fonts.gstatic.com`, and lesson/source links can open external YouTube pages. The app itself does not need an API key.

## Tech stack

- **React 19**
- **Vite 6**
- **TypeScript**
- **`react-markdown` + `remark-gfm` + `rehype-highlight` + `highlight.js`**
- **Mermaid**
- **`lucide-react`**
- Plain CSS in `platform/src/styles/theme.css`

Content loading uses `@content` → `course/content`, `course-index.json`, `import.meta.glob('../../../course/content/lessons/*.md', { query: '?raw', import: 'default', eager: true })`, and `window.localStorage`.

## Run locally

```bash
cd platform
npm install
npm run dev
```

Build production output:

```bash
cd platform
npm run build
```

`npm run build` runs `tsc && vite build`; output goes to `platform/dist/`. Preview the production build locally:

```bash
cd platform
npm run preview
```

## GitHub Pages deployment

The production build is published as a static site on the **`gh-pages`** branch. On GitHub Pages, use **Deploy from a branch**, `gh-pages`, `/ (root)`.

Vite `base` is set to `/backend-basics-docs/` for the project site:

```text
https://usfmah.github.io/backend-basics-docs/
```

If you use a custom domain or serve from the repository root instead, change `base` in `platform/vite.config.ts` and rebuild. On the `gh-pages` branch, this README sits at the root alongside `index.html` and `assets/`.
