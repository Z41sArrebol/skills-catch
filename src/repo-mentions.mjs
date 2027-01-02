import { db, inTransaction } from "./db/connection.mjs";
import { partitionPostRepoEvidence, analyzePostMentionProfile, skillMatchesHintDir, postMentionsRepoBareOrUrl, postTextMentionsHint } from "./mention-quality.mjs";

export function linkRepoMention(repo, postId, note = "") {
  const r = String(repo || "").toLowerCase().trim();
  if (!r || !postId) return;
  db.prepare(`
    INSERT INTO repo_mentions (repo, post_id, note) VALUES (?, ?, ?)
    ON CONFLICT(repo, post_id) DO UPDATE SET note = CASE WHEN excluded.note != '' THEN excluded.note ELSE repo_mentions.note END
  `).run(r, postId, String(note || "").slice(0, 500));
}

export function getRepoMentionCountsMap() {
  const map = new Map();
  for (const r of db.prepare("SELECT repo, COUNT(DISTINCT post_id) AS c FROM repo_mentions GROUP BY repo").all()) {
    map.set(String(r.repo).toLowerCase(), Number(r.c || 0));
  }
  return map;
}

/**
 * Rebuild both specific skill mentions and repository-level mentions from the
 * full text of posts, applying one consistent provenance policy everywhere.
 * Returns counts of kept specific, kept repo-level and removed stale links.
 */
