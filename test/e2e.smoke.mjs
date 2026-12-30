import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const externalUrl = (process.env.SMOKE_URL || "").replace(/\/+$/, "");
let tmpDir = "";
let server = null;
let db = null;
let baseUrl = externalUrl;

if (!externalUrl) {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sc-smoke-"));
  process.env.SKILLS_CATCH_DATA_DIR = tmpDir;
  process.env.KIMI_API_KEY = "";
  process.env.GITHUB_TOKEN = "";
  process.env.ADMIN_TOKEN = "smoke-only-admin-token";
  process.env.ALLOW_LOCAL_ADMIN = "0";
  process.env.SEARCH_DAILY_PER_IP = "1000";
  process.env.CRAWL_CRON = "20 3 * * 1";

  db = await import("../src/db.mjs");
  const { createAppServer } = await import("../src/server.mjs");

  const now = new Date().toISOString();
  const seed = (id, opts) => {
    const md = opts.md || `# ${opts.name}\n\n## Usage\n${opts.summary}\n\nRun bash scripts locally to inspect and generate reports.\n`;
    db.upsertSkill({
      id,
      repo: `example/${opts.repoName || id}`,
      path: `skills/${id}/SKILL.md`,
      name: opts.name || id,
      summary: opts.summary,
      category: opts.category || "dev",
      tags: opts.tags || ["测试"],
      needs: opts.needs || ["测试需求"],
      install_cmd: `npx skills add example/${opts.repoName || id} --skill ${opts.name || id}`,
      clients: ["claude", "codex"],
      deps: opts.deps || [],
      security: "本地运行前请自行审查脚本",
      runtime: opts.runtime || "script",
      skill_md: md,
      stars: opts.stars || 500,
      repo_desc: "example repository",
      pushed_at: now,
      discovery: "social",
    });
  };

  seed("sec-audit-demo", {
    name: "sec-audit",
    summary: "审查代码里的安全漏洞与越权风险并输出结构化报告",
    category: "security",
    tags: ["安全审计", "代码审查"],
    needs: ["代码安全审查", "漏洞扫描"],
    stars: 4200,
    deps: ["Shell 命令"],
    md: "# sec-audit\n\n## Usage\nRun `bash scan.sh` to scan source code for vulnerabilities.\nWrite the report to a file in the output directory.\n",
  });
  seed("sec-hardening-demo", {
    name: "security-hardening",
    summary: "对服务端接口做权限加固与凭证边界检查",
    category: "security",
    tags: ["安全加固"],
    needs: ["安全加固"],
    stars: 1800,
  });
  seed("pdf-excel-demo", {
    name: "pdf-table-extract",
    summary: "从 PDF 中提取表格并导出为 Excel 文件",
    category: "office",
    tags: ["PDF", "Excel"],
    needs: ["PDF 表格提取"],
    stars: 9000,
    runtime: "prompt+script",
    md: "# pdf-table-extract\n\nExtract tables from a local PDF file and write an Excel workbook to disk.\n\n```bash\npython extract.py input.pdf out.xlsx\n```\n",
  });
  for (let i = 1; i <= 35; i++) {
    seed(`dev-skill-${i}`, {
      name: `dev-helper-${i}`,
      summary: `辅助开发者完成 Git 分支整理与测试编写的示例技能 ${i}`,
      category: i % 3 === 0 ? "data" : "dev",
      tags: ["Git", "测试"],
      needs: ["分支管理"],
      stars: 200 + i * 10,
      runtime: i % 4 === 0 ? "prompt" : "script",
    });
  }
  for (let i = 1; i <= 4; i++) {
    db.upsertPost({
      id: `post-${i}`,
      platform: ["x", "reddit", "github", "hackernews"][i - 1],
      title: `推荐一个实用的 Agent Skill 仓库合集 ${i}`,
      url: `https://example.com/post/${i}`,
      author: `author${i}`,
      content: "整理了最近常用的代码审查和文档处理技能，附 GitHub 链接与实测体验。",
      score: 120 + i,
      created_at: now,
    });
  }
  db.linkMention("sec-audit-demo", "post-1", "适合代码安全审查");
  db.linkMention("pdf-excel-demo", "post-2", "PDF 转 Excel");
  db.bumpIndexEpoch();

  server = createAppServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
}

const { chromium } = await import("playwright-core");
const { findChromeExecutable } = await import("../src/env.mjs");
const executablePath = findChromeExecutable();
if (!executablePath) {
  console.error("Smoke test requires Chrome or Chromium (set CHROME_PATH if not in a standard location).");
  if (server) await new Promise((r) => server.close(r));
  if (db) db.default.close();
  process.exit(2);
}

