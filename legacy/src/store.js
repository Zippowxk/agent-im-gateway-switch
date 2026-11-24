import { DatabaseSync } from 'node:sqlite';

export function openStore(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 1000;
    CREATE TABLE IF NOT EXISTS routes (
      scope TEXT PRIMARY KEY,
      agent TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      scope TEXT NOT NULL,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      PRIMARY KEY (scope, agent)
    );
    CREATE TABLE IF NOT EXISTS jobs (
      seq INTEGER PRIMARY KEY,
      job_id TEXT NOT NULL UNIQUE,
      message_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      text TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      replies TEXT,
      sent INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      available_at INTEGER NOT NULL DEFAULT 0,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS active_jobs ON jobs (scope, seq) WHERE finished_at IS NULL;
  `);

  const insert = db.prepare('INSERT OR IGNORE INTO jobs (job_id, message_id, scope, text) VALUES (?, ?, ?, ?)');
  const ready = db.prepare(`
    SELECT job.* FROM jobs AS job
    WHERE job.finished_at IS NULL AND job.state IN ('queued', 'reply') AND job.available_at <= ?
      AND NOT EXISTS (
        SELECT 1 FROM jobs AS earlier
        WHERE earlier.finished_at IS NULL AND earlier.scope = job.scope AND earlier.seq < job.seq
      )
    ORDER BY job.seq LIMIT ?
  `);
  const markRunning = db.prepare("UPDATE jobs SET state = 'running' WHERE seq = ?");
  const saveReply = db.prepare("UPDATE jobs SET state = 'reply', text = NULL, replies = ? WHERE seq = ?");
  const setRoute = db.prepare('INSERT INTO routes VALUES (?, ?) ON CONFLICT (scope) DO UPDATE SET agent = excluded.agent');
  const deleteRoute = db.prepare('DELETE FROM routes WHERE scope = ?');
  const setSession = db.prepare(`
    INSERT INTO sessions VALUES (?, ?, ?)
    ON CONFLICT (scope, agent) DO UPDATE SET session_id = excluded.session_id
  `);
  const deleteSession = db.prepare('DELETE FROM sessions WHERE scope = ? AND agent = ?');
  const getRoute = db.prepare('SELECT agent FROM routes WHERE scope = ?');
  const getSession = db.prepare('SELECT session_id FROM sessions WHERE scope = ? AND agent = ?');
  const advanceReply = db.prepare('UPDATE jobs SET sent = sent + 1, attempts = 0 WHERE seq = ?');
  const retry = db.prepare('UPDATE jobs SET attempts = attempts + 1, available_at = ? WHERE seq = ?');
  const finish = db.prepare("UPDATE jobs SET state = 'done', finished_at = ?, text = NULL, replies = NULL WHERE seq = ?");
  const prune = db.prepare('DELETE FROM jobs WHERE finished_at < ?');

  // If the process stopped mid-run, the Agent might already have performed work.
  db.prepare("UPDATE jobs SET state = 'reply', text = NULL, replies = ? WHERE state = 'running'")
    .run(JSON.stringify(['服务重启前任务中断。请确认任务进度，需要时重新发送。']));

  return {
    enqueue: ({ jobId, messageId, scope, text }) => insert.run(jobId, messageId, scope, text),
    ready: (now, limit) => ready.all(now, limit),
    markRunning: (seq) => markRunning.run(seq),
    route: (scope) => getRoute.get(scope)?.agent,
    session: (scope, agent) => getSession.get(scope, agent)?.session_id,
    save(job, replies, { route, agent, sessionId, reset } = {}) {
      db.exec('BEGIN');
      try {
        if (route === null) deleteRoute.run(job.scope);
        else if (route) setRoute.run(job.scope, route);
        if (sessionId) setSession.run(job.scope, agent, sessionId);
        if (reset) deleteSession.run(job.scope, agent);
        saveReply.run(JSON.stringify(replies), job.seq);
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    advanceReply: (seq) => advanceReply.run(seq),
    retry: (seq, time) => retry.run(time, seq),
    finish: (seq, now) => finish.run(now, seq),
    prune: (now) => prune.run(now - 7 * 86400000),
    close: () => db.close(),
  };
}
