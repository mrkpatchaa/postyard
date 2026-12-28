-- An admin's sessions as somebody else (`impersonated_by`) last no longer than
-- the admin does. A role, a ban or a removal can be written by our own routes,
-- by better-auth's admin API or by hand, so the rule lives here: it applies in
-- the same write, and undoing that write does not bring a session back.
--
-- "Active" is the rule of `liveImpersonator` and `isBanned`: the role `admin`,
-- and no ban, or one whose end (milliseconds) has passed.
CREATE TRIGGER impersonation_ends_on_user_change
AFTER UPDATE OF role, banned, ban_expires ON users
WHEN NEW.role IS NOT 'admin'
  OR (NEW.banned = 1 AND (
    NEW.ban_expires IS NULL
    OR NEW.ban_expires >= CAST(unixepoch('subsecond') * 1000 AS INTEGER)))
BEGIN
  DELETE FROM sessions WHERE impersonated_by = NEW.id;
END;
--> statement-breakpoint
CREATE TRIGGER impersonation_ends_on_user_delete
AFTER DELETE ON users
BEGIN
  DELETE FROM sessions WHERE impersonated_by = OLD.id;
END;
--> statement-breakpoint
-- A start that read the admin before the change and writes after it.
CREATE TRIGGER impersonation_needs_active_admin
BEFORE INSERT ON sessions
WHEN NEW.impersonated_by IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM users
  WHERE id = NEW.impersonated_by AND role = 'admin'
    AND (COALESCE(banned, 0) = 0
      OR ban_expires < CAST(unixepoch('subsecond') * 1000 AS INTEGER)))
BEGIN
  SELECT RAISE(ABORT, 'the impersonating admin is not active');
END;
--> statement-breakpoint
-- What was left open before this migration.
DELETE FROM sessions
WHERE impersonated_by IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM users
  WHERE id = sessions.impersonated_by AND role = 'admin'
    AND (COALESCE(banned, 0) = 0
      OR ban_expires < CAST(unixepoch('subsecond') * 1000 AS INTEGER)));
