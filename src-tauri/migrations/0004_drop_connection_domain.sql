UPDATE connections
SET username = domain || '\' || username
WHERE protocol = 'rdp' AND domain <> '' AND username <> '' AND instr(username, '\') = 0;

ALTER TABLE connections DROP COLUMN domain;
