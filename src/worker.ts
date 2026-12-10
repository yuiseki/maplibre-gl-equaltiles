/// <reference lib="webworker" />
/** Entry point of the worker that builds tiles off the main thread. */
import { createWorkerHandler, type WorkerRequest } from "./backend.js";

const scope = self as unknown as DedicatedWorkerGlobalScope;
const handle = createWorkerHandler((msg, transfer) => scope.postMessage(msg, transfer ?? []));
scope.onmessage = (ev: MessageEvent<WorkerRequest>) => { void handle(ev.data); };
