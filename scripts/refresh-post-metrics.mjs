import { refreshPostMetrics } from "../src/post-metrics.mjs";

const platforms = process.argv.slice(2).filter((s) => !s.startsWith("--"));
const summary = await refreshPostMetrics({
  ...(platforms.length ? { platforms } : {}),
  onLog: (msg) => console.log(msg),
});
console.log("done:", JSON.stringify(summary));
process.exit(0);
