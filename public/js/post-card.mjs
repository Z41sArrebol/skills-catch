import { icon, esc, safeUrl, fmtDate, fmtNum, PLATFORM_META } from "./common.mjs";

function cleanPostBody(p) {
  let cleanBody = (p.content || "").replace(/\n{3,}/g, "\n\n").trim();
  cleanBody = cleanBody.replace(/^(?:https?:\/\/t\.co\/\S+\s*)+/i, "").trim();
  cleanBody = cleanBody.replace(/^GitHub repo:\s*https?:\/\/\S+\s*\n?/i, "").replace(/^Topics:\s*[^\n]*\n?/m, "").trim();
  const stripDecor = (s) => String(s || "").replace(/[\s#*`>_~|]+/g, "").replace(/[\p{P}\p{S}]+/gu, "");
  const stripBodyPunct = (s) => String(s || "").replace(/^[\s#*`>_~—–\-·|.,。，：:；;!！?？]+/, "").trim();
  const normTitle = stripDecor(p.title);
  if (normTitle.length >= 4) {
    let built = "";
    let cut = 0;
    while (cut < cleanBody.length && built !== normTitle && built.length < normTitle.length) {
      const ch = cleanBody[cut++];
      if (!/[\s#*`>_~|\p{P}\p{S}]/u.test(ch)) built += ch;
    }
    if (built === normTitle) cleanBody = stripBodyPunct(cleanBody.slice(cut));
  }
  const lines = cleanBody.split("\n");
  if (lines.length > 1 && lines[0].trim()) {
    const restNorm = stripDecor(lines.slice(1).join(" "));
    const firstNorm = stripDecor(lines[0]);
    if (firstNorm.length >= 8 && restNorm.startsWith(firstNorm)) {
      cleanBody = lines.slice(1).join("\n").trim();
    }
  }
  cleanBody = cleanBody.replace(/^(?:https?:\/\/t\.co\/\S+\s*)+/i, "");
  const keepLines = [];
  for (const rawLine of cleanBody.split("\n")) {
    const t = rawLine.trim();
    if (/^(?:https?:\/\/t\.co\/\S+)$/i.test(t)) continue;
    if (/^https?:\/\/[^\s]+\/?$/.test(t)) {
      const repoKey = (p.title || "").match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/)?.[1];
      if (repoKey && t.toLowerCase().includes(repoKey.toLowerCase())) continue;
    }
    if (/^(?:[.\u3002\uff0e…]{2,}|[.\u3002\uff0e\s\-—–_*]+)$/.test(t)) continue;
    keepLines.push(rawLine);
  }
  return keepLines.join("\n").replace(/\n\s*\n+/g, "\n").trim().slice(0, 480);
}

function postRepoLinks(p) {
  const raw = (p.content || "") + " " + (p.url || "");
  const found = new Set();
  for (const m of raw.matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/g)) {
    const repo = m[1].replace(/\.git$/i, "");
    if (!repo.includes("..")) found.add(repo);
  }
  for (const m of raw.matchAll(/npx\s+(?:@?[a-z0-9@/_-]*\/)?skills\s+add\s+(?:https?:\/\/github\.com\/)?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi)) {
    found.add(m[1].replace(/\.git$/i, ""));
  }
  return [...found].slice(0, 24);
}

function metricHtml(iconName, label, value, tip) {
  return `<span class="pi-metric" title="${esc(tip)}">${icon(iconName, 13)}<span class="pi-m-label">${esc(label)}</span><b class="pi-m-val">${esc(value)}</b></span>`;
}

function postMetricsHtml(p) {
  const score = Number(p.score || 0);
  const out = [];
  if (Number(p.dupCount || 0) > 0) {
    out.push(metricHtml("copy", "同源", `+${fmtNum(p.dupCount)}`, `另有 ${p.dupCount} 个账号发布相同文案，已合并为一条且口碑只计一次`));
  }
  if (p.platform === "github") {
    if (p.id.startsWith("ghissue:") || p.id.startsWith("ghdisc:")) {
      out.push(metricHtml("message-circle", "评论", fmtNum(p.comments ?? score), "该 Issue 的评论数"));
      if (p.likes != null) out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes), "该 Issue 收到的表情回应数"));
    } else {
      out.push(metricHtml("star", "Star", fmtNum(p.stars ?? score), "GitHub 仓库 Star 数"));
    }
  } else if (p.platform === "x") {
    out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes ?? score), "帖子点赞数"));
    if (p.comments != null) out.push(metricHtml("message-circle", "评论", fmtNum(p.comments), "帖子回复评论数"));
  } else if (p.platform === "reddit") {
    out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes ?? score), "帖子点赞数（Upvotes）"));
    if (p.comments != null) out.push(metricHtml("message-circle", "评论", fmtNum(p.comments), "帖子评论数"));
  } else if (p.platform === "hackernews") {
    if (p.likes === -1) {
      out.push(`<span class="pi-metric pi-m-note" title="这是一条 Hacker News 评论，所属主帖的积分与评论见原帖">${icon("message-circle", 13)}<span class="pi-m-label">评论帖</span></span>`);
    } else {
      out.push(metricHtml("thumbs-up", "积分", fmtNum(p.likes ?? score), "Hacker News 故事积分（Points）"));
      if (p.comments != null && p.comments >= 0) out.push(metricHtml("message-circle", "评论", fmtNum(p.comments), "该故事评论总数"));
    }
  } else if (p.platform === "v2ex") {
    out.push(metricHtml("message-circle", "回复", fmtNum(p.comments ?? score), "主题回复数"));
  } else if (p.platform === "juejin") {
    out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes ?? score), "掘金文章点赞数"));
    if (p.comments != null) out.push(metricHtml("message-circle", "评论", fmtNum(p.comments), "掘金文章评论数"));
  } else if (p.platform === "linuxdo" || p.platform === "cursor_forum" || p.platform === "openai_forum") {
    if (p.likes != null) out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes), "主题点赞数"));
    if (p.comments != null) out.push(metricHtml("message-circle", "回复", fmtNum(p.comments), "主题回复数"));
  } else if (p.platform === "anthropic") {
    out.push(`<span class="pi-metric pi-m-note" title="Anthropic 官方站点文章">${icon("book-open", 13)}<span class="pi-m-label">官方动态</span></span>`);
  } else {
    if (p.likes != null || score) out.push(metricHtml("thumbs-up", "赞", fmtNum(p.likes ?? score), "点赞数"));
    if (p.comments != null) out.push(metricHtml("message-circle", "评论", fmtNum(p.comments), "评论数"));
  }
  return out.join("");
}

