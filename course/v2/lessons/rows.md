## Give facts one home

If a workspace name appears in every document, renaming the workspace requires many coordinated updates. A relational database stores rows in tables with named columns. A primary key uniquely identifies a row. A foreign key requires a matching referenced row. Normalization separates facts according to what determines them.

## Start a disposable database

Install Docker Engine with Compose v2 or Docker Desktop and start it locally. An image packages software, a container runs it, and a volume can keep data after the container stops. Use a separate practice instance for the next three lessons. Docker needs network access for the first image pull.

```bash
docker run -d --name flow-sql -e POSTGRES_PASSWORD=localonly postgres:17-alpine
docker exec flow-sql pg_isready -U postgres
docker exec -it flow-sql psql -U postgres
```

Wait until the second command reports accepting connections, retrying it if necessary. The third opens a SQL terminal inside the container. No host port is published. If the container name is already in use, reconnect to your own existing lab. Enter the following at the psql prompt.

```sql
CREATE TABLE spaces (id text PRIMARY KEY, name text NOT NULL);
CREATE TABLE papers (
  id integer PRIMARY KEY,
  space text NOT NULL REFERENCES spaces(id),
  title text NOT NULL,
  UNIQUE(space,title)
);
INSERT INTO spaces VALUES ('a','Acme'),('g','Globex');
INSERT INTO papers VALUES (1,'a','Rent'),(2,'g','Rent');
SELECT s.name,p.title FROM spaces s JOIN papers p ON p.space=s.id
WHERE s.id='a';
```

Expect one row pairing Acme and Rent. JOIN matches a paper to its workspace. WHERE selects only Acme. UNIQUE checks the combination, so the same title in Globex is legal. The database enforces these rules for all writers.

## Test the boundary

Try inserting a third paper under a nonexistent workspace. Expect a foreign-key violation. Repeat with a duplicate title in Acme. Which error changes? The unique constraint now rejects it. Keep the tables for the next lesson. DocuFlow uses a workspace slug directly and membership rows for authorization. The small schema here illustrates what an independent workspace catalog could enforce.
