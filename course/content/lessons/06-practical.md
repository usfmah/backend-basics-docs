## What We Are Building in This Lesson & Why

In [Lesson 05 — Concepts](/lesson/05-concepts), Sriniously traced how a real browser request travels through DNS, a firewall, and Nginx to reach a Node.js server listening on `localhost:3001`, and he tested it directly with `curl localhost:3001/users`.

Today, **you** will boot your very first live **DocuFlow** backend server on `localhost:3000`, create a real production-style **`GET /health`** endpoint, and talk to it from your terminal using `curl`!

If you have never written a NestJS controller before, don't worry—we will walk through every single line together.

---

## Plain-English Primer: Your First Two NestJS Concepts

Before writing code, here are the only two NestJS building blocks you need today:

1. **Controller (`@Controller(...)`):** Think of a controller as the **Front Desk** from Lesson 02. Its job is to listen for incoming HTTP requests on a specific URL path (like `/health`) and return a response.
2. **Route Decorator (`@Get()`):** Placed right above a method inside a controller. It tells NestJS: *"When someone sends an HTTP `GET` request to this path, run this function and send its return value back as JSON."*

> [!TIP]
> **Read the Official Docs (5 minutes):** Skim the first two sections of [NestJS Controllers](https://docs.nestjs.com/controllers) ("Routing" and "Request object"). Notice how `@Controller('cats')` maps to `/cats`—we are going to do the exact same thing with `@Controller('health')`!

---

## Requirements & Expected Behavior

1. Boot your starter NestJS server and see the default `Hello World!` response in your browser and with `curl`.
2. Create a dedicated **`HealthController`** (`src/health/health.controller.ts`) that responds to `GET /health` with JSON:
   ```json
   {
     "status": "ok",
     "service": "docuflow",
     "uptimeSeconds": 14,
     "timestamp": "2026-01-15T10:00:00.000Z"
   }
   ```
3. Register `HealthController` inside `src/app.module.ts`.
4. Print a clear startup message in `src/main.ts` showing the exact `http://localhost:<port>` URL your server is listening on.

---

## Step-by-Step Implementation Guidance

### Step 1 — Boot the Starter Server First

Inside your `docuflow/` folder, start the server in watch mode (it automatically restarts whenever you save a file):

```bash
npm run start:dev
```

Open a **second** terminal window and send your very first HTTP request to your own server:

```bash
curl -i http://localhost:3000/
```

Look closely at the output! Because you passed `-i` (include headers), `curl` shows you:
- `HTTP/1.1 200 OK` (the status line)
- Response headers like `X-Powered-By: Express`, `Content-Type`, `Content-Length`, and `ETag`
- A blank line, followed by the body (`Hello World!`)

That's the exact raw HTTP anatomy Sriniously talked about—coming straight from your own machine!

### Step 2 — Create `src/health/health.controller.ts` (Lead by Example)

Why do almost all real backend services have a `GET /health` endpoint? Because load balancers, Docker, and cloud platforms (like AWS) ping `/health` every few seconds to check if your server is alive.

Create a new folder `src/health/` and a new file `src/health/health.controller.ts`. Here is the complete first controller so you can see every NestJS piece clearly:

```typescript
import { Controller, Get } from '@nestjs/common';

// Tells NestJS: every route in this class starts with "/health"
@Controller('health')
export class HealthController {
  // Tells NestJS: handle HTTP GET requests to "/health"
  @Get()
  checkHealth() {
    // When you return a plain JS object, NestJS automatically converts it to JSON!
    return {
      status: 'ok',
      service: 'docuflow',
      uptimeSeconds: Math.floor(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }
}
```

### Step 3 — Wire `HealthController` into `src/app.module.ts`

NestJS only knows about controllers that are registered inside a Module. Open `src/app.module.ts`, import `HealthController`, and add it to the `controllers` array:

```typescript
import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { HealthController } from './health/health.controller';

@Module({
  imports: [],
  controllers: [AppController, HealthController],
  providers: [AppService],
})
export class AppModule {}
```

Save the file. Because `npm run start:dev` is running, watch your first terminal—NestJS will automatically recompile and log `Mapped {/health, GET} route`!

### Step 4 — Log the Startup URL in `src/main.ts`

Open `src/main.ts` and update `bootstrap()` so it reads `PORT` into a variable and logs a clear message once `app.listen(port)` finishes:

```typescript
const port = Number(process.env.PORT ?? 3000);
await app.listen(port);
console.log(`DocuFlow is running at http://localhost:${port}`);
```

---

## Exercises & Independent Challenges

### Exercise 1 — Add a Second Field Yourself
Modify `checkHealth()` in `src/health/health.controller.ts` so the JSON response also includes:
- `"version": "0.1.0"`
- `"environment": process.env.NODE_ENV ?? "development"`

Save and verify the new fields appear in `curl -i http://localhost:3000/health`.

### Exercise 2 — Run on a Different Port (Just Like Production!)
Stop your server (`Ctrl + C`) and start it on port `3001` **without changing a single line of code**:

```bash
PORT=3001 npm run start:dev
```
*(On Windows PowerShell: `$env:PORT=3001; npm run start:dev`)*

Now test `curl -i http://localhost:3001/health`. Notice how the same code runs on any port—just like Sriniously's EC2 backend running on `localhost:3001` behind Nginx!

### Exercise 3 — See What Happens When a Route Doesn't Exist
Run `curl -i http://localhost:3000/does-not-exist`. What HTTP status code and JSON body does NestJS return automatically?

---

## Testing & Verification Instructions

Run these checks while your server is running on port `3000`:

```bash
# 1. Inspect raw HTTP headers + JSON body of /health
curl -i http://localhost:3000/health

# 2. Call /health twice, 3 seconds apart, and watch uptimeSeconds increase
sleep 3 && curl -s http://localhost:3000/health

# 3. Verify unknown routes return 404 Not Found
curl -i http://localhost:3000/unknown-path
```

---

## Acceptance Criteria

- [ ] `npm run start:dev` starts DocuFlow cleanly and logs `http://localhost:3000`.
- [ ] `curl -i http://localhost:3000/health` returns `HTTP/1.1 200 OK` and `Content-Type: application/json; charset=utf-8`.
- [ ] The JSON response contains `status`, `service`, `uptimeSeconds`, `timestamp`, plus my added `version` and `environment` fields.
- [ ] I successfully ran DocuFlow on port `3001` using the `PORT` environment variable.
- [ ] I read the opening sections of [NestJS Controllers](https://docs.nestjs.com/controllers).
- [ ] I committed my changes to Git (`feat: add GET /health endpoint`).
