SELECT c.subject, c.revision, s.family, s.generation, s.expires_at, s.active_until, a.expires_at
FROM password_attempt a
JOIN password_account c ON c.account=a.account AND c.revision=a.revision
JOIN password_session s ON s.attempt=a.attempt AND s.subject=c.subject AND s.revision=c.revision
WHERE a.attempt=$1 AND a.action=$2 AND a.device=$3 AND a.proof=$4 AND a.matched
  AND NOT s.revoked AND s.expires_at>clock_timestamp()
FOR SHARE OF c
