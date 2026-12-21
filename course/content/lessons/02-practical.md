## What We Are Building in This Lesson & Why

Welcome to **DocuFlow**—the real-world backend project you are going to build step by step across this course!

If you are brand new to backend engineering, system design, or NestJS, **take a deep breath—you are in the right place.** You do not need to know databases, queues, or cloud architecture today. Every single concept will be introduced slowly, in plain English, only when you actually need it.

In this first practical lesson, we will **not** write any code yet. Instead, we will do what real engineering teams do on Day 1 of a new product:

1. Understand the **real-world problem** DocuFlow solves.
2. See **how real teams decide which features to build first** (and which ones to wait on).
3. Walk through **one worked example** together so you can see how a feature turns into simple backend steps.
4. Practice writing your own simple feature list for DocuFlow.

---

## Meet DocuFlow: The Real-World Problem

Imagine a growing company—say, a law firm or an accounting team called **Acme Legal**. Every week, their team receives hundreds of important files:

- PDF client contracts
- Supplier invoices in CSV format
- Signed NDAs sent over email

Right now, everything is scattered across email inboxes and messy shared folders. Nobody knows:
- *Which contracts have been uploaded and checked?*
- *Where is that invoice from March that mentions "late fee"?*
- *Can our accounting software be notified automatically when a new invoice is ready?*

**DocuFlow** is a **Document Intake & Intelligence Platform** that solves this problem for many companies at once. Each company gets its own private space (called a **Workspace**), uploads documents, searches inside them, watches their processing progress live, and connects DocuFlow to their other business tools.

> [!NOTE]
> **What does "Multi-Tenant" mean in plain English?**
> Think of an apartment building. Many different families (companies) live in the same building (one DocuFlow server), but each family has its own locked apartment (**Workspace**). Acme Legal can never see Globex Finance's documents.

---

## How Real Engineering Teams Decide Features (Lead by Example)

When beginners start a project, they often try to build *everything* at once—login, billing, dark mode, AI chat, email, analytics—and quickly get overwhelmed.

Senior engineers work differently. They start with **User Stories**—one-sentence descriptions of what a real user wants to do—and then pick the **smallest useful version** (called an **MVP**, or *Minimum Viable Product*).

### Worked Example: Turning One Real Need into a Simple Plan

Let's walk through **one** real DocuFlow feature together from scratch:

- **The User Story:** *"As a legal team member at Acme Legal, I want to register a new PDF contract in DocuFlow so my team can track its status."*
- **What needs to happen immediately (while the user waits)?**
  1. The user sends the document's basic info (`title`: `"Master Services Agreement.pdf"`, `file type`: `"application/pdf"`).
  2. DocuFlow checks that the info makes sense (for example, the title isn't empty).
  3. DocuFlow creates a new record with status `PENDING_UPLOAD` and sends back a unique ID (like `doc_101`).
  - *Why immediately?* Because this takes only a few milliseconds, and the user needs that ID right away.
- **What should happen later in the background (so the user doesn't stare at a loading spinner)?**
  1. Reading all 80 pages of the PDF to extract text.
  2. Making that text searchable.
  3. Notifying Acme Legal's external software that the document is ready.
  - *Why in the background?* Because reading a huge PDF might take 10–30 seconds! In Lesson 01, Sriniously explained that slow tasks should never block a normal web request.

### The Three Simple Buckets Every Backend Uses

In Lesson 01, Sriniously mentioned three layers (**Presentation**, **Business Logic**, **Data Access**). Don't let the fancy names intimidate you—they are just three simple buckets:

| Simple Bucket | Official Name | Plain-English Job in DocuFlow |
|---|---|---|
| **1. The Front Desk** | Presentation Layer | Receives requests from the internet, checks basic inputs, and sends answers back. |
| **2. The Rulebook** | Business Logic Layer | Enforces DocuFlow's rules (e.g., *"A document must be uploaded before it can be marked as indexed"*). |
| **3. The Filing Cabinet** | Data Access Layer | Saves and reads data (in memory at first, then PostgreSQL, Redis, Elasticsearch, and S3 later). |

```mermaid
flowchart LR
    U["User / App"] --> FD["1. Front Desk\n(Presentation Layer)\nReceives HTTP request"]
    FD --> RB["2. Rulebook\n(Business Logic)\nChecks DocuFlow rules"]
    RB --> FC["3. Filing Cabinet\n(Data Access)\nSaves & loads data"]
```

---

## Requirements & Expected Behavior

In this lesson, you will create a simple planning note (`01-docuflow-plan.md`) that captures DocuFlow's product idea and core features in your own words.

By the end of this lesson, your note should have:
1. A short 3–4 sentence **product summary** of DocuFlow in plain English.
2. **4 User Stories** covering what a DocuFlow user needs (we gave you 1 example above—you write 3 more!).
3. A simple **"Now vs. Background"** table sorting 6 DocuFlow actions into *runs immediately* vs. *runs in the background*.
4. A simple list showing what belongs in DocuFlow's **Front Desk**, **Rulebook**, and **Filing Cabinet**.

---

## Step-by-Step Implementation Guidance

### Step 1 — Create a Folder for Your Own DocuFlow Journey

Open your terminal (on Linux/Mac: Terminal; on Windows: PowerShell or Git Bash) and create a clean folder where you will build DocuFlow over the next 60 lessons:

```bash
mkdir docuflow
cd docuflow
mkdir notes
```

### Step 2 — Create `notes/01-docuflow-plan.md`

Open the `docuflow` folder in your code editor (like VS Code) and create a new file called `notes/01-docuflow-plan.md`.

### Step 3 — Write Your User Stories (Follow the Example)

Copy the pattern from our worked example and write **3 more** user stories for DocuFlow:
- Story 1 *(example)*: *"As a team member, I want to register a new PDF document so my workspace can track it."*
- Story 2 *(hint: searching)*: Think about how a user finds a specific clause inside 1,000 uploaded contracts.
- Story 3 *(hint: progress)*: Think about how a user knows whether their big file is still processing or finished.
- Story 4 *(hint: privacy/access)*: Think about how a workspace owner prevents outsiders or read-only viewers from deleting contracts.

### Step 4 — Sort 6 Actions into "Immediate" vs. "Background"

Make a simple two-column table in `notes/01-docuflow-plan.md` and sort these 6 DocuFlow actions:
1. Checking if the DocuFlow server is alive (`/health`)
2. Extracting text from a 120-page PDF
3. Listing the 20 most recent documents in a workspace
4. Sending a notification to a customer's external ERP server
5. Creating a new document record with a title
6. Deleting all 5,000 documents when a company closes its workspace

> [!TIP]
> **Start Reading Docs Early:** Real engineers don't memorize everything—they know where to look things up! You don't need to install NestJS yet, but spend 5 minutes skimming the [NestJS Introduction](https://docs.nestjs.com/) page just to see what NestJS is and why teams use it for structured TypeScript backends.

---

## Exercises & Independent Challenges

### Exercise 1 — Spot What Doesn't Belong in an MVP
Imagine a coworker suggests adding these three features to DocuFlow on Day 1:
1. A built-in AI chatbot that summarizes contracts in 12 languages.
2. Letting users upload and track a document's status (`PENDING_UPLOAD` -> `INDEXED`).
3. A custom mobile app for Apple Watch notifications.

Which **one** belongs in our core MVP, and why would a senior engineer say *"not yet"* to the other two? Write a 2–3 sentence answer in your notes.

### Exercise 2 — Which Bucket Does It Belong In?
Place each of these into **Front Desk (Presentation)**, **Rulebook (Business Logic)**, or **Filing Cabinet (Data Access)**:
- Returning HTTP status `404 Not Found` when a document ID doesn't exist.
- Deciding that a document cannot jump from `PENDING_UPLOAD` straight to `INDEXED` without being processed first.
- Running a SQL `SELECT` query to fetch documents from PostgreSQL.

---

## Testing & Verification Instructions

There is no code to run yet—instead, do a quick 2-minute sanity check:
1. Read your `notes/01-docuflow-plan.md` out loud. Could a non-technical friend understand what DocuFlow does from your first paragraph?
2. Look at your "Immediate vs. Background" table: did you put every slow, multi-second task (PDF parsing, external notifications, deleting 5,000 files) in the **Background** column?
3. Confirm you have **not** installed any databases or frameworks yet—we will install all your tools step by step in **Lesson 04**!

---

## Acceptance Criteria

Check off each box as you complete it:

- [ ] I created my `docuflow/notes/01-docuflow-plan.md` file.
- [ ] I wrote a plain-English summary of DocuFlow and at least 4 user stories.
- [ ] I sorted all 6 DocuFlow actions into Immediate (synchronous) vs. Background (asynchronous).
- [ ] I completed Exercise 1 (MVP scope) and Exercise 2 (matching tasks to the 3 buckets).
- [ ] I skimmed the [NestJS Introduction](https://docs.nestjs.com/) page to get a first glimpse of the framework we'll use.
