-- Keep the existing used_bytes <= allocated_bytes constraint satisfied while
-- counting all retained objects, including files in trash.
WITH retained AS (
    SELECT q.user_id, COALESCE(SUM(f.size_bytes), 0) AS bytes
    FROM quotas q LEFT JOIN files f ON f.owner_id = q.user_id
    GROUP BY q.user_id
)
UPDATE quotas q
SET used_bytes = retained.bytes,
    allocated_bytes = GREATEST(q.allocated_bytes, retained.bytes)
FROM retained WHERE retained.user_id = q.user_id;
