ALTER TABLE t_user ADD COLUMN deleted_at TEXT CHECK (deleted_at IS NULL OR is_active=0);
