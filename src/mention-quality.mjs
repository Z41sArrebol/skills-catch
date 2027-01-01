import { isBotAuthor } from "./crawlers/common.mjs";
import { extractGithubUrls, referencesRepo } from "./github.mjs";

const GENERIC_LEAF_RE = /^(?:skill|skills|index|readme|default|main|root|core|base|common|agent|claude|codex|tools?|scripts?|src|app|plugins?|docs?|examples?|test|md)$/i;
const SUB_URL_IGNORE_RE = /^(?:issues?|pull|pulls|releases|actions|commit|commits|wiki|settings|branches|tags|tree|blob|discussions)(?:\/|$)/i;

export function postReferencesRepo(text, repoLow) {
  const raw = String(text || "");
  const target = String(repoLow || "").toLowerCase();
  if (!raw || !target) return false;
  if (referencesRepo(raw, target)) return true;
  const repoEsc = escapeRe(target);
  const bareRe = new RegExp(`(?<![A-Za-z0-9_.@/-])${repoEsc}(?!\\.(?:git|[a-z]{2,4})\\b)(?![A-Za-z0-9_.-])(?:/(?!issues?\\b|pulls?\\b|discussions\\b|releases\\b|actions\\b|wiki\\b|commits?\\b)|(?![A-Za-z0-9_/-]))`, "i");
  return bareRe.test(raw);
}

export function postMentionsRepoBareOrUrl(text, repoLow) {
  const raw = String(text || "");
  if (!raw) return false;
  if (postReferencesRepo(raw, repoLow)) return true;
  const repoEsc = escapeRe(String(repoLow || "").toLowerCase());
  return new RegExp(`(?<![A-Za-z0-9_./~@-])${repoEsc}(?![A-Za-z0-9_.-])(?!\\.(?:git|[a-z]{2,4})\\b)`, "i").test(raw);
}

// Profile derives purely from post content (never from prior DB mention counts,
// which would create a circular "already spammed => treat as roundup" loop).
export function analyzePostMentionProfile(post, _linkedCount = 0) {
  const title = String(post?.title || "");
  const text = `${title}\n${String(post?.content || "").slice(0, 6000)}`;
  const isBot = isBotAuthor(post?.author);
  const isListicleTitle = /\b(?:top\s*\d+|best\s+\d+|awesome|curated|list\s+of\s+\d+|\d+\+?\s+(?:claude|agent|ai)\s+skills?)\b|精选\s*\d+|盘点|合集|清单|大全|\d+\s*个\s*(?:技能|仓库|skill|skills)/i.test(title);
  const repoSet = new Set();
  for (const l of extractGithubUrls(text)) repoSet.add(l.repo.toLowerCase());
  const distinctRepos = repoSet.size;
  return {
    isBot,
    isListicle: isListicleTitle || distinctRepos >= 8,
    isMegaRoundup: distinctRepos >= 15 || (isListicleTitle && distinctRepos >= 6),
    distinctRepos,
  };
}

