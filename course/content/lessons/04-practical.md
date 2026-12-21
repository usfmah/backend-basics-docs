## What We Are Building in This Lesson & Why

In [Lesson 03 — Concepts](/lesson/03-concepts), Sriniously explained the three phases of becoming a real backend engineer: **Story & Philosophy** -> **Implementation** -> **Production Projects**.

Now it is time to set up your developer workstation and create your real **DocuFlow** NestJS project from scratch—**the exact way senior engineers start a new repository**.

If you have never installed Node.js, Git, or NestJS before, follow every single step below slowly. We will explain *what* each tool does and *what every generated file means* so nothing feels like magic.

---

## Requirements & Expected Behavior

By the end of this lesson, you will have:
1. **Node.js (LTS)**, **npm**, **Git**, **VS Code**, and **`curl`** installed and verified in your terminal.
2. A brand-new, clean **NestJS + TypeScript** project inside your `docuflow/` folder.
3. A clear understanding of the 5 core files inside a starter NestJS project (`package.json`, `tsconfig.json`, `src/main.ts`, `src/app.module.ts`, `src/app.controller.ts`).
4. Your first clean Git commit saved in version control.

> [!IMPORTANT]
> **One Tool at a Time:** We are **not** installing PostgreSQL, Redis, Elasticsearch, or Docker today. Senior engineers keep a new repo lean and add infrastructure only when the codebase actually needs it.

---

## Step-by-Step Implementation Guidance

### Step 1 — Install Your Core Developer Tools

Check what you already have by running these commands in your terminal:

```bash
node -v
npm -v
git --version
curl --version
```

If any command says *"command not found"*, install it using the official links below:

1. **Node.js (v20 or v22 LTS) & npm:**
   - *What it is:* Node.js lets you run JavaScript/TypeScript on your server (outside a browser). `npm` (Node Package Manager) installs libraries like NestJS.
   - *How to install:* Download the **LTS** version from [nodejs.org](https://nodejs.org/) (or use `nvm` on Mac/Linux).
2. **Git:**
   - *What it is:* Version control that tracks every change you make so you can never lose working code.
   - *How to install:* Download from [git-scm.com](https://git-scm.com/downloads). After installing, set your name and email once:
     ```bash
     git config --global user.name "Your Name"
     git config --global user.email "you@example.com"
     ```
3. **VS Code (Code Editor):**
   - Download from [code.visualstudio.com](https://code.visualstudio.com/).
   - Helpful free extensions to install inside VS Code: **ESLint**, **Prettier**, and **Thunder Client** (or **REST Client**) for testing HTTP APIs later.
4. **`curl`:**
   - *What it is:* A tiny command-line tool that sends HTTP requests to your backend and prints raw responses. It comes pre-installed on Mac, Linux, and Windows 10/11.

### Step 2 — Create Your DocuFlow NestJS Project

The **NestJS CLI** (`@nestjs/cli`) is an official command-line tool that creates a clean TypeScript + NestJS starter folder for you.

Run this command in the parent folder where you want your project to live (for example, `~/projects`):

```bash
npx @nestjs/cli new docuflow
```

When it asks which package manager to use, select **`npm`** and press Enter.

> [!TIP]
> **Official Docs Check-In:** Open the [NestJS First Steps](https://docs.nestjs.com/first-steps) page and compare the folder layout shown in the official docs with the `docuflow/` folder that was just created on your machine!

### Step 3 — Understand Every File Before Touching Code (Lead by Example)

Senior engineers never treat starter files as a black box. Open `docuflow/` in VS Code and inspect these **five** files:

| File | Plain-English Purpose |
|---|---|
| `package.json` | Your project's manifest: lists installed libraries (`@nestjs/core`, `@nestjs/common`) and runnable commands (`npm run start:dev`, `npm run build`). |
| `tsconfig.json` | Tells the TypeScript compiler how to check types and convert `.ts` files into JavaScript inside `dist/`. |
| `src/main.ts` | The **entry point**—starts the NestJS app and tells it which port to listen on (`3000`). |
| `src/app.module.ts` | The **root module**—the "table of contents" that tells NestJS which controllers and services belong to your app. |
| `src/app.controller.ts` | Your first **Controller**—handles incoming HTTP requests (like `GET /`) and returns a response. |

Open `src/main.ts`. You will see something very short and readable like this:

```typescript
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  await app.listen(process.env.PORT ?? 3000);
}
bootstrap();
```

Notice how clean that is:
- `NestFactory.create(AppModule)` builds your backend application.
- `app.listen(process.env.PORT ?? 3000)` opens port `3000` (or whatever `PORT` you pass in) so your computer can receive HTTP requests.

### Step 4 — Turn On Strict TypeScript (Senior Engineer Habit)

Open `tsconfig.json` and check that `"strict": true` (or `"strictNullChecks": true`) is enabled. Strict TypeScript catches silly `undefined` bugs *before* you even run your server.

Also copy your `notes/01-docuflow-plan.md` from Lesson 02 into `docuflow/notes/01-docuflow-plan.md` so all your notes live neatly with your code.

### Step 5 — Verify It Builds and Make Your First Clean Git Commit

Run the TypeScript build once to confirm everything compiles cleanly:

```bash
cd docuflow
npm run build
```

Then save your clean starting point in Git:

```bash
git status
git add .
git commit -m "chore: initialize clean DocuFlow NestJS workspace"
```

---

## Exercises & Independent Challenges

### Exercise 1 — Explore `package.json` Scripts
Open `package.json` and look at the `"scripts"` section. In your own words, what is the difference between:
- `npm run start`
- `npm run start:dev` (hint: what does `--watch` do?)
- `npm run build`

### Exercise 2 — Practice Git Hygiene Like a Senior Engineer
Open `.gitignore` in your `docuflow/` folder. Why is `node_modules/` listed inside `.gitignore`? What would happen to your Git repository if you accidentally committed `node_modules/`?

---

## Testing & Verification Instructions

Run these commands inside your `docuflow/` directory to verify your setup:

```bash
# 1. Confirm Node.js is v20+
node -v

# 2. Confirm TypeScript compiles with zero errors
npm run build

# 3. Confirm your Git working tree is clean
git status
git log --oneline -n 2
```

---

## Acceptance Criteria

- [ ] `node -v`, `npm -v`, `git --version`, and `curl --version` all work in my terminal.
- [ ] I created the `docuflow/` NestJS project with `npx @nestjs/cli new docuflow`.
- [ ] I opened and read `package.json`, `tsconfig.json`, `src/main.ts`, `src/app.module.ts`, and `src/app.controller.ts`.
- [ ] `npm run build` finishes with zero errors.
- [ ] My initial commit is saved in Git (`git status` says *"nothing to commit, working tree clean"*).
- [ ] I read the [NestJS First Steps](https://docs.nestjs.com/first-steps) documentation page.
