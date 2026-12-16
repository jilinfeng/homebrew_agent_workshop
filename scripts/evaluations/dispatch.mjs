import { checkMemories } from "../../src/capabilities/memory-organizer.js";
import { setTimeout as delay } from "node:timers/promises";
while (true) {
  await checkMemories(AbortSignal.timeout(56000), {}, true);
  await delay(130);
}
