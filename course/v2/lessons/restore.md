## Decide how much history you can lose

A recovery point objective bounds tolerated data loss. A recovery time objective bounds downtime. A daily logical backup alone cannot guarantee a five-minute recovery point. For tighter goals use managed point-in-time recovery or continuous archiving and rehearse it. The database stores keys while the bucket stores bytes. A successful database restore can still leave every download broken.

## Restore to a separate database

In `docuflow-lab` use only your disposable Compose project with PostgreSQL 17. Run once with an unused database name and an unused dump filename. Keep the backup outside Git.

```bash
umask 077
docker compose exec -T db pg_dump -U postgres -Fc flow > ../flow-drill.dump
docker compose exec db createdb -U postgres flow_drill
docker compose exec -T db pg_restore -U postgres --exit-on-error -d flow_drill < ../flow-drill.dump
docker compose exec db psql -U postgres -d flow_drill -c 'SELECT count(*) FROM migrations'
docker compose exec db psql -U postgres -d flow_drill -c 'SELECT status,count(*) FROM documents GROUP BY status'
```

Expect six applied migrations at release and counts matching the source at backup time. The custom dump format works with pg_restore. Disabling the pseudo-terminal preserves binary bytes. An existing destination is a reason to select a fresh name. Avoid overwriting the source.

## Rehearse an incident

Set an external health monitor and alert on sustained errors, rising tail latency, failed deliveries and age of the oldest queued item. On a spike, note the time, scope and last change. Compare the external probe with the private readiness result and correlate request IDs. Freeze releases. If a new image caused the problem, start the previous known-good image on a different loopback port, check readiness, switch Caddy upstream and drain the bad version.

An old image may fail against a destructive schema change. Expand the schema first, deploy compatible code, backfill, then remove obsolete columns in a later release. A rollback then usually needs only a traffic switch. If data changed incorrectly, restore to an isolated target and reconcile writes before switching.

## Prove recovery beyond SQL

Retain encrypted backups and object versions separately with restricted access. In a recovery environment disable outbound hooks and avoid replaying old sessions. Restore matching objects, compare digests and run the cross-tenant checks again. Record elapsed recovery time and the newest recovered document. Why is a green health probe insufficient? It tests one route, while missing objects and stale permissions affect the user journey.