export function reconcileAllMentionEvidence({ scopePostIds = null, scopeRepos = null } = {}) {
  const skills = db.prepare("SELECT id, repo, path FROM skills WHERE duplicate_of IS NULL").all();
  const canonicalByRepo = new Map();
  for (const s of skills) {
    const k = s.repo.toLowerCase();
    if (!canonicalByRepo.has(k)) canonicalByRepo.set(k, []);
    canonicalByRepo.get(k).push(s);
  }
  const loserRepoToCanonical = new Map();
  for (const r of db.prepare("SELECT loser.repo AS loserRepo, winner.repo AS winnerRepo FROM skills loser JOIN skills winner ON winner.id = loser.duplicate_of WHERE winner.duplicate_of IS NULL").all()) {
    loserRepoToCanonical.set(String(r.loserRepo).toLowerCase(), String(r.winnerRepo).toLowerCase());
  }
  for (const [loser, winner] of [...loserRepoToCanonical.entries()]) {
    if (scopeRepos && !scopeRepos.has(loser) && !scopeRepos.has(winner)) {
      loserRepoToCanonical.delete(loser);
      continue;
    }
    scopeRepos?.add(loser);
    scopeRepos?.add(winner);
  }

  const hintDirsByPostRepo = new Map();
  for (const row of db.prepare("SELECT repo, meta_json FROM pipeline_tasks WHERE kind = 'repo'").all()) {
    const repoLow = String(row.repo || "").toLowerCase();
    if (scopeRepos && !scopeRepos.has(repoLow)) continue;
    const mappedRepo = loserRepoToCanonical.get(repoLow) || repoLow;
    if (!canonicalByRepo.has(mappedRepo)) continue;
    let meta = {};
    try { meta = JSON.parse(row.meta_json || "{}") || {}; } catch {}
    for (const [hintPath, mmap] of Object.entries(meta.subMentions || {})) {
      if (!hintPath || !mmap || typeof mmap !== "object") continue;
      for (const pid of Object.keys(mmap)) {
        const k = `${pid}|${mappedRepo}`;
        if (!hintDirsByPostRepo.has(k)) hintDirsByPostRepo.set(k, new Set());
        hintDirsByPostRepo.get(k).add(hintPath);
      }
    }
  }

  const inScopePost = (pid) => !scopePostIds || scopePostIds.has(pid);
  const inScopeRepo = (r) => !scopeRepos || scopeRepos.has(String(r || "").toLowerCase());
  const mentionRows = db.prepare("SELECT skill_id, post_id FROM mentions").all().filter((r) => inScopePost(r.post_id));
  const repoMentionRows = db.prepare("SELECT repo, post_id, note FROM repo_mentions").all().filter((r) => inScopePost(r.post_id) && inScopeRepo(r.repo));
  const postIds = new Set([...mentionRows.map((r) => r.post_id), ...repoMentionRows.map((r) => r.post_id)]);
  if (scopePostIds) {
    for (const pid of scopePostIds) {
      if (!String(pid).startsWith("ghrepo:")) postIds.add(pid);
    }
  } else {
    for (const r of db.prepare("SELECT id FROM posts WHERE id NOT LIKE 'ghrepo:%'").all()) postIds.add(r.id);
  }
  if (!scopePostIds) for (const pid of hintDirsByPostRepo.keys()) postIds.add(pid.split("|")[0]);

  const wantedMentions = new Set();
  const wantedRepoMentions = new Set();
  const replyRepoKeys = new Set();
  for (const rr of db.prepare("SELECT post_id, content FROM post_replies").all()) {
    for (const m of String(rr.content || "").matchAll(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi)) {
      replyRepoKeys.add(`${rr.post_id}|${m[1].toLowerCase()}`);
    }
    for (const m of String(rr.content || "").matchAll(/(?:npx|pnpm\s+dlx|bunx)\s+(?:@?[a-z0-9@/_-]*\/)?skills\s+add\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi)) {
      replyRepoKeys.add(`${rr.post_id}|${m[1].toLowerCase()}`);
    }
  }
  const getPost = db.prepare("SELECT id, title, content, author, platform FROM posts WHERE id = ?");
  const existingSkillReposStmt = db.prepare("SELECT LOWER(s.repo) AS r FROM mentions m JOIN skills s ON s.id = m.skill_id WHERE m.post_id = ?");
  const findExisting = db.prepare("SELECT 1 AS x FROM mentions WHERE skill_id = ? AND post_id = ?");
  const insM = db.prepare("INSERT OR IGNORE INTO mentions (skill_id, post_id, note) VALUES (?, ?, '')");
  const delM = db.prepare("DELETE FROM mentions WHERE skill_id = ? AND post_id = ?");
  const insRM = db.prepare("INSERT OR IGNORE INTO repo_mentions (repo, post_id, note) VALUES (?, ?, '')");
  const delRM = db.prepare("DELETE FROM repo_mentions WHERE repo = ? AND post_id = ?");

  inTransaction(() => {
    for (const pid of postIds) {
      const p = getPost.get(pid);
      if (!p) continue;
      const fullText = `${p.title || ""}\n${p.content || ""}`;
      const profile = analyzePostMentionProfile(p, 0);
      if (profile.isBot || profile.isMegaRoundup) continue;
      const rawReposInText = new Map();
      for (const m of fullText.matchAll(/(?:github\.com\/|(?<![A-Za-z0-9_.@/-]))([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/gi)) {
        const rawRepo = m[1].toLowerCase();
        const mapped = loserRepoToCanonical.get(rawRepo);
        if (scopeRepos && !scopeRepos.has(rawRepo) && !(mapped && scopeRepos.has(mapped))) continue;
        const repoLow = canonicalByRepo.has(rawRepo) ? rawRepo : mapped;
        if (repoLow && postMentionsRepoBareOrUrl(fullText, rawRepo) && !rawReposInText.has(repoLow)) rawReposInText.set(repoLow, rawRepo);
      }
      for (const er of existingSkillReposStmt.all(pid)) {
        if (!inScopeRepo(er.r) && !(loserRepoToCanonical.has(er.r) && inScopeRepo(loserRepoToCanonical.get(er.r)))) continue;
        if (!rawReposInText.has(er.r) && (canonicalByRepo.has(er.r) || loserRepoToCanonical.has(er.r))) {
          rawReposInText.set(er.r, er.r);
        }
      }
      for (const rm of repoMentionRows) {
        if (rm.post_id !== pid || rm.note !== "评论区提及") continue;
        const repoLow = String(rm.repo).toLowerCase();
        if (canonicalByRepo.has(repoLow) && !rawReposInText.has(repoLow)) rawReposInText.set(repoLow, repoLow);
      }
      for (const [repoLow, rawRepo] of rawReposInText) {
        const repoSkills = canonicalByRepo.get(repoLow) || [];
        if (!repoSkills.length) continue;
        const { specific, repoLevel } = partitionPostRepoEvidence({ post: p, text: fullText, repoLow, skills: repoSkills, profile, referencedRepoLow: rawRepo });
        const specIds = new Set(specific.map((s) => s.id));
        const hints = hintDirsByPostRepo.get(`${pid}|${repoLow}`);
        if (hints?.size) {
          for (const sk of repoSkills) {
            if (specIds.has(sk.id)) continue;
            if ([...hints].some((h) => skillMatchesHintDir(sk.path, h) && postTextMentionsHint(fullText, h))) specIds.add(sk.id);
          }
        }
        for (const sid of specIds) wantedMentions.add(sid + "|" + pid);
        if (repoLevel && !specIds.size) wantedRepoMentions.add(repoLow + "|" + pid);
      }
    }

    for (const r of mentionRows) if (!wantedMentions.has(r.skill_id + "|" + r.post_id)) delM.run(r.skill_id, r.post_id);
    for (const k of wantedMentions) {
      const [sid, pid] = k.split("|");
      if (!findExisting.get(sid, pid)) insM.run(sid, pid);
    }

    for (const r of repoMentionRows) {
      if (r.note === "评论区提及") {
        if (replyRepoKeys.has(`${r.post_id}|${String(r.repo).toLowerCase()}`)) {
          wantedRepoMentions.add(String(r.repo).toLowerCase() + "|" + r.post_id);
          continue;
        }
      }
      if (!wantedRepoMentions.has(String(r.repo).toLowerCase() + "|" + r.post_id)) delRM.run(String(r.repo).toLowerCase(), r.post_id);
    }
    for (const k of wantedRepoMentions) {
      const [repo, pid] = k.split("|");
      insRM.run(repo, pid);
    }
  });
  return { specific: wantedMentions.size, repoLevel: wantedRepoMentions.size };
}
