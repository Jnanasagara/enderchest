-- Object bytes are removed only after their logical deletion is committed.
-- This queue deliberately has no user FK: it must survive account deletion.
CREATE TABLE object_deletions (
    object_key TEXT PRIMARY KEY,
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    attempted_at TIMESTAMP
);

CREATE FUNCTION queue_deleted_object()
RETURNS TRIGGER AS $$
BEGIN
    INSERT INTO object_deletions(object_key) VALUES (OLD.object_key)
    ON CONFLICT (object_key) DO NOTHING;
    RETURN OLD;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER files_queue_deleted_object
AFTER DELETE ON files FOR EACH ROW EXECUTE FUNCTION queue_deleted_object();

-- UNION also bounds traversal if old data already contains a folder cycle.
CREATE OR REPLACE FUNCTION trash_folder_contents()
RETURNS TRIGGER AS $$
BEGIN
    IF pg_trigger_depth() > 1 THEN RETURN NEW; END IF;
    WITH RECURSIVE descendants AS (
        SELECT id FROM folders WHERE parent_id = NEW.id AND deleted_at IS NULL
        UNION
        SELECT f.id FROM folders f JOIN descendants d ON f.parent_id = d.id
        WHERE f.deleted_at IS NULL
    )
    UPDATE folders SET deleted_at = NEW.deleted_at WHERE id IN (SELECT id FROM descendants);

    WITH RECURSIVE trashed AS (
        SELECT NEW.id AS id
        UNION
        SELECT f.id FROM folders f JOIN trashed t ON f.parent_id = t.id
        WHERE f.deleted_at = NEW.deleted_at
    )
    UPDATE files SET deleted_at = NEW.deleted_at
    WHERE folder_id IN (SELECT id FROM trashed) AND deleted_at IS NULL;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;
