## Who calls our function?

Our small server owns every route decision. Adding more decisions to one callback makes dependencies hard to see. Nest registers controllers to translate HTTP into calls. A provider is an object the framework can construct and supply. A module declares which controllers and providers belong together. Dependency injection means the creator supplies a collaborator to a constructor so that the receiving class can focus on using it.

## Isolate injection first

Save `nest.mjs` in `flow-lab` and run `node nest.mjs` with Node 24.

```js
class Health {
  constructor(clock) { this.clock = clock }
  check() { return { uptime: this.clock() } }
}
console.log(new Health(() => 12).check())
```

Expect uptime 12. The clock is a function here. A real clock changes between assertions. Passing a predictable replacement lets the test control time.

## Start DocuFlow in your editor

In a sibling directory start a project using the **package and configuration files** in the comparison panel. Create directories as shown. Keep the files under version control. Node 24 and npm are sufficient. The reference repository starts from an existing app, so its first tag also includes a legacy documents module. Leave documents out of your own AppModule until the next phase. Never expose that early API publicly.

```bash
mkdir ../docuflow-lab
cd ../docuflow-lab
npm install
```

Write `src/health/health.controller.ts` with a class decorated by `@Controller('health')`. Define a method decorated with `@Get()` returning an object whose status is ok. A decorator attaches information Nest reads during startup. Register the controller in HealthModule, import HealthModule in AppModule, then call NestFactory.create in `src/main.ts`. Use the panel to check the exact imports. Local ESM imports end in `.js` because Node runs the output. Leave the existing health test as the first acceptance condition.

```bash
npm test
PORT=3300 npm start
```

Expect a passing health test, then a running process. In another terminal run `curl -i http://127.0.0.1:3300/health`. Expect 200 and a JSON object. Stop the process with Ctrl+C. The test builds first so Nest sees emitted decorator metadata. A missing controller registration gives 404 even when the file exists.

## Trace and check

A request passes through middleware (code around the request), guards (permission checks), pipes (input conversion or validation), then the controller. Interceptors can wrap handler execution and exception filters translate errors. Add a service that supplies uptime and inject it through the constructor. Remove its provider registration. Why does boot fail before a request? Nest builds the dependency graph at startup and cannot construct the controller.
