## A title that only looks present

A clerk pastes three spaces into a form. Its value is a string, a sequence of characters, and its length is three. A check for zero length would accept an unreadable title. Decide what counts as present before writing the test.

## Follow a function call

In `flow-lab` create `values.mjs`. The extension selects JavaScript modules. Run `node values.mjs` with Node 24. No packages are required.

```js
function titleOf(value) {
  if (typeof value !== 'string') return null
  const title = value.trim()
  if (title.length === 0) return null
  return title
}
for (const entry of ['  Rent ', '   ', 42]) {
  console.log(titleOf(entry))
}
```

Expect three lines, `Rent`, `null` and `null`. Square brackets make an array, an ordered collection. Each loop iteration gives `entry` one item. The call supplies it as the parameter `value`. A function groups instructions and `return` ends that call with a result. `null` is our explicit convention for rejection.

`typeof` reports a category. Strict inequality compares without automatically converting values. Only strings reach `trim`, which produces a new string without outer whitespace. `const` keeps the binding fixed. Use `let` for a binding you intend to reassign. A pair of braces limits where the local name is visible.

## Apply and verify

In DocuFlow we will translate rejection into a client error. Returning a marker keeps this function easy to reuse but every caller must check it. Move the type check below `trim` and run again. The number has no such method and causes a TypeError. Restore the guard.

Add a fourth case containing `' A  B '`. Which spaces survive? Both internal spaces. Decide whether treating them as significant could create confusing duplicates. Write a test case for your decision before changing the function.
