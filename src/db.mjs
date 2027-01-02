// Compatibility facade over the modular SQLite persistence layer.
// Importing this module initializes schema and migrations before any query runs.
import "./db/schema.mjs";
import { db, DATA_DIR, inTransaction } from "./db/connection.mjs";
import { SCHEMA_VERSION } from "./db/schema.mjs";

export { db, DATA_DIR, inTransaction, SCHEMA_VERSION };

export {
  bumpDataEpoch, getDataEpoch, getVoteEpoch, getIndexEpoch, bumpIndexEpoch, bumpHistoryEpoch,
  upsertPost, getUnprocessedPosts, getAllPosts, markPostsProcessed,
  getRepoCache, setRepoCache, getSkillByRepoPath, getSkillById, upsertSkill,
  updateDuplicateOf, linkMention, getMentionsForSkill,
  addVote, getVotesMap, toggleVote, getUserVotes,
  getStats, getSkillSocialMetrics, invalidateSkillCaches, querySkillList, listSkillsForSearch,
  getCachedSearch, setCachedSearch, loadSkillIndexCache, saveSkillIndexCache, rowToSkill,
  computeInitialTrustFields, backfillInitialTrustFields, getOpenReportCountsMap, getOpenReportCountsForSkill,
  refreshSkillVerificationState, refreshAllVerificationStates, recordAdminAudit, lightTrustFields,
} from "./db/skills.mjs";

export {
  STANCES, RELATIONS, sanitizeReplies, upsertPostReplies, getPostReplies, getPostRepliesForRun, stagePostReplies,
  sanitizeFeedbackEntries, savePostFeedback, stagePostFeedback, publishFeedbackStage,
  getUnprocessedFeedbackPosts, getFeedbackBacklogCount, getSkillFeedbackMap, hashPostText, notifyFeedbackChanged,
} from "./db/feedback.mjs";

export {
  consumeLlmBudget, reserveLlmBudget, settleLlmTokenReservation, refundLlmHttpReservation, consumeDailyQuota, releaseDailyQuota, consumeRateLimitBucket, applyRateLimitBucketDelta,
  markStaleReceipts, peekReceipt, reserveReceipt, releaseReceiptHold, settleReceiptDispatch, rejectReceiptOutput,
} from "./db/receipts.mjs";

export {
  stageSkill, stageLinkMention, stageLinkRepoMention, stageMerge, publishRunStaging, clearRunStaging, getPostWithStaged,
  stagePost, stageProcessedPost, stageRepoCache, getStagedOrCanonicalRepoCache,
  stageAvailability, stageSourceHealth, stagePipelineTask, getStagedTasks,
  getUnprocessedPostsWithStaged, getStagedProcessedPostIds, STAGING_TABLES,
} from "./db/staging.mjs";

export {
  taskKeyOf, enqueuePipelineTask, getPipelineTasks, getPipelineTaskPostIds, getPostIdsForTasks,
  taskRetryDelayMs, stageTaskOutcome, applyTaskOutcomes, requeueParkedTasks, reconcilePipelineTasks,
  getTaskBacklogStats, getLlmBudgetSnapshot,
} from "./db/tasks.mjs";

export {
  reconcileRuns, recordSourceResult, getSourceHealth, markSkillAvailability, markSkillsMissingPaths, cleanHistoricalMentionSpam,
  pruneOldData, createRun, appendRunLog, getActiveExternalRun, finishRun, getLastRun, backfillSourceHealthFromHistory,
} from "./db/ops.mjs";

export { linkRepoMention, getRepoMentionCountsMap, reconcileAllMentionEvidence } from "./repo-mentions.mjs";

export default db;