const browser = await chromium.launch({ executablePath, headless: true });
const failures = [];
const pageErrors = [];

function check(cond, message) {
  if (cond) console.log(`  ok - ${message}`);
  else {
    console.error(`  FAIL - ${message}`);
    failures.push(message);
  }
}

async function expectNoEmojiAndOverflow(page, label) {
  const res = await page.evaluate(() => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let emoji = 0, node;
    while ((node = walker.nextNode())) {
      if (emojiRe.test(node.nodeValue || "")) emoji++;
    }
    return {
      emoji,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      titleSubtitleText: document.querySelectorAll(".hero-subtitle, .page-subtitle, .hero-desc").length,
    };
  });
  check(res.emoji === 0, `${label}: 页面无 emoji`);
  check(!res.overflowX, `${label}: 无横向溢出`);
  check(res.titleSubtitleText === 0, `${label}: 无宣传式副标题区块`);
}

try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.waitForSelector("#cardGrid .skill-card");
  const initialCount = await page.locator("#cardGrid .skill-card").count();
  check(initialCount === 30, `首页默认分页加载 30 张卡片（实际 ${initialCount}）`);
  check(await page.locator("#skillsMoreBtn").isVisible(), "存在更多结果时展示加载更多按钮");
  await expectNoEmojiAndOverflow(page, "桌面首页");

  const apiList = await page.evaluate(() => fetch("/api/skills?limit=5").then((r) => r.json()));
  check(apiList.items.every((s) => !("skillMd" in s)), "列表接口不返回 skill_md 正文");

  if (!externalUrl) {
    await page.locator("#skillsMoreBtn").click();
    await page.waitForFunction(() => document.querySelectorAll("#cardGrid .skill-card").length > 30);
    const afterMore = await page.locator("#cardGrid .skill-card").count();
    check(afterMore === 38, `加载更多追加剩余卡片至全部 38 条（实际 ${afterMore}）`);
    check(!(await page.locator("#skillsMoreBtn").isVisible()), "全部加载后隐藏加载更多按钮");
  }

  await page.locator('#categoryList .side-item[data-cat="office"]').click();
  await page.waitForFunction(() => new URLSearchParams(location.search).get("cat") === "office");
  await page.waitForFunction(() => [...document.querySelectorAll("#cardGrid .card-foot")].every((el) => el.textContent.includes("文档办公")));
  check(true, "侧边栏分类筛选生效并同步到 URL");

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.waitForSelector("#cardGrid .skill-card");

  let searchReqBody = null;
  page.on("request", (req) => {
    if (req.url().endsWith("/api/search") && req.method() === "POST") searchReqBody = req.postDataJSON();
  });
  const searchQuery = externalUrl ? "代码审查" : "把 PDF 里的表格提取成 Excel";
  await page.locator("#topSearchInput").fill(searchQuery);
  const searchRespPromise = page.waitForResponse((r) => r.url().endsWith("/api/search") && r.request().method() === "POST");
  await page.locator("#aiSearchBtn").click();
  const searchResp = await searchRespPromise;
  const searchJson = await searchResp.json();
  await page.waitForSelector("#searchBanner:not(.hidden)");
  await page.waitForFunction(() => document.getElementById("sbModeBadge").textContent.includes("零 Token"));
  check(searchReqBody && searchReqBody.ai === false, "默认搜索请求显式 ai:false（零 Token）");
  check(searchJson.mode === "local" && searchJson.aiRequested === false, "后端返回本地检索模式且未请求模型");
  check(new URL(page.url()).searchParams.get("q") === searchQuery, "搜索词同步到 URL 参数 q");
  check(await page.locator("#sbAiRerankBtn").isVisible(), "搜索栏提供显式「AI 深度精排」按钮而非自动扣费");
  check(await page.locator("#cardGrid .skill-card .mt-tag, #cardGrid .matched-row, #cardGrid .skill-card").count() > 0, "搜索结果正常渲染");
  await expectNoEmojiAndOverflow(page, "本地搜索");

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#searchBanner:not(.hidden)");
  await page.waitForFunction(() => document.querySelectorAll("#cardGrid .skill-card").length > 0 && document.getElementById("sbModeBadge").textContent.includes("零 Token"));
  check(true, "刷新页面后从 URL 恢复搜索结果");

  await page.locator("#sbClearBtn").click();
  await page.waitForSelector("#searchBanner.hidden", { state: "attached" });
  await page.waitForSelector("#cardGrid .skill-card");

  const firstTitle = page.locator("#cardGrid .card-title").first();
  await firstTitle.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("#skillDrawer:not(.hidden)");
  await page.waitForSelector("#skillDrawer .cap-list");
  const drawerState = await page.evaluate(() => ({
    role: document.getElementById("skillDrawer").getAttribute("role"),
    ariaModal: document.getElementById("skillDrawer").getAttribute("aria-modal"),
    inertBg: document.querySelector(".shell").hasAttribute("inert"),
    focusInside: document.getElementById("skillDrawer").contains(document.activeElement),
    hasCapStatus: document.querySelectorAll("#skillDrawer .cap-status").length >= 5,
  }));
  check(drawerState.role === "dialog" && drawerState.ariaModal === "true" && drawerState.inertBg, "抽屉具备 dialog/aria-modal 语义且背景 inert");
  check(drawerState.focusInside, "打开抽屉后焦点移入抽屉内");
  check(drawerState.hasCapStatus, "详情展示能力证据状态列表");

  for (let i = 0; i < 18; i++) {
    await page.keyboard.press("Tab");
    const inside = await page.evaluate(() => document.getElementById("skillDrawer").contains(document.activeElement));
    if (!inside) { check(false, `第 ${i + 1} 次 Tab 焦点保持在抽屉内`); break; }
  }
  check(true, "连续 Tab 18 次焦点未逃逸到背景页面");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.getElementById("skillDrawer").classList.contains("hidden"));
  const restored = await page.evaluate(() => document.activeElement?.classList.contains("card-title"));
  check(restored, "Escape 关闭抽屉并恢复触发元素焦点");
  check(await page.evaluate(() => !document.querySelector(".shell").hasAttribute("inert")), "关闭抽屉后背景解除 inert");

  await page.locator('#mainNav .seg-btn[data-view="posts"]').click();
  await page.waitForSelector("#view-posts.active .post-item");
  check(await page.locator("#view-posts.active .post-item").count() > 0, "推荐帖子流正常加载");

  await page.goto(`${baseUrl}?view=sources`, { waitUntil: "networkidle" });
  await page.waitForSelector("#view-sources.active .src-cell");
  check(await page.locator("#sourceSummaryGrid .src-cell").count() === 8, "URL 直开数据源页正确激活视图且格子完整补齐");
  await expectNoEmojiAndOverflow(page, "桌面数据源页");

  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 } });
  mobile.on("pageerror", (e) => pageErrors.push(e.message));
  await mobile.goto(baseUrl, { waitUntil: "networkidle" });
  await mobile.waitForSelector("#cardGrid .skill-card");
  const mInfo = await mobile.evaluate(() => ({
    cardTop: document.querySelector(".skill-card").getBoundingClientRect().top,
    sidebarHidden: getComputedStyle(document.getElementById("sidebarListWrap")).display === "none",
    filterVisible: document.getElementById("mobileFilterBtn").getBoundingClientRect().width > 0,
  }));
  check(mInfo.sidebarHidden && mInfo.filterVisible, "手机端默认收起筛选栏并提供筛选按钮");
  check(mInfo.cardTop < 420, `手机端首屏直接露出技能卡片（首卡顶部 ${Math.round(mInfo.cardTop)}px）`);
  await expectNoEmojiAndOverflow(mobile, "手机首页");

  await mobile.locator("#mobileFilterBtn").click();
  check(await mobile.locator("#sidebarListWrap").isVisible(), "点击筛选按钮展开移动端筛选面板");
  await mobile.locator('#categoryList .side-item[data-cat="security"]').click();
  await mobile.waitForFunction(() => new URLSearchParams(location.search).get("cat") === "security");
  check(!(await mobile.locator("#sidebarListWrap").isVisible()), "选择分类后自动收起移动端筛选面板");
  await mobile.waitForFunction(() => document.getElementById("feedInlineTitle").textContent.includes("安全测试"));
  check(true, "移动端分类切换正常更新列表");

  await mobile.locator("#navToggleBtn").click();
  await mobile.locator('#navMenuPop [data-mview="posts"]').click();
  await mobile.waitForSelector("#view-posts.active");
  check(new URL(mobile.url()).searchParams.get("view") === "posts", "窄屏菜单可进入推荐帖子流并同步 URL");

  await mobile.locator("#navToggleBtn").click();
  await mobile.locator('#navMenuPop [data-mview="sources"]').click();
  await mobile.waitForSelector("#view-sources.active .src-cell");
  await expectNoEmojiAndOverflow(mobile, "手机数据源页");

  check(pageErrors.length === 0, `全流程无未捕获 JS 异常（${pageErrors.length ? pageErrors.join("; ") : "0"}）`);
} finally {
  await browser.close();
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  if (db) {
    db.default.close();
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

if (failures.length) {
  console.error(`\nSmoke test FAILED (${failures.length}): ${failures.join("; ")}`);
  process.exit(1);
}
console.log("\nSmoke test PASSED.");
