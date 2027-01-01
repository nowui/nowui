SELECT s.through_us,s.contract,f.at_us,f.task
FROM __nowui_schedule s LEFT JOIN LATERAL (
    SELECT at_us,task FROM __nowui_trigger
    WHERE plan=s.plan AND revision=s.revision AND at_us>$3
    ORDER BY at_us LIMIT 100
) f ON true
WHERE s.plan=$1 AND s.revision=$2 ORDER BY f.at_us
