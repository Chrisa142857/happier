-- Reopen catch-up (changedAfter) reads a session's rows edited since a time.
CREATE INDEX "SessionMessage_sessionId_updatedAt_idx" ON "SessionMessage"("sessionId", "updatedAt");
