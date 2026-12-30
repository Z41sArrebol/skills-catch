import "../src/env.mjs";
import { runPipeline } from "../src/pipeline.mjs";

const reanalyze = process.argv.includes("--reanalyze");
const skipCrawl = process.argv.includes("--skip-crawl");
const started = Date.now();

runPipeline({ reanalyze, skipCrawl })
  .then((stats) => {
    console.log(`\nPipeline finished in ${((Date.now() - started) / 1000).toFixed(1)}s:`);
    console.log(JSON.stringify(stats, null, 2));
    process.exit(0);
  })
  .catch((err) => {
    console.error("Pipeline crashed:", err);
    process.exit(1);
  });