export function postCardHtml(p, expanded = new Set()) {
  const pm = PLATFORM_META[p.platform] || { label: p.platform, short: p.platform, mark: "S" };
  const cleanBody = cleanPostBody(p);
  const skills = p.skills || [];
  const repoLinks = (p.repoLinks || []).filter((r) => r.repo);
  const links = [...postRepoLinks(p)];
  for (const r of repoLinks) {
    if (!links.some((l) => l.toLowerCase() === r.repo.toLowerCase())) links.push(r.repo);
  }
  const linksOpen = expanded.has(`${p.id}:links`);
  const skillsOpen = expanded.has(`${p.id}:skills`);

  const isGhIssue = p.platform === "github" && (p.id.startsWith("ghissue:") || p.id.startsWith("ghdisc:"));
  const rawTitle = String(p.title || p.url);
  const displayTitle = p.platform === "github" ? rawTitle.replace(/\s*\(\d[\d,]*\s+stars?\)$/i, "") : rawTitle;
  const subLabel = p.platform === "github" ? (p.id.startsWith("ghdisc:") ? "讨论" : (isGhIssue ? "Issue" : "仓库")) : "";

  const linksBody = (linksOpen ? links : links.slice(0, 1)).map((l) =>
    `<a href="https://github.com/${esc(l)}" target="_blank" rel="noopener noreferrer" class="gh-pill" title="${esc(l)}">${icon("git-branch", 11)}<span class="gh-pill-txt">${esc(l)}</span></a>`
  ).join("");
  const linksToggle = links.length > 1
    ? `<button type="button" class="pi-more-btn" data-pi-toggle="links" data-pi-id="${esc(p.id)}" title="展开全部 ${links.length} 个 GitHub 仓库">${linksOpen ? "收起" : `+${links.length - 1}`}</button>`
    : "";

  const narrow = typeof window !== "undefined" && window.innerWidth <= 760;
  const skillLimit = narrow ? 1 : 2;
  const repoLimit = narrow ? 1 : 1;
  const visibleSkills = skillsOpen ? skills : skills.slice(0, skillLimit);
  const visibleRepos = skillsOpen ? repoLinks : repoLinks.slice(0, repoLimit);
  const skillChips = visibleSkills.map((s) =>
    `<button type="button" class="pi-skill-chip" data-open="${esc(s.id)}" title="${esc(s.note || s.name)}">${icon("package", 12)}<span class="pi-chip-txt">${esc(s.name)}</span></button>`
  ).join("");
  const repoChips = visibleRepos.map((r) =>
    `<button type="button" class="pi-skill-chip pi-repo-chip" data-pi-repo="${esc(r.repo)}" title="查看 ${esc(r.repo)} 下已收录的 ${r.skillCount || 0} 个技能">${icon("folder", 12)}<span class="pi-chip-txt">${esc(r.repo)}</span><span class="pi-repo-tag">${r.skillCount || 0} 技能</span></button>`
  ).join("");
  const recCount = skills.length + repoLinks.length;
  const skillsBody = skillChips + repoChips;
  const skillsToggle = recCount > skillLimit + repoLimit
    ? `<button type="button" class="pi-more-btn" data-pi-toggle="skills" data-pi-id="${esc(p.id)}">${skillsOpen ? "收起" : `全部 ${recCount}`}</button>`
    : "";

  return `<article class="post-item" data-post-id="${esc(p.id)}">
    <div class="pi-head">
      <span class="pi-plat"><i class="pi-dot ${esc(p.platform)}"></i>${esc(pm.short)}${subLabel ? `<span class="pi-kind">· ${esc(subLabel)}</span>` : ""}</span>
      ${p.author ? `<span class="pi-author">@${esc(p.author)}</span>` : ""}
      <span class="pi-time">${esc(fmtDate(p.createdAt))}</span>
    </div>
    <h3 class="pi-title"><a href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer" title="${esc(rawTitle)}">${esc(displayTitle)}</a></h3>
    <div class="pi-body-slot">${cleanBody ? `<p class="pi-body">${esc(cleanBody)}</p>` : ""}</div>
    <div class="pi-links-slot ${linksOpen ? "is-open" : ""}">
      ${links.length ? `<div class="pi-chips-row">${linksBody}${linksToggle}</div>` : `<span class="pi-links-none">未附 GitHub 链接</span>`}
    </div>
    <div class="pi-skills-slot ${skillsOpen ? "is-open" : ""}">
      ${recCount
        ? `<div class="pi-skills-wrap"><div class="pi-skills-inner">${skillsBody}</div>${skillsToggle}</div>`
        : `<span class="pi-skills-none">未关联推荐</span>`}
    </div>
    <div class="pi-foot">
      <div class="pi-metrics">${postMetricsHtml(p)}</div>
      <a class="pi-link" href="${esc(safeUrl(p.url))}" target="_blank" rel="noopener noreferrer">查看原帖 ${icon("arrow-up-right", 12)}</a>
    </div>
  </article>`;
}
