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
  db.upsertPost({
    id: "post-dup-md",
    platform: "x",
    title: "实测这个 PDF 解析 Skill",
    url: "https://example.com/post/dup-md",
    author: "dupcheck",
    content: "https://t.co/abc123\n**实测这个 PDF 解析 Skill** —— 支持扫描件表格提取与批量导出，实测识别率很高。",
    score: 88,
    created_at: now,
  });
  db.upsertPost({
    id: "post-title-only",
    platform: "reddit",
    title: "纯标题推荐技能合集",
    url: "https://example.com/post/title-only",
    author: "dupcheck2",
    content: "## 纯标题推荐技能合集",
    score: 42,
    created_at: now,
  });
  db.linkMention("sec-audit-demo", "post-1", "适合代码安全审查");
  db.linkMention("pdf-excel-demo", "post-2", "PDF 转 Excel");
  db.linkMention("pdf-excel-demo", "post-dup-md", "PDF 解析推荐");
  db.linkMention("pdf-excel-demo", "post-title-only", "合集提及");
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
  const unnamedHomeBtns = await page.evaluate(() => [...document.querySelectorAll("#cardGrid button")]
    .filter((b) => !(b.getAttribute("aria-label") || b.textContent || "").trim()).length);
  check(unnamedHomeBtns === 0, "首页卡片所有按钮均有可访问名称");
  check(await page.locator("#toast").getAttribute("role") === "status", "Toast 具备 role=status 播报属性");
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

  await page.locator('#categoryStrip [data-strip-cat="office"]').click();
  await page.waitForFunction(() => new URLSearchParams(location.search).get("cat") === "office");
  await page.waitForFunction(() => [...document.querySelectorAll("#cardGrid .card-foot")].every((el) => el.textContent.includes("文档办公")));
  check(await page.locator('#categoryStrip [data-strip-cat="office"]').evaluate((el) => el.classList.contains("active")), "顶部横向分类条筛选生效、高亮并同步到 URL");

  await page.locator("#mobileFilterBtn").click();
  check(await page.locator("#sidebarListWrap").isVisible() && !(await page.locator("#mobileFilterBackdrop").isHidden()), "桌面点击筛选按钮打开筛选抽屉与遮罩");
  await page.keyboard.press("Escape");
  check(!(await page.locator("#sidebarListWrap").isVisible()), "Escape 关闭桌面筛选抽屉");

  {
    const warmCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const warmPage = await warmCtx.newPage();
    const staleErrors = [];
    warmPage.on("pageerror", (e) => staleErrors.push(e.message));
    await warmPage.route("**/*", (route) => {
      const u = new URL(route.request().url());
      if (u.pathname === "/") {
        return route.fulfill({
          status: 200,
          contentType: "text/html; charset=utf-8",
          headers: { "cache-control": "no-cache" },
          body: `<!doctype html><html><head><link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/fonts.css"></head><body><header class="topbar"><div class="brand">old</div></header><aside class="sidebar" id="sidebarListWrap"></aside><main class="main"><div id="cardGrid"></div></main><script src="/icons-data.js"></script><script type="module" src="/app.js"></script></body></html>`,
        });
      }
      if (u.pathname === "/style.css") {
        return route.fulfill({
          status: 200,
          contentType: "text/css",
          headers: { "cache-control": "public, max-age=3600" },
          body: ".sidebar { position: sticky !important; display: flex !important; } .card-grid { display: block !important; }",
        });
      }
      if (u.pathname === "/app.js") {
        return route.fulfill({
          status: 200,
          contentType: "application/javascript",
          headers: { "cache-control": "public, max-age=3600" },
          body: "document.getElementById('nonexistentLegacyNode').onclick = () => {};",
        });
      }
      return route.continue();
    });
    await warmPage.goto(baseUrl, { waitUntil: "networkidle" });
    check(staleErrors.length === 1, "缓存升级回归：已注入会报错的旧版 app.js 与旧版 CSS 缓存");
    await warmPage.unroute("**/*");
    await warmPage.goto(baseUrl, { waitUntil: "networkidle" });
    await warmPage.waitForSelector("#cardGrid .skill-card");
    const afterUpgrade = await warmPage.evaluate(() => ({
      cards: document.querySelectorAll("#cardGrid .skill-card").length,
      sidebarHidden: getComputedStyle(document.getElementById("sidebarListWrap")).display === "none",
      catPills: document.querySelectorAll("#categoryStrip [data-strip-cat]").length,
      sideCats: document.querySelectorAll("#categoryList .side-item").length,
      synced: document.getElementById("sideLastSync").textContent !== "尚未同步",
    }));
    check(afterUpgrade.cards === 30 && afterUpgrade.sidebarHidden && afterUpgrade.catPills >= 4 && afterUpgrade.sideCats >= 4 && afterUpgrade.synced,
      `浏览器存有旧版 1 小时缓存时普通刷新即可完整加载新版页面（卡片 ${afterUpgrade.cards}，侧栏收起=${afterUpgrade.sidebarHidden}，分类胶囊 ${afterUpgrade.catPills}，同步文案=${afterUpgrade.synced}）`);
    check(staleErrors.length === 1, `普通刷新后不再触发旧版 JS 报错（异常数 ${staleErrors.length}）`);
    await warmCtx.close();
  }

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
  const searchCardCount = await page.locator("#cardGrid .skill-card").count();
  const searchDomState = searchCardCount > 0 ? "" : JSON.stringify({
    total: searchJson.total,
    items: searchJson.items?.length,
    tiers: searchJson.facets?.tiers,
    body: searchReqBody,
    empty: await page.locator("#emptyState").isVisible(),
    notice: await page.locator("#searchTierNotice").innerText(),
  });
  check(searchCardCount > 0, `搜索结果正常渲染${searchDomState ? "（现场 " + searchDomState + "）" : ""}`);
  await expectNoEmojiAndOverflow(page, "本地搜索");

  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector("#searchBanner:not(.hidden)");
  await page.waitForFunction(() => document.querySelectorAll("#cardGrid .skill-card").length > 0 && document.getElementById("sbModeBadge").textContent.includes("零 Token"));
  check(true, "刷新页面后从 URL 恢复搜索结果");
  check(await page.locator("#resultSearchInput").inputValue() === searchQuery, "结果页内联搜索框同步当前需求词");

  await page.locator("#sbClearBtn").click();
  await page.waitForSelector("#searchBanner.hidden", { state: "attached" });
  await page.waitForSelector("#cardGrid .skill-card");

  const firstTitle = page.locator("#cardGrid .card-title a").first();
  await firstTitle.focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector("#view-detail.active #detailPageRoot .detail-wrap");
  await page.waitForSelector("#detailPageRoot .hero-install-card");
  await page.waitForFunction(() => location.pathname.startsWith("/skill/"));
  const detailState = await page.evaluate(() => ({
    inDetailMode: document.body.classList.contains("detail-mode"),
    canonicalHasSkill: document.getElementById("canonicalLink")?.href.includes("/skill/"),
    hasInstallSection: !!document.querySelector('#detailPageRoot [data-section="install"]'),
    hasEvidenceStatus: document.querySelectorAll("#detailPageRoot .ev-src, #detailPageRoot .io-row, #detailPageRoot .dl-step").length >= 3,
    h1FontSize: parseFloat(getComputedStyle(document.querySelector("#detailPageRoot .detail-hero h1")).fontSize),
    h1FontWeight: Number(getComputedStyle(document.querySelector("#detailPageRoot .detail-hero h1")).fontWeight),
  }));
  check(detailState.inDetailMode && detailState.canonicalHasSkill, "详情页独立路由打开并更新 canonical");
  check(detailState.hasInstallSection && detailState.hasEvidenceStatus, "详情页展示安装与可信证据区块");
  check(detailState.h1FontSize >= 32 && detailState.h1FontWeight >= 700, `详情页主标题层级突出（${detailState.h1FontSize}px / ${detailState.h1FontWeight}）`);
  const desktopHeroCopyTop = await page.locator("#detailHeroCopyBtn").evaluate((el) => el.getBoundingClientRect().top);
  check(desktopHeroCopyTop < 500, `桌面详情首屏即可复制安装命令（按钮顶部 ${Math.round(desktopHeroCopyTop)}px）`);
  check(await page.locator('#detailPageRoot [data-save]').getAttribute("aria-pressed") === "false", "详情收藏按钮具备 aria-pressed");
  await expectNoEmojiAndOverflow(page, "桌面详情页");

  const ssrResp = await page.evaluate(async () => {
    const r = await fetch(location.pathname);
    return { status: r.status, text: await r.text() };
  });
  check(ssrResp.status === 200 && ssrResp.text.includes('rel="canonical"') && ssrResp.text.includes("application/ld+json"), "详情页 SSR 返回 canonical 与 JSON-LD");

  await page.keyboard.press("Escape");
  await page.waitForSelector("#view-skills.active");
  check(await page.evaluate(() => !document.body.classList.contains("detail-mode")), "Escape 关闭独立详情页返回列表");

  const cardCopyCheck = await page.evaluate(() => {
    const card = document.querySelector("#cardGrid .skill-card");
    const installBtn = card?.querySelector(".card-copy-btn");
    const linkBtn = card?.querySelector(".card-link-btn");
    return {
      installText: installBtn?.textContent.trim() || "",
      installCmd: installBtn?.dataset.copy || "",
      linkText: linkBtn?.textContent.trim() || "",
      linkHref: linkBtn?.dataset.copy || "",
      titleFontWeight: Number(getComputedStyle(card.querySelector(".card-title a")).fontWeight),
      compatText: card?.querySelector(".card-compat")?.textContent.trim() || "",
    };
  });
  check(cardCopyCheck.installText.includes("安装命令") && cardCopyCheck.installCmd.startsWith("npx "), `卡片按钮明确标注安装命令（${cardCopyCheck.installText}）`);
  check(cardCopyCheck.linkText.includes("链接") && cardCopyCheck.linkHref.includes("/skill/"), `卡片提供独立的 Skill 链接复制（${cardCopyCheck.linkText}）`);
  check(cardCopyCheck.titleFontWeight >= 700 && cardCopyCheck.compatText.includes("适用"), `卡片标题粗体（${cardCopyCheck.titleFontWeight}）且标注适用客户端`);
  await page.locator("#cardGrid .skill-card .card-copy-btn").first().click();
  await page.waitForFunction(() => document.body.innerText.includes("已复制安装命令"), { timeout: 5000 });
  check(true, "点击卡片「安装命令」后提示明确说明已复制安装命令");

  const pubBoot = await page.evaluate(() => fetch("/api/bootstrap").then((r) => r.json()));
  check(pubBoot.adminEnabled === false && !pubBoot.recentRuns && !pubBoot.llmBudget, "匿名访客 bootstrap 不返回内部日志与预算字段");
  const pubHealth = await page.evaluate(() => fetch("/api/health").then((r) => r.json()));
  check(pubHealth.status === "live" && !pubHealth.checks, "匿名访客 /api/health 只返回轻量存活状态");
  const anonAdminApi = await page.evaluate(() => fetch("/api/admin/reports").then((r) => r.status));
  check(anonAdminApi === 403, "匿名访客访问管理队列被拒绝");

  await page.evaluate((t) => sessionStorage.setItem("sc_admin_token", t), process.env.ADMIN_TOKEN || "smoke-only-admin-token");
  await page.goto(`${baseUrl}?view=sources`, { waitUntil: "networkidle" });
  await page.waitForSelector("#view-sources.active .src-cell");
  await page.waitForSelector("#hpVerifyBtn");
  await page.waitForFunction(() => document.querySelectorAll("#runsTableBody tr").length >= 1);
  check(true, "管理员输入口令后可看到完整健康自检与批次历史");
  await expectNoEmojiAndOverflow(page, "管理员数据源页");
  await page.evaluate(() => sessionStorage.removeItem("sc_admin_token"));

  await page.locator('#mainNav .seg-btn[data-view="posts"]').click();
  await page.waitForSelector('#view-posts.active #postList .post-item:not(.skeleton-card)[data-post-id]');
  await page.waitForFunction(() => [...document.querySelectorAll("#postList .post-item[data-post-id] .pi-title")].some((el) => el.textContent.includes("实测这个 PDF 解析 Skill")), { timeout: 5000 });
  check(await page.locator("#view-posts.active .post-item[data-post-id]").count() > 0, "推荐帖子流正常加载");
  if (!externalUrl) {
    const dupInfo = await page.evaluate(() => {
      const items = [...document.querySelectorAll("#postList .post-item:not(.skeleton-card)[data-post-id]")];
      const mdItem = items.find((el) => el.querySelector(".pi-title")?.textContent.includes("实测这个 PDF 解析 Skill"));
      const onlyItem = items.find((el) => el.querySelector(".pi-title")?.textContent.includes("纯标题推荐技能合集"));
      const slots = [".pi-head", ".pi-title", ".pi-body-slot", ".pi-links-slot", ".pi-skills-slot", ".pi-foot"];
      const firstTop = items[0].getBoundingClientRect().top;
      const firstRow = items.filter((el) => Math.abs(el.getBoundingClientRect().top - firstTop) < 2);
      const aligned = firstRow.length > 1 && firstRow.every((el) => slots.every((s) =>
        Math.abs(el.querySelector(s).getBoundingClientRect().top - firstRow[0].querySelector(s).getBoundingClientRect().top) < 1.5
      ));
      const footTexts = firstRow.map((el) => el.querySelector(".pi-metrics")?.textContent || "");
      const contradictory = items.filter((el) => (el.querySelector(".pi-links-none")?.textContent || "").includes("未附") && el.querySelector(".pi-repo-chip")).length;
      return {
        mdBody: mdItem?.querySelector(".pi-body")?.textContent.trim() || "",
        hasOnlyBody: !!onlyItem?.querySelector(".pi-body"),
        aligned,
        noFooterHudong: !footTexts.some((t) => t.includes("互动")),
        footTexts,
        contradictory,
      };
    });
    check(dupInfo.mdBody && !/实测这个/.test(dupInfo.mdBody.slice(0, 8)) && !/[*#]/.test(dupInfo.mdBody.slice(0, 2)), `Markdown/链接/标点差异标题去重生效（正文开头：${dupInfo.mdBody.slice(0, 14)}）`);
    check(!dupInfo.hasOnlyBody, "正文仅为标题时不输出空的重复正文段落");
    check(dupInfo.aligned, "帖子流同行卡片所有槽位水平平齐");
    check(dupInfo.noFooterHudong, `帖子底栏使用原生指标（${dupInfo.footTexts.slice(0, 3).join(" / ")}）`);
    check(dupInfo.contradictory === 0, "帖子卡片不同时显示「未附 GitHub 链接」与已关联仓库胶囊");
  }

  let sourcesBootRequests = 0;
  const countBoot = (req) => { if (req.url().endsWith("/api/bootstrap")) sourcesBootRequests++; };
  page.on("request", countBoot);
  await page.goto(`${baseUrl}?view=sources`, { waitUntil: "networkidle" });
  await page.waitForSelector("#view-sources.active .src-cell");
  await page.waitForSelector("#healthPanel .pub-cat-table");
  await page.waitForTimeout(1200);
  page.off("request", countBoot);
  const srcCellCount = await page.locator("#sourceSummaryGrid .src-cell").count();
  check(srcCellCount >= 11 && srcCellCount % 4 === 0, `URL 直开数据源页正确激活视图且格子完整补齐（${srcCellCount} 格）`);
  check(await page.locator("#sourceManagerPanel .sm-row").count() >= 11, "信源管理表展示全部内置信源");
  check(sourcesBootRequests <= 3, `匿名数据源页无循环请求（bootstrap 请求 ${sourcesBootRequests} 次）`);
  await page.waitForFunction(() => document.querySelectorAll("#view-sources .sources-lower").length === 0 || getComputedStyle(document.querySelector("#view-sources .sources-lower")).display === "none");
  check(true, "匿名数据源页隐藏内部日志与空批次表格容器");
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
  const doneVisible = await mobile.locator("#mobileFilterDoneBtn").isVisible();
  const doneInViewport = await mobile.locator("#mobileFilterDoneBtn").evaluate((el) => {
    const r = el.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= window.innerHeight;
  });
  check(doneVisible && doneInViewport, "移动筛选抽屉顶部「完成」按钮首屏内可见");
  await mobile.locator('#categoryList .side-item[data-cat="security"]').click();
  await mobile.waitForFunction(() => new URLSearchParams(location.search).get("cat") === "security");
  check(await mobile.locator("#sidebarListWrap.mobile-open").isVisible(), "抽屉内选择条件后可继续多选（保持抽屉打开）");
  await mobile.keyboard.press("Escape");
  check(!(await mobile.locator("#sidebarListWrap").isVisible()), "Escape 关闭移动端筛选抽屉");
  await mobile.waitForFunction(() => document.getElementById("feedInlineTitle").textContent.includes("安全测试"));
  check(true, "移动端分类切换正常更新列表");

  await mobile.locator("#mobileFilterBtn").click();
  await mobile.locator("#mobileFilterBackdrop").click({ position: { x: 20, y: 20 } });
  check(!(await mobile.locator("#sidebarListWrap").isVisible()), "点击遮罩关闭移动端筛选抽屉");
  await mobile.locator("#mobileFilterBtn").click();
  await mobile.locator("#mobileFilterDoneBtn").click();
  check(!(await mobile.locator("#sidebarListWrap").isVisible()), "点击「完成」关闭移动端筛选抽屉");

  await mobile.locator("#navToggleBtn").click();
  check(await mobile.locator("#navMenuPop").isVisible(), "移动导航菜单可展开");
  await mobile.keyboard.press("Escape");
  check(!(await mobile.locator("#navMenuPop").isVisible()) && await mobile.locator("#navToggleBtn").getAttribute("aria-expanded") === "false", "Escape 关闭移动导航菜单并同步 aria-expanded");

  await mobile.locator("#navToggleBtn").click();
  await mobile.locator('#navMenuPop [data-mview="posts"]').click();
  await mobile.waitForSelector("#view-posts.active");
  check(new URL(mobile.url()).searchParams.get("view") === "posts", "窄屏菜单可进入推荐帖子流并同步 URL");
  check(!(await mobile.locator("#navMenuPop").isVisible()), "选择移动导航项后菜单收起");

  await mobile.locator("#navToggleBtn").click();
  await mobile.locator('#navMenuPop [data-mview="sources"]').click();
  await mobile.waitForSelector("#view-sources.active .src-cell");
  await expectNoEmojiAndOverflow(mobile, "手机数据源页");
  const cellInnerOk = await mobile.evaluate(() => [...document.querySelectorAll("#sourceSummaryGrid .src-cell")].every((c) => c.scrollWidth <= c.clientWidth + 1));
  check(cellInnerOk, "手机数据源页流水线格子内部无横向裁切溢出");

  // --- Regression checks for narrow topbar, races, failures, filter sync, weak tiers, detail install ---
  for (const w of [320, 360]) {
    const narrow = await browser.newPage({ viewport: { width: w, height: 800 } });
    narrow.on("pageerror", (e) => pageErrors.push(e.message));
    await narrow.goto(baseUrl, { waitUntil: "networkidle" });
    await narrow.waitForSelector("#cardGrid .skill-card");
    const box = await narrow.evaluate(() => ({
      inputW: document.getElementById("topSearchInput").getBoundingClientRect().width,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      topbarH: document.querySelector(".topbar").getBoundingClientRect().height,
      varH: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-h")),
    }));
    check(box.inputW > 150 && !box.overflowX, `${w}px 顶栏搜索输入框可用宽度充足（${Math.round(box.inputW)}px）且无横向溢出`);
    check(Math.abs(box.topbarH - box.varH) <= 2, `${w}px --topbar-h 与实际顶栏高度一致`);
    await expectNoEmojiAndOverflow(narrow, `${w}px 首页`);
    if (!externalUrl) {
      await narrow.goto(`${baseUrl}/skill/pdf-excel-demo`, { waitUntil: "networkidle" });
      await narrow.waitForSelector("#detailHeroCopyBtn");
      const expOverflow = await narrow.locator("#detailExportClientBtn").evaluate((el) => el.scrollWidth > el.clientWidth + 2);
      const narrowCopyTop = await narrow.locator("#detailHeroCopyBtn").evaluate((el) => el.getBoundingClientRect().top);
      check(!expOverflow, `${w}px 导出配置按钮文案不截断`);
      check(narrowCopyTop < 560, `${w}px 详情首屏操作区靠前（复制按钮顶部 ${Math.round(narrowCopyTop)}px）`);
      await expectNoEmojiAndOverflow(narrow, `${w}px 详情页`);
    }
    await narrow.close();
  }

  if (!externalUrl) {
    await mobile.goto(baseUrl, { waitUntil: "networkidle" });
    await mobile.waitForSelector("#cardGrid .skill-card");
    await mobile.locator("#topSearchInput").fill("PDF");
    await mobile.locator("#aiSearchBtn").click();
    await mobile.waitForFunction(() => document.getElementById("feedInlineTitle").textContent.includes("需求检索结果"));
    const mSearchInfo = await mobile.evaluate(() => {
      const panel = document.getElementById("searchFilterPanel");
      const adv = panel.querySelector(".sf-adv");
      const firstCard = document.querySelector("#cardGrid .skill-card");
      return {
        advHidden: adv ? getComputedStyle(adv).display === "none" : true,
        cardTop: firstCard ? firstCard.getBoundingClientRect().top : 9999,
      };
    });
    check(mSearchInfo.advHidden && mSearchInfo.cardTop < 500, `移动端搜索默认折叠高级筛选，首卡靠前（顶部 ${Math.round(mSearchInfo.cardTop)}px）`);
    await mobile.locator("#sfMobileToggleBtn").click();
    check(await mobile.locator("#searchFilterPanel .sf-adv").first().isVisible(), "点击「更多筛选」可展开高级筛选");
    await mobile.locator("#sfMobileToggleBtn").click();
    await mobile.locator("#resultSearchInput").fill("代码审查");
    await mobile.locator("#resultSearchGo").click();
    await mobile.waitForFunction(() => new URLSearchParams(location.search).get("q") === "代码审查" && document.querySelectorAll("#cardGrid .skill-card").length > 0 && !document.querySelector("#cardGrid .skeleton-card") && document.getElementById("sbModeBadge").textContent.includes("零 Token"));
    check(await mobile.locator("#topSearchInput").isHidden(), "搜索态收起首屏大搜索框，仅保留结果内联改词框");
    const unnamedSearchBtns = await mobile.evaluate(() => [...document.querySelectorAll("#cardGrid button")]
      .filter((b) => !(b.getAttribute("aria-label") || b.textContent || "").trim()).length);
    check(unnamedSearchBtns === 0, "搜索结果卡片按钮均具备可访问名称");

    const racePage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    racePage.on("pageerror", (e) => pageErrors.push(e.message));
    let releaseStale = null;
    const staleGate = new Promise((resolve) => { releaseStale = resolve; });
    let markStaleRequested = null;
    const staleRequested = new Promise((resolve) => { markStaleRequested = resolve; });
    let staleServed = false;
    await racePage.route("**/api/skills?**", async (route) => {
      if (!staleServed) {
        staleServed = true;
        markStaleRequested();
        await staleGate;
      }
      await route.continue();
    });
    await racePage.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await Promise.race([staleRequested, racePage.waitForTimeout(3000)]);
    check(staleServed, "竞态测试：已拦截并挂起首次普通列表请求");
    await racePage.locator("#topSearchInput").fill("PDF");
    await racePage.locator("#aiSearchBtn").click();
    await racePage.waitForFunction(() => document.querySelectorAll("#cardGrid .skill-card").length > 0 && document.getElementById("feedInlineTitle").textContent.includes("需求检索结果"), { timeout: 15000 });
    releaseStale();
    await racePage.waitForTimeout(700);
    const afterRace = await racePage.evaluate(() => ({
      title: document.getElementById("feedInlineTitle").textContent,
      bannerHidden: document.getElementById("searchBanner").classList.contains("hidden"),
    }));
    check(afterRace.title.includes("需求检索结果") && !afterRace.bannerHidden, "延迟的旧普通列表响应不会覆盖已完成的搜索结果");
    await racePage.close();

    const failPage = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    failPage.on("pageerror", (e) => pageErrors.push(e.message));
    await failPage.goto(baseUrl, { waitUntil: "networkidle" });
    await failPage.waitForSelector("#cardGrid .skill-card");
    let failSkills = false;
    await failPage.route("**/api/skills?**", async (route) => {
      if (failSkills) await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟列表服务异常" }) });
      else await route.continue();
    });
    failSkills = true;
    await failPage.locator('#categoryStrip [data-strip-cat="office"]').click();
    await failPage.waitForSelector("#listRetryBtn");
    check(await failPage.locator("#cardGrid .skill-card").count() === 30 && !(await failPage.locator("#emptyState").isVisible()), "普通列表失败时保留上次结果并展示重试按钮");
    failSkills = false;
    await failPage.locator("#listRetryBtn").click();
    await failPage.waitForFunction(() => !document.getElementById("listRetryBtn"));
    check(true, "普通列表点击重试后恢复正常加载");

    await failPage.route("**/api/search", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: "模拟检索服务异常" }) });
      } else await route.continue();
    });
    await failPage.locator("#topSearchInput").fill("代码审查");
    await failPage.locator("#aiSearchBtn").click();
    await failPage.waitForFunction(() => document.getElementById("feedInlineTitle").textContent === "检索未完成");
    check(await failPage.locator("#searchRetryInlineBtn").isVisible() && !(await failPage.locator("#emptyState").isVisible()), "搜索失败显示「检索未完成」与重试，不混入空结果提示");
    await failPage.unroute("**/api/search");
    await failPage.locator("#searchRetryInlineBtn").click();
    await failPage.waitForFunction(() => document.getElementById("feedInlineTitle").textContent.includes("需求检索结果"));
    check(true, "搜索失败后点击重试恢复检索结果");

    await failPage.route("**/api/search", async (route) => {
      if (route.request().method() === "POST") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            mode: "local", aiRequested: false, cacheKey: "a".repeat(40), searchedCount: 38, total: 2,
            items: [
              { id: "dev-skill-1", name: "weak-1", summary: "弱相关参考一", category: "dev", platforms: ["github"], stars: 100, tags: [], matchTier: "reference", scores: { total: 20, relevance: 10 } },
              { id: "dev-skill-2", name: "weak-2", summary: "弱相关参考二", category: "dev", platforms: ["github"], stars: 100, tags: [], matchTier: "reference", scores: { total: 19, relevance: 9 } },
            ],
            facets: { categories: { dev: 2 }, platforms: { github: 2 }, tiers: { direct: 0, partial: 0, reference: 2 } },
            queryInfo: { keywords: ["依赖"] },
          }),
        });
      } else await route.continue();
    });
    await failPage.locator("#resultSearchInput").fill("pip install 依赖环境配置");
    await failPage.locator("#resultSearchGo").click();
    await failPage.waitForSelector("#searchTierNotice:not(.hidden)");
    check(await failPage.locator("#cardGrid .skill-card").count() === 0 && (await failPage.locator("#searchTierNotice").textContent()).includes("没有直接解决方案"), "无直接/部分匹配时默认收起弱相关参考并提示「没有直接解决方案」");
    await failPage.locator("#revealRefsBtn").click();
    check(await failPage.locator("#cardGrid .skill-card").count() === 2, "点击「查看相关参考」后才展开弱相关卡片");
    await failPage.unroute("**/api/search");

    await failPage.goto(`${baseUrl}?vonly=1&q=pdf`, { waitUntil: "networkidle" });
    await failPage.waitForFunction(() => document.getElementById("sbModeBadge").textContent.includes("零 Token"));
    check(await failPage.locator("#verifiedOnlyToggleBtn").evaluate((el) => el.classList.contains("active") && el.getAttribute("aria-pressed") === "true"), "带 ?vonly=1&q=... 进站时复制实测按钮同步激活状态");
    await failPage.locator("#sfResetBtn").click();
    await failPage.waitForFunction(() => !new URLSearchParams(location.search).get("vonly"));
    check(await failPage.locator("#verifiedOnlyToggleBtn").evaluate((el) => !el.classList.contains("active") && el.getAttribute("aria-pressed") === "false"), "重置筛选清除复制实测状态、active 样式和 URL 参数");

    const mAdmin = await browser.newPage({ viewport: { width: 390, height: 844 } });
    mAdmin.on("pageerror", (e) => pageErrors.push(e.message));
    await mAdmin.goto(baseUrl, { waitUntil: "domcontentloaded" });
    await mAdmin.evaluate((t) => sessionStorage.setItem("sc_admin_token", t), "smoke-only-admin-token");
    await mAdmin.goto(`${baseUrl}?view=sources`, { waitUntil: "networkidle" });
    await mAdmin.waitForFunction(() => document.getElementById("runsTableWrap")?.scrollWidth > document.getElementById("runsTableWrap")?.clientWidth + 4);
    check(await mAdmin.locator("#runsScrollHint").isVisible(), "手机端运行历史表横向溢出时显示左右滑动提示");
    await mAdmin.close();
    await failPage.close();
  }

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
