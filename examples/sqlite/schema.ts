export const schema = `
CREATE TABLE IF NOT EXISTS commerce_entities (
  tenant TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL,
  version INTEGER NOT NULL, snapshot TEXT NOT NULL,
  PRIMARY KEY (tenant, kind, id)
) STRICT;
CREATE TABLE IF NOT EXISTS commerce_receipts (
  tenant TEXT NOT NULL, operation TEXT NOT NULL, expires INTEGER NOT NULL, receipt TEXT NOT NULL,
  PRIMARY KEY (tenant, operation)
) STRICT;
CREATE INDEX IF NOT EXISTS commerce_receipt_expiry ON commerce_receipts (tenant, expires);
CREATE TABLE IF NOT EXISTS commerce_events (
  tenant TEXT NOT NULL, sequence INTEGER NOT NULL, event TEXT NOT NULL,
  PRIMARY KEY (tenant, sequence)
) STRICT;
CREATE TABLE IF NOT EXISTS commerce_due (
  tenant TEXT NOT NULL, queue TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, due_at INTEGER NOT NULL,
  PRIMARY KEY (tenant, queue, kind, id)
) STRICT;
CREATE INDEX IF NOT EXISTS commerce_due_page ON commerce_due (tenant, queue, due_at, kind, id);
`;
