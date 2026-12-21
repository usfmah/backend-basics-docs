## Placement check

An intake clerk wants to search invoices. Before connecting a database, can you build a program that accepts an array of objects, trims titles, rejects a blank title, and returns a Map keyed by ID? Write it in one module, import it into another, describe the input with a TypeScript interface and assert the result. Read a missing file asynchronously, handle the error, then commit the passing version.

Award one point each for the Map lookup, rejection test, successful type check, caught error and clean Git status. At five points, with Node 24 and Bash available, create the lab folder below and continue to [processes](/lesson/process). Otherwise work through this phase. The next four lessons explain the pieces.

## A workspace you can undo

A file holds text after the editor closes. A terminal is a window where a shell interprets commands. A command runs relative to a **working directory**. Two windows can start in different directories. When Node says a file is missing, check where you are before reinstalling anything.

Use a plain text editor, Git, curl and the Node.js 24 installer including npm. On Windows use Ubuntu under WSL with the tools installed inside Ubuntu. On macOS or Linux use Bash. Install missing tools using your operating system's software manager or the Node 24 installer for your platform. Open a new terminal so it sees the installed programs.

```bash
node -v
npm -v
git --version
curl --version
mkdir flow-lab
cd flow-lab
pwd
git init
printf 'Acme accepts invoices\n' > plan.txt
git add plan.txt
git commit -m 'Define intake'
git status --short
```

Expect `v24.` followed by the minor and patch numbers, three version reports, your lab path and a commit identifier. The last command should print nothing. If Git needs an identity, run `git config user.name "Your Name"` and `git config user.email "you@example.com"` with your details here. Repeat the commit.

`>` replaces a file. `git add` stages its current contents. A commit saves the staged snapshot locally. No remote account is involved. Keep passwords and real invoices out of this history.

## Try it and check

Append a second workspace in your editor. Save and run `git diff`. The added line starts with `+`. Recover the original into a separate file with `git show HEAD:plan.txt > original.txt`. Compare the two files. Why can an edit be missing from a commit? Editing after staging changes the working copy alone. Stage the new version deliberately.
