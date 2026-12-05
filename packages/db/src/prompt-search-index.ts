import type Database from "./adapter";

export const PROMPT_SEARCH_TABLE = `
-- 全文搜索 (FTS5)
CREATE VIRTUAL TABLE IF NOT EXISTS prompts_fts USING fts5(
  title, description, system_prompt, user_prompt, tags,
  content='prompts', content_rowid='rowid'
);
`;

// An external-content FTS table reads its rows from prompts. Its own docsize
// table counts the documents actually indexed, including those with no tokens.
export function promptSearchIndexNeedsRecovery(db: Database.Database): boolean {
  if (
    !db.get(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='prompts_fts'",
    )
  )
    return Boolean(db.get("SELECT 1 FROM prompts LIMIT 1"));
  return Boolean(
    db.get(
      "SELECT 1 WHERE (SELECT count(*) FROM prompts) <> (SELECT count(*) FROM prompts_fts_docsize)",
    ),
  );
}

export function recoverPromptSearchIndex(db: Database.Database): void {
  if (!promptSearchIndexNeedsRecovery(db)) return;
  db.exec(PROMPT_SEARCH_TABLE);
  db.run("INSERT INTO prompts_fts(prompts_fts) VALUES ('rebuild')");
  db.run(
    "INSERT INTO prompts_fts(prompts_fts, rank) VALUES ('integrity-check', 1)",
  );
}
