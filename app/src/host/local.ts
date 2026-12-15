import { runnerLauncher, runnerDatabase } from "../../../packages/runtime/js/runner";
import { endpoint } from "./endpoint";

export const launchLocalWorker = runnerLauncher(endpoint);
export const openRunnerDatabase = runnerDatabase(endpoint);
