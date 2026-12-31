-- The web server listens on session_change and closes the terminals and live data of a session that has ended.
-- It also closes the terminals of a user whose new role may not open one.
-- The payload is empty because on each notification the server checks the sessions of all its open WebSockets again.
CREATE OR REPLACE FUNCTION notify_session_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('session_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS sessions_notify ON sessions;
CREATE TRIGGER sessions_notify
  AFTER DELETE OR UPDATE OF expires_at ON sessions
  FOR EACH STATEMENT EXECUTE FUNCTION notify_session_change();

DROP TRIGGER IF EXISTS users_role_notify ON users;
CREATE TRIGGER users_role_notify
  AFTER UPDATE OF role ON users
  FOR EACH ROW WHEN (OLD.role IS DISTINCT FROM NEW.role) EXECUTE FUNCTION notify_session_change();