export function isLowQualityBotPost(post) {
  return isBotAuthor(post?.author);
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function explicitSubDirsForRepo(text, repoLow) {
  const subDirs = new Set();
  const repoEsc = escapeRe(repoLow.toLowerCase());
  for (const match of text.matchAll(new RegExp(`github\\.com/${repoEsc}/(?:tree|blob)/[^/\\s]+/([^\\s"'<>),\\]]+)`, "gi"))) {
    const sub = match[1].replace(/\/+$/, "").replace(/\/skill\.md$/i, "").toLowerCase();
    if (sub && sub !== "skills" && sub !== ".claude/skills" && sub !== "skill" && !SUB_URL_IGNORE_RE.test(sub)) subDirs.add(sub);
  }
  for (const l of extractGithubUrls(text)) {
    if (l.repo.toLowerCase() === repoLow.toLowerCase() && l.subPath) {
      subDirs.add(l.subPath.toLowerCase().replace(/\/skill\.md$/, ""));
    }
  }
  return [...subDirs];
}

/**
 * True only when the post specifically singles out this skill (sub-path URL,
 * --skill flag, root SKILL.md, or repo@skill shorthand).
 */
export function shouldKeepPostMention({ postTextLower, postProfile, repoLow, skillPath, referencedRepoLow = null }) {
  if (postProfile?.isBot) return false;
  const text = postTextLower || "";
  const refRepo = referencedRepoLow || repoLow;
  if (!postMentionsRepoBareOrUrl(text, refRepo)) return false;
  const pathLow = String(skillPath || "").toLowerCase();
  if (!postReferencesRepo(text, refRepo) && pathLow === "skill.md") {
    return /\bskills?\b|技能/i.test(text);
  }
  if (pathLow === "skill.md") return true;
  const skDir = pathLow.replace(/\/skill\.md$/, "");
  const skLeaf = skDir.split("/").pop() || "";
  const repoEsc = escapeRe(repoLow.toLowerCase());

  const subDirs = [...new Set([...explicitSubDirsForRepo(text, refRepo), ...(refRepo !== repoLow ? explicitSubDirsForRepo(text, repoLow) : [])])];
  if (subDirs.length) {
    const hit = subDirs.some((sd) => skDir === sd || skDir.endsWith("/" + sd) || sd.endsWith("/" + skDir) || (sd.split("/").length === 1 && skLeaf === sd && !GENERIC_LEAF_RE.test(skLeaf)));
    if (hit) return true;
  }
  if (skLeaf && !GENERIC_LEAF_RE.test(skLeaf)) {
    const explicitSkillCmd = new RegExp(`(?:${repoEsc}[@/]${escapeRe(skLeaf)}|--skill(?:\\s+|=)${escapeRe(skLeaf)}\\b)`, "i");
    if (explicitSkillCmd.test(text)) return true;
  }
  if (postProfile?.isMegaRoundup || !skLeaf || GENERIC_LEAF_RE.test(skLeaf) || skLeaf.length < 3) return false;
  const leafEsc = escapeRe(skLeaf);
  if (new RegExp(`(?<![A-Za-z0-9_/-])/${leafEsc}(?![A-Za-z0-9_-])`, "i").test(text)) return true;
  if (new RegExp(`(?<![A-Za-z0-9_/-])skills/${leafEsc}(?![A-Za-z0-9_-])`, "i").test(text)) return true;
  if (new RegExp(`\\x60${leafEsc}\\x60`, "i").test(text)) return true;
  return false;
}

export function skillMatchesHintDir(skillPath, hintDir) {
  const skDir = String(skillPath || "").toLowerCase().replace(/\/skill\.md$/, "");
  const sd = String(hintDir || "").toLowerCase().replace(/\/+$/, "").replace(/\/skill\.md$/i, "");
  if (!skDir || !sd || sd === "skills" || sd === "skill" || sd === ".claude/skills") return false;
  const skLeaf = skDir.split("/").pop();
  if (sd.split("/").length > 1) return skDir === sd || skDir.endsWith("/" + sd);
  if (GENERIC_LEAF_RE.test(sd)) return false;
  return skDir === sd || skDir.endsWith("/" + sd) || skLeaf === sd;
}

export function postTextMentionsHint(text, hintDir) {
  const raw = String(text || "").toLowerCase();
  const clean = String(hintDir || "").toLowerCase().replace(/\/+$/, "").replace(/\/skill\.md$/, "").trim();
  if (!raw || !clean) return false;
  const leaf = clean.split("/").pop();
  if (!leaf || GENERIC_LEAF_RE.test(leaf) || leaf.length < 2) return false;
  const leafEsc = escapeRe(leaf);
  if (new RegExp(`(?<![A-Za-z0-9_/-])/${leafEsc}(?![A-Za-z0-9_-])`, "i").test(raw)) return true;
  if (new RegExp(`(?:--skill(?:\\s+|=)|-s\\s+)${leafEsc}\\b`, "i").test(raw)) return true;
  if (new RegExp(`skills/${leafEsc}(?![A-Za-z0-9_-])`, "i").test(raw)) return true;
  return false;
}

const NON_PRIMARY_SKILL_PATH_RE = /^(?:examples?|benchmarks?|bench|test|tests|fixtures?|i18n|translations?|docs|documentation)(?:\/|$)/i;

export function primarySkillPaths(skills) {
  const list = (skills || []).filter((s) => !NON_PRIMARY_SKILL_PATH_RE.test(String(s.path || "").replace(/\\/g, "/")));
  return list.length ? list : (skills || []);
}

/**
 * A root repo URL in a non-bot post endorses the repository as a whole
 * (stored in repo_mentions, weighted separately from specific skill mentions).
 */
export function shouldKeepRepoMention({ postTextLower, postProfile, repoLow, hasRootSkill = false, referencedRepoLow = null }) {
  if (postProfile?.isBot || hasRootSkill) return false;
  return postMentionsRepoBareOrUrl(postTextLower || "", referencedRepoLow || repoLow);
}

export function partitionPostRepoEvidence({ post, text, repoLow, skills, profile = null, hasRootSkill = null, referencedRepoLow = null }) {
  const prof = profile || analyzePostMentionProfile(post, 0);
  const textLower = String(text ?? `${post?.title || ""}\n${post?.content || ""}`).toLowerCase();
  const rootExists = hasRootSkill !== null ? hasRootSkill : skills.some((s) => String(s.path || "").toLowerCase() === "skill.md");
  let specific = [];
  for (const sk of skills) {
    if (shouldKeepPostMention({ postTextLower: textLower, postProfile: prof, repoLow, skillPath: sk.path, referencedRepoLow })) specific.push(sk);
  }
  let repoLevel = specific.length === 0 && shouldKeepRepoMention({ postTextLower: textLower, postProfile: prof, repoLow, hasRootSkill: rootExists, referencedRepoLow });
  if (repoLevel && !rootExists) {
    const primary = primarySkillPaths(skills);
    if (primary.length === 1) {
      specific = primary;
      repoLevel = false;
    }
  }
  if (specific.length > 24) specific = specific.slice(0, 24);
  return { specific, repoLevel };
}
