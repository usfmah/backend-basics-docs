## A contract across files

As the program grows, one file may start calling a field `name` while another still writes `title`. TypeScript checks these assumptions before Node executes the program. A module exports selected names and keeps the rest private. A package is a reusable unit that can contain many modules.

In `flow-lab` with Node 24 run the following once. npm records dependencies in package.json and exact resolutions in package-lock.json. Commit both. `npm ci` later rebuilds the installed tree from that lock.

```bash
npm init -y
npm pkg set type=module
npm install -D typescript@6 @types/node@24
```

## A small repository

Save `store.ts`. An interface describes the fields a value must have. A class defines how to create instances with their own state and methods.

```ts
export interface Item { id: string; title: string }
export class Store {
  private rows = new Map<string, Item>()
  save(item: Item) { this.rows.set(item.id, item) }
  get(id: string): Item | undefined { return this.rows.get(id) }
}
```

Save `check.ts` next to it.

```ts
import { Store } from './store.js'
const store = new Store()
store.save({ id: '1', title: 'Rent' })
console.log(store.get('1')?.title)
```

```bash
npx tsc --ignoreConfig --strict --module nodenext --target es2023 --outDir out store.ts check.ts
node out/check.js
```

Expect a quiet compile and `Rent`. npx finds the locally installed compiler. NodeNext models Node's module rules. TypeScript resolves the emitted `.js` import to the source during checking. `new` creates an instance. `this` refers to the receiver of the method call. The vertical bar allows a missing result and `?.` stops property access when missing.

## Break the contract

Pass a number for title and compile again. A type mismatch should appear. Fix it before running anything emitted. Add an interface for a workspace-aware lookup and implement it on Store. Would this protect a network request from a number? Interfaces disappear while compiling. The incoming data still needs runtime checks.
