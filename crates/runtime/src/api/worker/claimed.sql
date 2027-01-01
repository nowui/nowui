, claimed AS (
    INSERT INTO __nowui_claim(task,generation,holder,through,initial_until)
    SELECT id,generation,$5,through,until_at FROM taken
    RETURNING task
)
SELECT t.* FROM taken t JOIN claimed c ON c.task=t.id ORDER BY t.due,t.id
