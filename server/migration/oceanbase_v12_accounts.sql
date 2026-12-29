ALTER TABLE t_user
    ADD COLUMN deleted_at VARCHAR(32),
    ADD CHECK (deleted_at IS NULL OR is_active=0)
