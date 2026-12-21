## Separate a user from a workspace

A valid login answers who is asking. Authorization decides whether that person can perform this operation in this workspace. In role-based access control (RBAC), permissions are grouped by role. A role belongs to the membership. Alex may write in Acme and only read in Globex.

## Write the policy before the guard

Save `flow-lab/access.mjs`. Run `node access.mjs` with Node 24.

```js
import assert from 'node:assert/strict'
const roles = new Map([['acme','writer'],['globex','reader']])
function may(space, method) {
  const role = roles.get(space)
  return role === 'writer' || (role === 'reader' && ['GET','HEAD'].includes(method))
}
assert.equal(may('acme','POST'), true)
assert.equal(may('globex','POST'), false)
assert.equal(may('unknown','GET'), false)
console.log('policy passed')
```

Expect policy passed. Explicitly testing reader membership prevents a missing role from gaining read access. This policy assumes every operation in this controller is suitable for a writer. Put administration elsewhere.

## Implement and test both boundaries

In `docuflow-lab` add migrations/002.sql, invite.mjs, the session controller and Access guard using the panel. Register the classes in DocumentsModule. Apply UseGuards to DocumentsController. The guard joins the session digest to a current membership and checks the requested workspace. The repository must also filter the resource by workspace, even for users who belong to both.

```bash
source local.sh
node migrate.mjs
npm test
read -rs INITIAL_PASSWORD
INITIAL_PASSWORD="$INITIAL_PASSWORD" node invite.mjs alex acme writer
unset INITIAL_PASSWORD
PORT=3300 npm start
```

When read waits silently, type a unique disposable password of 15–256 characters and press Enter. Provisioning creates a new account once. Expect four passing tests. In another terminal try `curl -i http://127.0.0.1:3300/api/v1/workspaces/acme/documents`. Expect 401. A valid reader trying POST gets 403. This guard also returns 403 for a correctly shaped token that has been revoked. Stop the server before further changes.

## Find a missing assertion

Extend the test by granting the writer membership in both workspaces. Request a document from Acme using the Globex path. Expect 404 even though the guard allows the request. Which layer produced that result? Only the scoped repository knows which workspace owns the record.
