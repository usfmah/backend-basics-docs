## Count the repeated work

A dashboard requests one count per status every second. A hundred clients looking at the same workspace can trigger a hundred equivalent aggregations per second. A cache keeps a reusable answer. Before adding it, record the cost of GROUP BY with EXPLAIN ANALYZE and count how often the same workspace repeats. If calls rarely overlap, the extra network hop may cost more.

## Observe a miss and a hit

In `docuflow-lab` apply the [search design](/lesson/search) and add the optional shared counts cache in the panel. Run these with Node 24 and the existing Compose project.

```bash
npm install redis@6.4.0
docker compose up -d --wait
source local.sh
node migrate.mjs
docker compose exec cache redis-cli SET practice:counts 7 EX 10
docker compose exec cache redis-cli GET practice:counts
docker compose exec cache redis-cli TTL practice:counts
npm test
```

Check the dependency version against the panel. SET should acknowledge with OK. GET returns 7 and TTL shows remaining seconds. Repeat GET after ten seconds and expect nil. Redis may evict a key earlier under a configured memory policy. A missing key is normal.

## Follow cache-aside

Authenticate and authorize first. Read a key containing the workspace. On a miss query PostgreSQL, store the grouped counts with a ten-second lifetime, then return them. On a hit skip aggregation. The response includes source so the test can distinguish paths. Expect six passing tests, including a search and a repeated count. The panel uses a client with reconnect disabled. If Redis is absent at startup, restart the app after restoring it to resume caching.

Deleting a key after a write reduces staleness, but a slow reader can repopulate the old value after deletion. Versioned keys offer more control. The lab accepts stale counts. Permissions and signed URLs never come from this cache.

## Test a cold start

Stop the API, run `docker compose stop cache` and restart it with `npm start`. Expect the database fallback for counts. Restore with `docker compose start cache` before tests. What if fifty clients miss together? All may query at once. Coalescing concurrent loads per key trades implementation complexity for fewer duplicate requests.
