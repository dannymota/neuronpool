ALTER TABLE jobs ADD COLUMN refunded_microusd INTEGER NOT NULL DEFAULT 0;

UPDATE jobs SET refunded_microusd = MIN(COALESCE(gross_microusd, 0), (
  SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l
   WHERE l.idempotency_key >= 'job:' || jobs.id || ':refund' AND l.idempotency_key < 'job:' || jobs.id || ':refund' || char(59) AND l.idempotency_key != 'job:' || jobs.id || ':refund:recount'))
 WHERE id IN (SELECT job_id FROM ledger_entries WHERE reason = 'inference_refund');
