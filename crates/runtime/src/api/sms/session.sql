SELECT b.subject, b.revision, s.family, s.generation, s.expires_at, s.active_until, a.expires_at
FROM login_attempt a
JOIN login_delivery d ON d.verification=a.verification
JOIN login_binding b ON b.target=d.target AND b.subject=d.subject AND b.revision=d.revision
JOIN login_session s ON s.attempt=a.attempt AND s.verification=a.verification
WHERE a.attempt=$1 AND a.action=$2 AND a.device=$3 AND a.proof=$4 AND a.matched
  AND NOT s.revoked AND s.expires_at>clock_timestamp()
FOR SHARE OF b
